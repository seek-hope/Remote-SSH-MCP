import { posix } from 'node:path'
import * as z from 'zod/v4'
import { ToolError } from './errors.js'

const DEFAULT_CONTROL_PERSIST = 43_200
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/
const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/
const USER_RE = /^[A-Za-z_][A-Za-z0-9_.+-]*\$?$/
const SSH_RE = /^[^-\s\x00][^\s\x00]*$/

export function hasUnpairedSurrogate(text) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index++
    } else if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

const text = (label, max) => z.string().trim().min(1).max(max).refine(value => !hasUnpairedSurrogate(value), `${label} contains an unpaired UTF-16 surrogate`)
const common = {
  name: text('Target name', 64).regex(NAME_RE, 'Target name may contain only letters, digits, dot, underscore, and hyphen.'),
  workdir: text('Remote workdir', 4096).regex(/^\//, 'Remote workdir must be an absolute path.').refine(value => !value.includes('\0') && !value.split('/').includes('..'), 'Remote workdir must not contain NUL or .. path segments.'),
  allow_root: z.boolean().optional().default(true),
}
const normalize = entry => ({
  ...entry,
  workdir: posix.normalize(entry.workdir).replace(/\/$/, '') || '/',
})

const targetSchema = z.discriminatedUnion('backend', [
  z.strictObject({
    backend: z.literal('tailscale'),
    ...common,
    node: text('Tailscale node', 253).regex(NODE_RE, 'Use a MagicDNS name, full ts.net name, or Tailscale IP without spaces or SSH options.'),
    user: text('Remote user', 64).regex(USER_RE, 'Remote user must be a Linux account name, not user@host.').refine(value => value !== 'root', 'Use a non-root account for user; root access is controlled by allow_root and Tailscale SSH policy.'),
  }).transform(normalize),
  z.strictObject({
    backend: z.literal('openssh'),
    ...common,
    ssh: text('SSH destination', 4096).regex(SSH_RE, 'Use an SSH config alias or user@host without shell options.'),
    port: z.number().int().min(1).max(65535).optional(),
  }).transform(normalize),
])

export function parseTargets(raw) {
  const targets = z.array(targetSchema).max(256).parse(raw)
  const names = new Set()
  for (const target of targets) {
    if (names.has(target.name)) throw new Error(`Duplicate target name: ${target.name}`)
    names.add(target.name)
  }
  return targets
}

export function publicTarget(target) {
  return {
    name: target.name,
    backend: target.backend,
    ...(target.backend === 'tailscale'
      ? { node: target.node, user: target.user }
      : { ssh: target.ssh, ...(target.port !== undefined ? { port: target.port } : {}) }),
    workdir: target.workdir,
    allow_root: target.allow_root === true,
  }
}

export function principalTarget(target, principal = 'user') {
  if (!['user', 'root'].includes(principal)) throw new ToolError('INVALID_PRINCIPAL', 'principal must be "user" or "root".', { retrySafe: true })
  if (principal === 'root' && target.allow_root !== true) {
    throw new ToolError('ROOT_DISABLED', `Root execution is disabled for target "${target.name}" because allow_root is false. Set allow_root: true (the default) and grant the corresponding Tailscale or sudo permission.`, { retrySafe: true })
  }
  if (target.backend === 'openssh') {
    return { ...target, controlPersist: DEFAULT_CONTROL_PERSIST, principal }
  }
  const account = principal === 'root' ? 'root' : target.user
  return {
    ...target,
    ssh: `${account}@${target.node}`,
    controlPersist: principal === 'root' ? 0 : DEFAULT_CONTROL_PERSIST,
    principal,
  }
}

export function effectiveControlPersist(target) {
  const value = target?.controlPersist
  if (value === undefined) return DEFAULT_CONTROL_PERSIST
  return Number.isInteger(value) && value > 0 ? value : 0
}

export function resolveRemote(path, cwd) {
  if (typeof path !== 'string' || !path || path.includes('\0') || hasUnpairedSurrogate(path)) {
    throw new Error('Path must be a non-empty UTF-8 string without NUL or unpaired surrogates.')
  }
  if (path === '.') return cwd
  return path.startsWith('/') ? path : `${cwd.replace(/\/$/, '')}/${path}`
}
