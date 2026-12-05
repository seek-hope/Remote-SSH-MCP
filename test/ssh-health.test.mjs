import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ensureControlMaster, sshControl, sshExec, sshRun } from '../src/ssh.js'
import { manageTargets } from '../src/manage.js'
import { saveTargetStore } from '../src/store.js'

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
  if (args.includes('exit')) process.exit(0)
  if (fs.existsSync(dir + '/broken')) { console.error('Control socket connect: No such file or directory'); process.exit(255) }
  console.log('Master running')
  process.exit(0)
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

test('a verified master is reused without a duplicate control process during the short TTL', async () => fixture(async ({ target, checks }) => {
  assert.equal((await ensureControlMaster(target, { interactive: false })).mode, 'reused')
  assert.equal(await checks(), 1)
  assert.equal((await ensureControlMaster(target, { interactive: false })).mode, 'reused')
  assert.equal(await checks(), 1)
}))

test('a real command seeds the hint and a transport failure forces revalidation', async () => fixture(async ({ dir, target, checks }) => {
  await sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' })
  assert.equal((await ensureControlMaster(target, { interactive: false })).mode, 'reused')
  assert.equal(await checks(), 0)
  await writeFile(join(dir, 'transport-error'), '')
  await writeFile(join(dir, 'broken'), '')
  await assert.rejects(sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }), /Connection closed/)
  await ensureControlMaster(target, { interactive: false })
  assert.ok(await checks() >= 2, 'both the outer check and the socket-lock recheck ran')
}))

test('a failed sshRun transport does not seed a health hint', async () => fixture(async ({ dir, target, checks }) => {
  await writeFile(join(dir, 'transport-error'), '')
  await writeFile(join(dir, 'broken'), '')
  await assert.rejects(sshRun({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }), /Connection closed/)
  const result = await ensureControlMaster(target, { interactive: false })
  assert.equal(result.ok, false)
  assert.ok(await checks() >= 1, 'the next call had to verify the stale hint')
}))

test('status checks freshness while disconnect closes a master after reuse is disabled', async () => fixture(async ({ dir, target, checks }) => {
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [{ ...target, controlPersist: 0 }])
  await ensureControlMaster(target, { interactive: false })
  assert.equal((await manageTargets({ action: 'status', target: target.name }, file)).connected, true)
  assert.equal(await checks(), 2, 'explicit status bypasses the hint')
  await manageTargets({ action: 'disconnect', target: target.name }, file)
  const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  assert.equal(calls.filter(args => args.includes('-O') && args.includes('exit')).length, 1)
}))

test('zero disables the hint and invalid configuration fails without spawning ssh', async () => fixture(async ({ target, checks }) => {
  process.env.REMOTE_SSH_HEALTH_CACHE_MS = '0'
  for (let i = 0; i < 2; i++) assert.equal((await ensureControlMaster(target, { interactive: false })).ok, true)
  assert.equal(await checks(), 2)
  process.env.REMOTE_SSH_HEALTH_CACHE_MS = '-1'
  const result = await ensureControlMaster(target, { interactive: false })
  assert.equal(result.ok, false)
  assert.match(result.error, /REMOTE_SSH_HEALTH_CACHE_MS/)
  assert.equal(await checks(), 2)
}))

test('the health hint expires and explicit disconnect invalidates it', async () => fixture(async ({ target, checks }) => {
  process.env.REMOTE_SSH_HEALTH_CACHE_MS = '20'
  assert.equal((await ensureControlMaster(target, { interactive: false })).mode, 'reused')
  assert.equal((await ensureControlMaster(target, { interactive: false })).mode, 'reused')
  assert.equal(await checks(), 1)
  await delay(35)
  assert.equal((await ensureControlMaster(target, { interactive: false })).mode, 'reused')
  assert.equal(await checks(), 2)
  await sshControl(target, 'exit')
  await ensureControlMaster(target, { interactive: false })
  assert.equal(await checks(), 3, 'disconnect forces a fresh outer check; the socket lock may reuse that proof')
}))

test('concurrent healthy sshExec calls retain the health hint until a transport error occurs', async () => fixture(async ({ dir, target, checks }) => {
  await Promise.all([
    sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }),
    sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }),
  ])
  assert.equal((await ensureControlMaster(target, { interactive: false })).mode, 'reused')
  assert.equal(await checks(), 0, 'concurrent healthy calls preserve the warm health hint')

  await writeFile(join(dir, 'transport-error'), '')
  await writeFile(join(dir, 'broken'), '')
  await assert.rejects(sshExec({ target: target.ssh, controlPersist: target.controlPersist, command: 'true' }), /Connection closed/)
  await ensureControlMaster(target, { interactive: false })
  assert.ok(await checks() >= 1, 'transport failure invalidates the health hint')
}))
