import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ensureControlMaster, sshControl, sshExec } from '../src/ssh.js'
import { readyTarget } from '../src/registry.js'
import { remoteCommand } from './helpers.mjs'

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-health-'))
  const log = join(dir, 'calls')
  const before = {
    PATH: process.env.PATH,
    control: process.env.REMOTE_SSH_CONTROL_DIR,
    ttl: process.env.REMOTE_SSH_HEALTH_CACHE_MS,
  }
  await writeFile(join(dir, 'ssh'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const dir = ${JSON.stringify(dir)}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
if (args.includes('-G')) { console.log('controlpath ' + dir + '/control/socket'); process.exit(0) }
if (args.includes('-O')) {
  if (fs.existsSync(dir + '/hang-control')) {
    fs.writeSync(2, 'private stderr')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  }
  if (args.includes('exit')) process.exit(0)
  if (fs.existsSync(dir + '/broken')) { console.error('Control socket connect: No such file or directory'); process.exit(255) }
  console.log('Master running')
  process.exit(0)
}
if (fs.existsSync(dir + '/hang') && args.includes('ControlMaster=auto')) {
  fs.writeSync(2, 'private stderr')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}
if (fs.existsSync(dir + '/transport-error')) { console.error('Connection closed by remote host'); process.exit(255) }
process.exit(0)
`, { mode: 0o755 })
  const target = { name: randomUUID(), ssh: randomUUID(), root: dir, controlPersist: 60 }
  process.env.PATH = `${dir}:${process.env.PATH}`
  process.env.REMOTE_SSH_CONTROL_DIR = join(dir, 'control')
  const checks = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(JSON.parse).filter(args => args.includes('-O') && args.includes('check')).length
  try {
    await run({ dir, target, checks })
  } finally {
    process.env.PATH = before.PATH
    for (const [key, name] of [['control', 'REMOTE_SSH_CONTROL_DIR'], ['ttl', 'REMOTE_SSH_HEALTH_CACHE_MS']]) {
      if (before[key] === undefined) delete process.env[name]
      else process.env[name] = before[key]
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('a timed-out command is never replayed and reuse requires a real session probe', async t => fixture(async ({ dir, target, checks }) => {
  const opts = { target: target.ssh, controlPersist: target.controlPersist }
  const calls = async () => (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').map(JSON.parse)
  await writeFile(join(dir, 'hang'), '')
  await assert.rejects(sshExec({ ...opts, command: 'private mutation', timeoutMs: 500 }), error => {
    assert.equal(error.code, 'SSH_TIMEOUT')
    assert.equal(error.timeoutMs, 500)
    assert.equal(error.details.ssh_exited, false)
    assert.equal(error.details.control_master, 'auto')
    assert.doesNotMatch(`${error.message} ${JSON.stringify(error)}`, /private/)
    return true
  })
  let now = Date.now() + 31_000
  t.mock.method(Date, 'now', () => now)
  const verified = await readyTarget(target, undefined, async endpoint => endpoint)
  assert.equal(verified.controlPersist, 0)
  await sshExec({ ...opts, command: 'direct', timeoutMs: 1000 })
  await sshExec({ ...opts, command: 'follow-up', controlPersist: verified.controlPersist })
  assert.equal(await checks(), 0)
  const initial = await calls()
  assert.deepEqual(initial.map(remoteCommand), ['private mutation', 'direct', 'follow-up'])
  for (const args of initial.slice(1)) {
    assert.ok(args.includes('ControlMaster=no'))
    assert.ok(args.includes('ControlPath=none'))
  }
  assert.equal((await ensureControlMaster({ ...target, ssh: 'other' })).mode, 'reused')
  assert.equal((await sshControl(target, 'check', 1000, { fresh: true })).code, 0)
  await rm(join(dir, 'hang'))
  await writeFile(join(dir, 'transport-error'), '')
  assert.equal((await ensureControlMaster(target)).mode, 'bypass')
  await rm(join(dir, 'transport-error'))
  assert.equal((await ensureControlMaster(target)).mode, 'bypass')
  now += 31_000
  const recovered = await Promise.all([ensureControlMaster(target), ensureControlMaster(target)])
  assert.ok(recovered.every(result => result.ok && result.mode !== 'bypass'))
  await sshExec({ ...opts, command: 'recovered' })
  const log = await calls()
  assert.deepEqual(log.slice(initial.length + 2).map(remoteCommand), ['true', 'true', 'recovered'])
  assert.ok(log.slice(-3).every(args => args.includes('ControlMaster=auto')))
  assert.equal(await checks(), 2)
}))

test('control timeouts report only safe diagnostics and avoid a second check', async () => fixture(async ({ dir, target, checks }) => {
  await writeFile(join(dir, 'hang-control'), '')
  const result = await sshControl(target, 'check', 500)
  assert.deepEqual(result, { code: null, timedOut: true, timeoutMs: 500, stderr: 'ssh -O check timed out after 500ms', stdout: '' })
  assert.equal((await ensureControlMaster(target)).mode, 'bypass')
  assert.equal(await checks(), 1)
}))

test('a verified master is reused without a duplicate control process during the short TTL', async () => fixture(async ({ target, checks }) => {
  assert.equal((await ensureControlMaster(target)).mode, 'reused')
  assert.equal(await checks(), 1)
  assert.equal((await ensureControlMaster(target)).mode, 'reused')
  assert.equal(await checks(), 1)
}))

test('a real command seeds the hint and a transport failure forces revalidation', async () => fixture(async ({ dir, target, checks }) => {
  await sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' })
  assert.equal((await ensureControlMaster(target)).mode, 'reused')
  assert.equal(await checks(), 0)
  await writeFile(join(dir, 'transport-error'), '')
  await writeFile(join(dir, 'broken'), '')
  await assert.rejects(sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }), /Connection closed/)
  await ensureControlMaster(target)
  assert.ok(await checks() >= 2, 'both the outer check and the socket-lock recheck ran')
}))

test('a failed transport does not seed a health hint', async () => fixture(async ({ dir, target, checks }) => {
  await writeFile(join(dir, 'transport-error'), '')
  await writeFile(join(dir, 'broken'), '')
  await assert.rejects(sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }), /Connection closed/)
  const result = await ensureControlMaster(target)
  assert.equal(result.ok, false)
  assert.ok(await checks() >= 1, 'the next call had to verify the stale hint')
}))

test('fresh status and explicit disconnect use control operations directly', async () => fixture(async ({ dir, target, checks }) => {
  await ensureControlMaster(target)
  assert.equal((await sshControl(target, 'check', 20_000, { fresh: true })).code, 0)
  assert.equal(await checks(), 2, 'explicit status bypasses the hint')
  await sshControl(target, 'exit')
  const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  assert.equal(calls.filter(args => args.includes('-O') && args.includes('exit')).length, 1)
}))

test('zero disables the hint and invalid configuration fails without spawning ssh', async () => fixture(async ({ target, checks }) => {
  process.env.REMOTE_SSH_HEALTH_CACHE_MS = '0'
  for (let i = 0; i < 2; i++) assert.equal((await ensureControlMaster(target)).ok, true)
  assert.equal(await checks(), 2)
  process.env.REMOTE_SSH_HEALTH_CACHE_MS = '-1'
  const result = await ensureControlMaster(target)
  assert.equal(result.ok, false)
  assert.match(result.error, /REMOTE_SSH_HEALTH_CACHE_MS/)
  assert.equal(await checks(), 2)
}))

test('the health hint expires and explicit disconnect invalidates it', async () => fixture(async ({ target, checks }) => {
  process.env.REMOTE_SSH_HEALTH_CACHE_MS = '20'
  assert.equal((await ensureControlMaster(target)).mode, 'reused')
  assert.equal((await ensureControlMaster(target)).mode, 'reused')
  assert.equal(await checks(), 1)
  await delay(35)
  assert.equal((await ensureControlMaster(target)).mode, 'reused')
  assert.equal(await checks(), 2)
  await sshControl(target, 'exit')
  await ensureControlMaster(target)
  assert.equal(await checks(), 3, 'disconnect forces a fresh outer check; the socket lock may reuse that proof')
}))

test('concurrent healthy sshExec calls retain the health hint until a transport error occurs', async () => fixture(async ({ dir, target, checks }) => {
  await Promise.all([
    sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }),
    sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }),
  ])
  assert.equal((await ensureControlMaster(target)).mode, 'reused')
  assert.equal(await checks(), 0, 'concurrent healthy calls preserve the warm health hint')

  await writeFile(join(dir, 'transport-error'), '')
  await writeFile(join(dir, 'broken'), '')
  await assert.rejects(sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }), /Connection closed/)
  await ensureControlMaster(target)
  assert.ok(await checks() >= 1, 'transport failure invalidates the health hint')
}))
