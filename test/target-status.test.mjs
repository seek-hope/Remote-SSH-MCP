import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectTargets, listTargets } from '../src/registry.js'
import { installFakeSsh } from './helpers.mjs'

async function fixture(targets, run) {
  const ssh = await installFakeSsh()
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-status-dedup-'))
  const storeFile = join(dir, 'targets.json')
  await writeFile(storeFile, JSON.stringify(targets))
  const previousControl = process.env.REMOTE_SSH_CONTROL_DIR
  process.env.REMOTE_SSH_CONTROL_DIR = join(dir, 'control')
  const counts = async () => {
    const log = await ssh.readLog()
    return { g: log.filter(a => a.includes('-G')).length, check: log.filter(a => a.includes('-O')).length, log }
  }
  try {
    await run({ storeFile, ssh, counts })
  } finally {
    await ssh.cleanup()
    if (previousControl === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previousControl
    await rm(dir, { recursive: true, force: true })
  }
}

test('status dedups ssh -G and -O check by ssh+port per call, checks allow_root per target, and never caches across calls', async () => {
  const targets = [
    { name: 'root_ok_a', backend: 'openssh', ssh: 'dup', workdir: '/srv/a', allow_root: true },
    { name: 'root_deny', backend: 'openssh', ssh: 'dup', workdir: '/srv/b', allow_root: false },
    { name: 'root_ok_b', backend: 'openssh', ssh: 'dup', workdir: '/srv/c', allow_root: true },
    { name: 'other_port', backend: 'openssh', ssh: 'dup', port: 2222, workdir: '/srv/d', allow_root: true },
    { name: 'other_deny', backend: 'openssh', ssh: 'solo', workdir: '/srv/e', allow_root: false },
  ]
  await fixture(targets, async ({ storeFile, counts }) => {
    process.env.FAKE_SSH_STDOUT = 'hostname resolved.example\nuser root\nport 22\n'
    const first = await inspectTargets(storeFile)
    // Without dedup: 5 -G and 3 -O; with per-request dedup: 3 -G and 2 -O (refused targets add none).
    assert.deepEqual(await counts().then(c => [c.g, c.check]), [3, 2])
    assert.deepEqual(first.targets.map(t => t.name), targets.map(t => t.name), 'configuration order preserved')
    const [a, denied, b, port2222, otherDeny] = first.targets
    assert.deepEqual([a.workdir, denied.workdir, b.workdir], ['/srv/a', '/srv/b', '/srv/c'])
    for (const ok of [a, b, port2222]) {
      assert.equal(ok.control_master_active, true)
      assert.equal(ok.resolved.user, 'root')
      assert.equal(ok.resolved.root_mode, 'direct')
      assert.equal(ok.endpoint_error, undefined)
    }
    for (const [item, target] of [[denied, targets[1]], [otherDeny, targets[4]]]) {
      assert.equal(item.endpoint_error.code, 'ROOT_DISABLED')
      assert.ok(item.endpoint_error.message.includes(`"${target.name}"`), 'refusal message names its own target')
      assert.equal(item.control_master_active, false)
      assert.equal(item.resolved, undefined)
    }

    // Second request in the same process must run fresh probes, not reuse the maps.
    await inspectTargets(storeFile)
    assert.deepEqual(await counts().then(c => [c.g, c.check]), [6, 4])

    // Port isolation: -O checks ran once without -p (shared by a/b) and once with -p 2222.
    const portArgs = (await counts()).log.filter(a => a.includes('-O')).map(a => a.includes('-p') ? a[a.indexOf('-p') + 1] : 'default')
    assert.deepEqual(portArgs.slice(0, 2).sort(), ['2222', 'default'])
  })
})

test('non-root duplicate aliases succeed, single-target filter works, list stays offline, and abort starts nothing', async () => {
  const targets = [
    { name: 'one', backend: 'openssh', ssh: 'shared', workdir: '/w1', allow_root: true },
    { name: 'two', backend: 'openssh', ssh: 'shared', workdir: '/w2', allow_root: false },
  ]
  await fixture(targets, async ({ storeFile, counts }) => {
    process.env.FAKE_SSH_STDOUT = 'hostname h\nuser alice\nport 22\n'
    const result = await inspectTargets(storeFile)
    assert.deepEqual(result.targets.map(t => t.resolved?.user), ['alice', 'alice'])
    assert.deepEqual(await counts().then(c => [c.g, c.check]), [1, 1])

    const single = await inspectTargets(storeFile, 'two')
    assert.equal(single.targets.length, 1)
    assert.equal(single.targets[0].workdir, '/w2')
    assert.deepEqual(await counts().then(c => [c.g, c.check]), [2, 2])

    const listed = await listTargets(storeFile)
    assert.deepEqual(listed.targets.map(t => t.name), ['one', 'two'])
    assert.equal((await counts()).log.length, 4, 'list must not invoke ssh')

    const controller = new AbortController()
    controller.abort()
    await assert.rejects(inspectTargets(storeFile, undefined, controller.signal), error => error.code === 'ABORTED')
    assert.equal((await counts()).log.length, 4, 'pre-aborted request starts no ssh work')
  })
})
