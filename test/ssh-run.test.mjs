import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveSshIdentity, sshExec, sshSpawn } from '../src/ssh.js'
import { installLocalSsh } from './helpers.mjs'
import { parseTargets } from '../src/targets.js'
import { installFakeSsh } from './helpers.mjs'

const MiB = 1024 * 1024

test('a command over the single-argument limit is rejected before spawning ssh', async () => {
  await assert.rejects(
    sshSpawn({ target: 'h', controlPersist: 0 }, 'x'.repeat(120_000)),
    /too large for one ssh argument/,
  )
  const spec = await sshSpawn({ target: 'h', controlPersist: 0 }, 'x'.repeat(60_000))
  assert.ok(Buffer.byteLength(spec.args.at(-1)) <= 96 * 1024)
  // Straddle the 96 KiB limit instead of only testing a far-below value.
  const near = await sshSpawn({ target: 'h', controlPersist: 0 }, 'x'.repeat(73_000))
  const nearBytes = Buffer.byteLength(near.args.at(-1))
  assert.ok(nearBytes > 96 * 1024 - 1024 && nearBytes <= 96 * 1024, `accepted just under the limit (${nearBytes})`)
  await assert.rejects(sshSpawn({ target: 'h', controlPersist: 0 }, 'x'.repeat(73_700)), /too large for one ssh argument/)
})

test('nested control directories are created despite a restrictive umask', async () => {
  const base = await mkdtemp(join(tmpdir(), 'remote-ssh-control-nested-'))
  const previous = process.env.REMOTE_SSH_CONTROL_DIR
  const previousUmask = process.umask(0o777)
  const dir = join(base, 'a', 'b', 'control')
  process.env.REMOTE_SSH_CONTROL_DIR = dir
  try {
    const spec = await sshSpawn({ target: 'h', controlPersist: 43200 }, 'true')
    assert.ok(spec.args.some((arg) => arg.includes(dir)))
    assert.equal((await stat(join(base, 'a'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(base, 'a', 'b'))).mode & 0o777, 0o700)
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
  } finally {
    process.umask(previousUmask)
    if (previous === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previous
    await rm(base, { recursive: true, force: true })
  }
})

test('a control directory may contain # and backslash', async () => {
  const base = await mkdtemp(join(tmpdir(), 'remote-ssh-control-chars-'))
  const previous = process.env.REMOTE_SSH_CONTROL_DIR
  const dir = join(base, 'a#b\\c')
  process.env.REMOTE_SSH_CONTROL_DIR = dir
  try {
    const spec = await sshSpawn({ target: 'h', controlPersist: 43200 }, 'true')
    assert.ok(spec.args.some((arg) => arg.includes(dir)))
  } finally {
    if (previous === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previous
    await rm(base, { recursive: true, force: true })
  }
})

test('a control directory that cannot fit a Unix socket path is rejected', async () => {
  const previous = process.env.REMOTE_SSH_CONTROL_DIR
  // sockaddr_un.sun_path is 108 bytes on Linux (104 on macOS); OpenSSH treats
  // an over-long ControlPath as fatal, so the error must name the setting.
  process.env.REMOTE_SSH_CONTROL_DIR = `/tmp/${'x'.repeat(120)}`
  try {
    await assert.rejects(sshSpawn({ target: 'h', controlPersist: 43200 }, 'true'), /ControlPath is too long[\s\S]*REMOTE_SSH_CONTROL_DIR/)
  } finally {
    if (previous === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previous
  }
})

test('an unsafe control directory is rejected before spawning ssh', async () => {
  const previous = process.env.REMOTE_SSH_CONTROL_DIR
  process.env.REMOTE_SSH_CONTROL_DIR = '/tmp/remote ssh control'
  try {
    await assert.rejects(
      sshSpawn({ target: 'h', controlPersist: 43200 }, 'true'),
      /REMOTE_SSH_CONTROL_DIR/,
    )
    process.env.REMOTE_SSH_CONTROL_DIR = '/tmp/${HOME}/control'
    await assert.rejects(
      sshSpawn({ target: 'h', controlPersist: 43200 }, 'true'),
      /REMOTE_SSH_CONTROL_DIR/,
    )
    process.env.REMOTE_SSH_CONTROL_DIR = '/tmp/a\\\\b'
    await assert.rejects(
      sshSpawn({ target: 'h', controlPersist: 43200 }, 'true'),
      /REMOTE_SSH_CONTROL_DIR/,
    )
  } finally {
    if (previous === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previous
  }
})

test('the transport rejects NUL bytes and unpaired surrogates in a command', async () => {
  await assert.rejects(sshSpawn({ target: 'h', controlPersist: 0 }, 'echo \0'), /NUL/)
  await assert.rejects(sshSpawn({ target: 'h', controlPersist: 0 }, 'echo \ud800'), /surrogate/)
  const spec = await sshSpawn({ target: 'h', controlPersist: 0 }, 'echo 😀')
  assert.ok(spec.args.at(-1).includes('base64'))
})

test('target parsing validates current OpenSSH fields and Unicode', () => {
  assert.throws(() => parseTargets([{ backend: 'openssh', name: 'dev', ssh: 'h\ud800', workdir: '/' }]), /surrogate/)
  assert.throws(() => parseTargets([{ backend: 'openssh', name: 'dev', ssh: 'h', workdir: '/bad\ud800' }]), /surrogate/)
  assert.throws(() => parseTargets([{ backend: 'openssh', name: 'bad\ud800', ssh: 'h', workdir: '/' }]), /surrogate/)
  assert.equal(parseTargets([{ backend: 'openssh', name: 'dev', ssh: 'h', workdir: '/' }])[0].port, undefined)
  assert.equal(parseTargets([{ backend: 'openssh', name: 'dev', ssh: 'h', workdir: '/' }])[0].allow_root, true, 'root execution is on by default')
  assert.equal(parseTargets([{ backend: 'tailscale', name: 'dev', node: 'h', user: 'dev', workdir: '/' }])[0].allow_root, true)
  assert.equal(parseTargets([{ backend: 'openssh', name: 'dev', ssh: 'h', workdir: '/', allow_root: false }])[0].allow_root, false)
})

test('resolveSshIdentity keeps a complete -G answer held open by a descendant', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'hold'
  const started = Date.now()
  try {
    const identity = await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 300 })
    assert.equal(identity, 'h\u0000testuser\u000022')
  } finally {
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 250 && elapsed < 1200, `the 300ms timeout path ran (${elapsed}ms)`)
})

test('resolveSshIdentity rejects a partial -G answer on timeout', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'partial'
  const started = Date.now()
  try {
    assert.equal(await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 300 }), undefined)
  } finally {
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 250 && elapsed < 1200, `the 300ms timeout path ran (${elapsed}ms)`)
})

test('resolveSshIdentity rejects a truncated final -G line on timeout', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'truncated'
  const started = Date.now()
  try {
    assert.equal(await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 300 }), undefined)
  } finally {
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 250 && elapsed < 1200, `the 300ms timeout path ran (${elapsed}ms)`)
})

test('resolveSshIdentity preserves UTF-8 split across output chunks', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'split-utf8'
  try {
    assert.equal(await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 2000 }), 'héllo\u0000usér\u000022')
  } finally {
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
})

test('resolveSshIdentity accepts a complete CRLF -G answer', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'crlf'
  try {
    const identity = await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 300 })
    assert.equal(identity, 'h\u0000testuser\u000022')
  } finally {
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
})

test('resolveSshIdentity rejects an answer without a user line on timeout', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'nouser'
  try {
    assert.equal(await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 300 }), undefined)
  } finally {
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
})

test('resolveSshIdentity rejects an incomplete answer that closes cleanly', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'nouser-close'
  const started = Date.now()
  try {
    // Long timeout: this must fail through the post-close completeness check,
    // not the timer.
    assert.equal(await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 5000 }), undefined)
  } finally {
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
  assert.ok(Date.now() - started < 2000, `the close path, not the 5s timer (${Date.now() - started}ms)`)
})

test('resolveSshIdentity aborts promptly when signal aborts', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_G_MODE = 'partial'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 50)
  const started = Date.now()
  try {
    assert.equal(await resolveSshIdentity({ ssh: 'h' }, { timeoutMs: 5000, signal: controller.signal }), undefined)
  } finally {
    clearTimeout(timer)
    delete process.env.FAKE_SSH_G_MODE
    await fake.cleanup()
  }
  assert.ok(Date.now() - started < 1500, 'resolveSshIdentity returned promptly on abort')
})
