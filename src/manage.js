import * as z from 'zod/v4'
import { parseTargets, targetFields, effectiveControlPersist } from './target.js'
import { readTargetStoreStrict, saveTargetStore, withStoreLock } from './store.js'
import { ensureControlMaster, sshControl, sshRun, shq } from './ssh.js'
import { clearCachedSudoPassword, sudoCacheKey } from './sudocache.js'

export const manageSchema = z.strictObject({
  action: z.enum(['list', 'add', 'update', 'remove', 'connect', 'disconnect', 'status']).describe('list: no other fields. add: ssh + root (name and create optional). update: target + fields to change (name renames; port:null clears the override). remove/connect/disconnect/status: target.'),
  target: z.string().trim().min(1).optional().describe('Existing target name for update/remove/connect/disconnect/status.'),
  ...Object.fromEntries(Object.entries(targetFields).filter(([key]) => key !== 'port' && key !== 'name').map(([key, schema]) => [key, schema.optional()])),
  name: targetFields.name.describe('Target name. add: defaults to the SSH destination. update: renames the target when provided.'),
  port: targetFields.port.describe('SSH port; null clears an override on update, except that an inline port in the same ssh value wins.'),
  create: z.boolean().optional().describe('For add/update: create missing root components with mode 0700. Default false. An existing root must be a searchable/executable directory and is not repaired.'),
})

const targetNames = targets => targets.map(t => t.name).join(', ')

function missingTarget(name, targets) {
  if (targets.length === 0) {
    return `No target named "${name}". No targets are configured; use ssh_target with action "add".`
  }
  return `No target named "${name}". Available targets: ${targetNames(targets)}.`
}

export async function findTarget(storeFile, name) {
  const targets = await readTargetStoreStrict(storeFile)
  const wanted = name.trim()
  const target = targets.find(t => t.name === wanted)
  if (!target) throw new Error(missingTarget(wanted, targets))
  return target
}

/**
 * Resolve a workspace/job target without forcing `target` on every call when
 * the choice is unambiguous. Precedence: explicit name, then
 * REMOTE_SSH_DEFAULT_TARGET, then the only configured target. Multiple
 * targets never fall back silently, so a call cannot hit the wrong host.
 */
export async function resolveTarget(storeFile, name) {
  const targets = await readTargetStoreStrict(storeFile)
  if (name !== undefined) {
    // Generic tool schemas go through JSON Schema, which drops Zod transforms;
    // trim here as well so padded names work on both paths.
    const wanted = name.trim()
    if (!wanted) throw new Error('target must be a non-empty name.')
    const target = targets.find(t => t.name === wanted)
    if (!target) throw new Error(missingTarget(wanted, targets))
    return target
  }
  const configured = process.env.REMOTE_SSH_DEFAULT_TARGET?.trim()
  if (configured) {
    const target = targets.find(t => t.name === configured)
    if (!target) {
      throw new Error(targets.length === 0
        ? `REMOTE_SSH_DEFAULT_TARGET names "${configured}", but no targets are configured.`
        : `REMOTE_SSH_DEFAULT_TARGET names "${configured}", but available targets are: ${targetNames(targets)}.`)
    }
    return target
  }
  if (targets.length === 1) return targets[0]
  if (targets.length === 0) {
    throw new Error('No targets are configured. Use ssh_target with action "add" (ssh and root are required).')
  }
  throw new Error(`target is required when multiple targets are configured (${targetNames(targets)}); pass target explicitly or set REMOTE_SSH_DEFAULT_TARGET.`)
}

export async function readyTarget(target, signal) {
  signal?.throwIfAborted()
  const result = await ensureControlMaster(target, { interactive: true, signal })
  if (!result.ok) {
    if (result.mode === 'aborted' || signal?.aborted) throw new Error('aborted')
    throw new Error(result.error + ' Configure REMOTE_SSH_TERMINAL if a terminal cannot be opened.')
  }
  signal?.throwIfAborted()
  return result
}

async function verifyTarget(target, create, signal) {
  await readyTarget(target, signal)
  // Require search/execute access, not just existence: a 0000 root is unusable.
  // Create missing components under umask 077 so a restrictive account umask
  // cannot leave the new root unreadable. Sentinels distinguish the cases so
  // the error can point at the real problem.
  const root = shq(target.root)
  const command = create
    ? [
      `if [ -e ${root} ] && [ ! -d ${root} ]; then echo __REMOTE_SSH_ROOT_NOTDIR__ >&2; exit 1; fi`,
      `umask 077; mkdir -p -- ${root} || exit 1`,
      `if [ ! -d ${root} ]; then echo __REMOTE_SSH_ROOT_NOTDIR__ >&2; exit 1; fi`,
      `if [ ! -x ${root} ]; then echo __REMOTE_SSH_ROOT_NOEXEC__ >&2; exit 1; fi`,
    ].join('\n')
    : [
      `if [ ! -e ${root} ]; then echo __REMOTE_SSH_ROOT_MISSING__ >&2; exit 1; fi`,
      `if [ ! -d ${root} ]; then echo __REMOTE_SSH_ROOT_NOTDIR__ >&2; exit 1; fi`,
      `if [ ! -x ${root} ]; then echo __REMOTE_SSH_ROOT_NOEXEC__ >&2; exit 1; fi`,
    ].join('\n')
  let result
  try {
    result = await sshRun({ target: target.ssh, port: target.port, controlPersist: target.controlPersist, command, signal, timeoutMs: 30_000 })
  } catch (error) {
    // An abort or a transport failure is not a missing root directory.
    if (signal?.aborted) throw error
    throw new Error(`Cannot verify remote root ${target.root}: ${error?.message ?? String(error)}`)
  }
  if (result.timedOut) throw new Error(`Cannot verify remote root ${target.root}: the check timed out`)
  if (result.code === 0) return
  // Classify only standalone stderr sentinel lines; timeout/error text may
  // quote the command (and a root path may contain the marker text).
  const stderr = `${result.stderrHead ?? ''}\n${result.stderr ?? ''}`
  const sentinel = (name) => new RegExp(`^__REMOTE_SSH_ROOT_${name}__\\r?$`, 'm').test(stderr)
  if (sentinel('MISSING')) {
    throw new Error(`Cannot access remote root ${target.root}: it does not exist or is not accessible (check parent-directory search/execute permissions and dangling symlinks); create: true only creates a genuinely missing path.`)
  }
  if (sentinel('NOTDIR')) {
    throw new Error(`Cannot access remote root ${target.root}: it is not a directory.`)
  }
  if (sentinel('NOEXEC')) {
    throw new Error(`Cannot access remote root ${target.root}: it exists but is not searchable/executable; fix its permissions (create: true does not change an existing root).`)
  }
  const detail = (result.stderr || result.stdout).trim()
  throw new Error(create
    ? `Cannot create remote root ${target.root}: ${detail || `exit ${result.code}`}`
    : `Cannot access remote root ${target.root}: ${detail || `exit ${result.code}`}. Use create: true to create a missing root.`)
}

export async function manageTargets(input, storeFile, signal) {
  const args = manageSchema.parse(input)
  const extraKeys = (...allowed) => Object.keys(args).filter(key => args[key] !== undefined && !allowed.includes(key))
  if (args.action === 'list') {
    if (extraKeys('action').length > 0) throw new Error('list accepts no other fields.')
    return { targets: await readTargetStoreStrict(storeFile), storeFile }
  }
  if (args.action === 'add') {
    if (args.target !== undefined) throw new Error('add does not accept "target"; use "name" to name the new target.')
    if (args.ssh === undefined || args.root === undefined) {
      throw new Error('add requires "ssh" and "root".')
    }
  } else {
    if (!args.target) throw new Error('target is required for this action.')
    if (args.action === 'update') {
      if (!['name', 'ssh', 'port', 'root', 'controlPersist', 'create'].some(key => args[key] !== undefined)) {
        throw new Error('update requires at least one field to change.')
      }
    } else if (extraKeys('action', 'target').length > 0) {
      throw new Error(`${args.action} accepts only "target".`)
    }
  }
  if (['connect', 'disconnect', 'status'].includes(args.action)) {
    const target = await findTarget(storeFile, args.target)
    if (args.action === 'connect') {
      const ready = await readyTarget(target, signal)
      if (ready.mode === 'disabled') await verifyTarget(target, false, signal)
      return { target: target.name, connected: true, mode: ready.mode }
    }
    signal?.throwIfAborted()
    // Disconnecting is an explicit session teardown: drop this destination's
    // cached sudo password before attempting to close, so a thrown error (for
    // example an unwritable control directory) cannot leave it cached.
    if (args.action === 'disconnect') clearCachedSudoPassword(sudoCacheKey(target))
    const result = await sshControl(target, args.action === 'status' ? 'check' : 'exit', 20_000, { fresh: args.action === 'status', signal })
    if (result.aborted || signal?.aborted) throw new Error('aborted')
    if (args.action === 'disconnect' && result.code !== 0 && !/No such file|Connection refused/i.test(result.stderr)) throw new Error(result.stderr || 'Failed to disconnect.')
    return { target: target.name, connected: args.action === 'status' && result.code === 0, detail: (result.stderr || result.stdout).trim() }
  }
  let before, prepared
  if (args.action !== 'remove') {
    const snapshot = await readTargetStoreStrict(storeFile)
    before = args.action === 'update' ? snapshot.find(t => t.name === args.target) : undefined
    if (args.action === 'update' && !before) throw new Error(missingTarget(args.target, snapshot))
    const fields = Object.fromEntries(Object.keys(targetFields).filter(key => args[key] !== undefined).map(key => [key, args[key]]))
    const entry = { ...before, ...fields }
    // Keep the stored port when update merely restates the same destination.
    // Compare normalized forms (bracketed IPv6 is stored without brackets),
    // and let an inline "host:port" replace the stored override.
    const incoming = args.ssh !== undefined ? parseTargets([{ ssh: args.ssh, root: '/' }])[0] : undefined
    const sshChanged = incoming !== undefined && incoming.ssh !== before?.ssh
    if (args.port === null || (args.port === undefined && (sshChanged || incoming?.port !== undefined))) delete entry.port
    prepared = parseTargets([entry])[0]
    parseTargets([...snapshot.filter(t => args.action === 'add' || t.name !== args.target), prepared])
    // Network and user interaction must not hold the shared configuration lock.
    await verifyTarget(prepared, args.create === true, signal)
  }
  return withStoreLock(storeFile, async () => {
    signal?.throwIfAborted()
    const targets = await readTargetStoreStrict(storeFile)
    const index = targets.findIndex(t => t.name === args.target)
    if (args.action !== 'add' && index === -1) throw new Error(missingTarget(args.target, targets))
    let droppedCredential
    if (args.action === 'remove') {
      droppedCredential = targets[index]
      targets.splice(index, 1)
    } else {
      if (before && Object.keys(targetFields).some(key => targets[index][key] !== before[key])) {
        throw new Error(`Target "${args.target}" changed during verification; re-read its settings and retry.`)
      }
      // The credential belongs to the destination, not the target name: only
      // an ssh/port change makes the old entry unaddressable.
      if (args.action === 'update' && sudoCacheKey(before) !== sudoCacheKey(prepared)) droppedCredential = before
      if (args.action === 'add') targets.push(prepared)
      else targets[index] = prepared
      parseTargets(targets) // Recheck concurrent adds/renames before saving.
    }
    signal?.throwIfAborted()
    await saveTargetStore(storeFile, targets)
    if (droppedCredential) clearCachedSudoPassword(sudoCacheKey(droppedCredential))
    return { action: args.action, targets, storeFile }
  }, { signal })
}
