import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildConnectCommand, ensureControlMaster, openConnectTerminal, resolveSshIdentity, sshExec, sshRun, sshSpawn } from '../src/ssh.js'
import { setCachedSudoPassword, sudoCacheKey, sudoCacheSize } from '../src/sudocache.js'
import { installFakeSsh } from './helpers.mjs'

test('command and authentication sessions isolate interactive SSH settings but preserve the route and identity', async () => {
  const originalPath = process.env.PATH
  const fake = await installFakeSsh()
  const coreConfig = join(fake.dir, 'config')
  const modernConfig = join(fake.dir, 'modern-config')
  await writeFile(coreConfig, `Host *
  HostName server.example.invalid
  User configured-user
  IdentityFile /test/configured-key
  RequestTTY force
  LocalForward 127.0.0.1:54321 127.0.0.1:22
  ExitOnForwardFailure yes
`)
  await writeFile(modernConfig, `Host *
  HostName server.example.invalid
  User configured-user
  IdentityFile /test/configured-key
  ProxyJump configured-jump
  RemoteCommand echo interactive-login
  RequestTTY force
  SessionType subsystem
  StdinNull yes
  ForkAfterAuthentication yes
  LocalForward 127.0.0.1:54321 127.0.0.1:22
  ExitOnForwardFailure yes
`)
  // The documented minimum is OpenSSH 6.8, which does not understand these
  // config keywords. Only assert them when the local ssh can parse them; the
  // service's IgnoreUnknown list keeps passing those options on older clients.
  const modernSupported = spawnSync('ssh', ['-G', '-F', modernConfig, 'alias'], {
    encoding: 'utf8', env: { ...process.env, PATH: originalPath }, timeout: 5000,
  }).status === 0
  // Guard the probe itself: on a client new enough for all these keywords it
  // must report supported, otherwise the modern assertions silently vanish.
  const version = spawnSync('ssh', ['-V'], { encoding: 'utf8', env: { ...process.env, PATH: originalPath } })
  const versionText = `${version.stdout ?? ''}${version.stderr ?? ''}`
  const modernClient = /OpenSSH_(\d+)\.(\d+)/.exec(versionText)
  if (modernClient && (Number(modernClient[1]) > 8 || (Number(modernClient[1]) === 8 && Number(modernClient[2]) >= 7))) {
    assert.equal(modernSupported, true, 'the feature probe must detect supported options')
  }
  const config = modernSupported ? modernConfig : coreConfig
  try {
    await sshExec({ target: 'alias', port: 2200, controlPersist: 0, command: 'true' })
    process.env.FAKE_SSH_MARK = '0'
    await sshRun({ target: 'alias', port: 2200, controlPersist: 0, command: 'true' })
    delete process.env.FAKE_SSH_MARK
    const terminal = spawnSync('sh', ['-c', buildConnectCommand({ ssh: 'alias', port: 2200 })], { encoding: 'utf8' })
    assert.equal(terminal.status, 0, terminal.stderr)
    const calls = await fake.readLog()
    assert.equal(calls.length, 3)
    for (const args of calls) {
      assert.ok(args.includes('RemoteCommand=none'), 'must not combine configured and MCP commands')
      assert.ok(args.includes('ClearAllForwardings=yes'), 'must not rebind configured forwarded ports')
      const native = spawnSync('ssh', ['-G', '-F', config, ...args], {
        encoding: 'utf8', env: { ...process.env, PATH: originalPath }, timeout: 5000,
      })
      assert.equal(native.status, 0, native.stderr)
      const expected = ['hostname server.example.invalid', 'user configured-user', 'port 2200',
        'identityfile /test/configured-key', 'requesttty false', 'clearallforwardings yes',
        'serveraliveinterval 30', 'serveralivecountmax 3']
      if (modernSupported) expected.push('proxyjump configured-jump')
      for (const line of expected) {
        // OpenSSH releases print RequestTTY=no as either "no" or "false".
        assert.ok(native.stdout.replace('requesttty no', 'requesttty false').includes(line), line)
      }
      assert.doesNotMatch(native.stdout, /^localforward /m)
      assert.doesNotMatch(native.stdout, /remotecommand echo interactive-login/)
      if (!args.includes('-f')) {
        if (modernSupported) {
          for (const line of ['sessiontype default', 'stdinnull no', 'forkafterauthentication no']) {
            assert.ok(native.stdout.includes(line), line)
          }
        }
      } else {
        if (modernSupported) assert.ok(native.stdout.includes('sessiontype none'))
        assert.ok(args.includes('BatchMode=no'))
        assert.ok(args.includes('StrictHostKeyChecking=ask'))
      }
    }
  } finally {
    delete process.env.FAKE_SSH_MARK
    await fake.cleanup()
  }
})

test('headless and terminal keepalive overrides are consistent and validated', async () => {
  const keys = ['REMOTE_SSH_SERVER_ALIVE_INTERVAL', 'REMOTE_SSH_SERVER_ALIVE_COUNT_MAX']
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    process.env.REMOTE_SSH_SERVER_ALIVE_INTERVAL = '15'
    process.env.REMOTE_SSH_SERVER_ALIVE_COUNT_MAX = '5'
    const spec = await sshSpawn({ target: 'offline', controlPersist: 0 }, 'true')
    const terminal = buildConnectCommand({ ssh: 'offline' })
    for (const option of ['ServerAliveInterval=15', 'ServerAliveCountMax=5']) {
      assert.ok(spec.args.includes(option))
      assert.ok(terminal.includes(option))
    }
    process.env.REMOTE_SSH_SERVER_ALIVE_INTERVAL = '0'
    assert.ok((await sshSpawn({ target: 'offline', controlPersist: 0 }, 'true')).args.includes('ServerAliveInterval=0'))
    process.env.REMOTE_SSH_SERVER_ALIVE_INTERVAL = '-1'
    await assert.rejects(sshSpawn({ target: 'offline', controlPersist: 0 }, 'true'), /REMOTE_SSH_SERVER_ALIVE_INTERVAL/)
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('shared transport selects POSIX sh and preserves stdin, quotes and exit status', async () => {
  const fake = await installFakeSsh()
  await writeFile(join(fake.dir, 'ssh'), `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const command = process.argv.at(-1)
if (!command.startsWith('sh -c ') || /[\\n\\r!]/.test(command)) {
  console.error('Non-POSIX login shell: explicitly select sh before sending shell syntax')
  process.exit(2)
}
const result = spawnSync('sh', ['-c', command], { stdio: 'inherit' })
process.exit(result.status ?? 1)
`)
  const payload = "quote' $HOME `uname` 中文\nsecond line\n"
  try {
    const opts = { target: 'alias', controlPersist: 0, stdin: payload, command: '# Multiline script!\nbody=$(cat); printf "%s\\n" "$body"' }
    assert.equal((await sshExec(opts)).toString(), payload)
    const result = await sshRun({ ...opts, command: opts.command + '; printf error >&2; exit 7' })
    assert.equal(result.stdout, payload.trimEnd())
    assert.equal(result.stderr, 'error')
    assert.equal(result.code, 7)
    await writeFile(join(fake.dir, 'base64'), '#!/bin/sh\nexit 127\n', { mode: 0o755 })
    await assert.rejects(sshExec(opts), /exit 127/)
  } finally {
    await fake.cleanup()
  }
})

test('a terminal that exits unsuccessfully is not reported as opened', async () => {
  const fake = await installFakeSsh()
  const before = { REMOTE_SSH_TERMINAL: process.env.REMOTE_SSH_TERMINAL, REMOTE_SSH_CONTROL_DIR: process.env.REMOTE_SSH_CONTROL_DIR }
  const launcher = join(fake.dir, 'terminal.cjs')
  await writeFile(launcher, 'process.exit(3)\n')
  process.env.REMOTE_SSH_TERMINAL = `"${process.execPath}" "${launcher}"`
  process.env.REMOTE_SSH_CONTROL_DIR = join(fake.dir, 'control')
  try {
    const result = await openConnectTerminal({ name: 'alias', ssh: 'alias' })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.match(result.error, /exit.*3/)
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fake.cleanup()
  }
})

test('Linux terminal detection tries the next launcher after an immediate failure', { skip: process.platform !== 'linux' }, async () => {
  const fake = await installFakeSsh()
  const before = { REMOTE_SSH_TERMINAL: process.env.REMOTE_SSH_TERMINAL, REMOTE_SSH_CONTROL_DIR: process.env.REMOTE_SSH_CONTROL_DIR }
  const marker = join(fake.dir, 'launched')
  await writeFile(join(fake.dir, 'gnome-terminal'), `#!${process.execPath}\nprocess.exit(1)\n`, { mode: 0o755 })
  await writeFile(join(fake.dir, 'konsole'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok')\n`, { mode: 0o755 })
  delete process.env.REMOTE_SSH_TERMINAL
  process.env.REMOTE_SSH_CONTROL_DIR = join(fake.dir, 'control')
  process.env.PATH = fake.dir
  try {
    const result = await openConnectTerminal({ name: 'alias', ssh: 'alias' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.terminal, 'konsole')
    assert.equal(await readFile(marker, 'utf8'), 'ok')
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fake.cleanup()
  }
})

test('the credential identity resolves host, user and port through ssh -G', async () => {
  const probe = spawnSync('ssh', ['-G', 'h'], { encoding: 'utf8', timeout: 5000 })
  const identity = await resolveSshIdentity({ ssh: 'h' })
  assert.equal(identity !== undefined, probe.status === 0, 'resolveSshIdentity must parse a working ssh -G')
  if (probe.status !== 0) return // ssh -G unavailable in this environment
  const [host, user, port] = identity.split('\u0000')
  assert.ok(host.length > 0)
  assert.ok(user.length > 0)
  assert.match(port, /^\d+$/)
})

test('a headless warm-up failure that mentions host keys does not clear the cache on a non-255 exit', async () => {
  const fake = await installFakeSsh()
  const before = {
    control: process.env.REMOTE_SSH_CONTROL_DIR,
    mode: process.env.FAKE_SSH_G_MODE,
    path: process.env.FAKE_SSH_CONTROL_PATH,
    exit: process.env.FAKE_SSH_EXIT,
    stderr: process.env.FAKE_SSH_STDERR,
  }
  process.env.REMOTE_SSH_CONTROL_DIR = join(fake.dir, 'control')
  process.env.FAKE_SSH_G_MODE = 'controlpath-ok'
  process.env.FAKE_SSH_CONTROL_PATH = join(fake.dir, 'cp')
  process.env.FAKE_SSH_EXIT = '1'
  process.env.FAKE_SSH_STDERR = 'Host key verification failed.\n'
  setCachedSudoPassword(sudoCacheKey({ ssh: 'h' }), Buffer.from('x'))
  try {
    const result = await ensureControlMaster(
      { ssh: 'h', name: 'h', port: undefined, controlPersist: 43200 },
      { interactive: false },
    )
    assert.equal(result.ok, false)
    assert.match(result.error, /exit 1/)
    assert.equal(sudoCacheSize(), 1, 'a remote exit 1 mentioning host keys does not clear the credential')
  } finally {
    for (const [key, name] of Object.entries({
      control: 'REMOTE_SSH_CONTROL_DIR',
      mode: 'FAKE_SSH_G_MODE',
      path: 'FAKE_SSH_CONTROL_PATH',
      exit: 'FAKE_SSH_EXIT',
      stderr: 'FAKE_SSH_STDERR',
    })) {
      if (before[key] === undefined) delete process.env[name]
      else process.env[name] = before[key]
    }
    await fake.cleanup()
  }
})

test('the controlpath probe ignores stdin instead of blocking', async () => {
  const fake = await installFakeSsh()
  const before = {
    control: process.env.REMOTE_SSH_CONTROL_DIR,
    mode: process.env.FAKE_SSH_G_MODE,
    path: process.env.FAKE_SSH_CONTROL_PATH,
    match: process.env.FAKE_SSH_FAIL_MATCH,
    exit: process.env.FAKE_SSH_FAIL_EXIT,
  }
  process.env.REMOTE_SSH_CONTROL_DIR = join(fake.dir, 'control')
  process.env.FAKE_SSH_G_MODE = 'controlpath-stdin'
  process.env.FAKE_SSH_CONTROL_PATH = join(fake.dir, 'cp')
  process.env.FAKE_SSH_FAIL_MATCH = '-O'
  process.env.FAKE_SSH_FAIL_EXIT = '1'
  const started = Date.now()
  try {
    const result = await ensureControlMaster(
      { ssh: 'h', name: 'h', port: undefined, controlPersist: 43200 },
      { interactive: false },
    )
    assert.equal(result.ok, true, 'the -G probe completed and the headless connection started')
  } finally {
    for (const [key, name] of Object.entries({
      control: 'REMOTE_SSH_CONTROL_DIR',
      mode: 'FAKE_SSH_G_MODE',
      path: 'FAKE_SSH_CONTROL_PATH',
      match: 'FAKE_SSH_FAIL_MATCH',
      exit: 'FAKE_SSH_FAIL_EXIT',
    })) {
      if (before[key] === undefined) delete process.env[name]
      else process.env[name] = before[key]
    }
    await fake.cleanup()
  }
  assert.ok(Date.now() - started < 3000, `the -G probe did not block on stdin (${Date.now() - started}ms)`)
})

test('a truncated controlpath answer is not used to warm a master', async () => {
  const fake = await installFakeSsh()
  const before = { control: process.env.REMOTE_SSH_CONTROL_DIR, mode: process.env.FAKE_SSH_G_MODE, match: process.env.FAKE_SSH_FAIL_MATCH, exit: process.env.FAKE_SSH_FAIL_EXIT }
  process.env.REMOTE_SSH_CONTROL_DIR = join(fake.dir, 'control')
  process.env.FAKE_SSH_G_MODE = 'controlpath-truncated'
  process.env.FAKE_SSH_FAIL_MATCH = '-O'
  process.env.FAKE_SSH_FAIL_EXIT = '1'
  try {
    const result = await ensureControlMaster(
      { ssh: 'h', name: 'h', port: undefined, controlPersist: 43200 },
      { interactive: false },
    )
    assert.equal(result.ok, false)
    assert.match(result.error, /ControlPath/)
  } finally {
    for (const [key, value] of Object.entries(before)) {
      const name = { control: 'REMOTE_SSH_CONTROL_DIR', mode: 'FAKE_SSH_G_MODE', match: 'FAKE_SSH_FAIL_MATCH', exit: 'FAKE_SSH_FAIL_EXIT' }[key]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await fake.cleanup()
  }
})

test('a selective -O failure does not match a path that merely contains -O', async () => {
  const fake = await installFakeSsh()
  const before = {
    control: process.env.REMOTE_SSH_CONTROL_DIR,
    mode: process.env.FAKE_SSH_G_MODE,
    path: process.env.FAKE_SSH_CONTROL_PATH,
    match: process.env.FAKE_SSH_FAIL_MATCH,
    exit: process.env.FAKE_SSH_FAIL_EXIT,
  }
  process.env.REMOTE_SSH_CONTROL_DIR = join(fake.dir, 'control')
  process.env.FAKE_SSH_G_MODE = 'controlpath-ok'
  // A random mkdtemp name can contain this sequence too; argv matching must
  // compare whole options, not arbitrary substrings of paths.
  process.env.FAKE_SSH_CONTROL_PATH = join(fake.dir, 'control-path-with-O')
  process.env.FAKE_SSH_FAIL_MATCH = '-O'
  process.env.FAKE_SSH_FAIL_EXIT = '1'
  try {
    const result = await ensureControlMaster(
      { ssh: 'h', name: 'h', port: undefined, controlPersist: 43200 },
      { interactive: false },
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.mode, 'started')
  } finally {
    for (const [key, value] of Object.entries(before)) {
      const name = {
        control: 'REMOTE_SSH_CONTROL_DIR',
        mode: 'FAKE_SSH_G_MODE',
        path: 'FAKE_SSH_CONTROL_PATH',
        match: 'FAKE_SSH_FAIL_MATCH',
        exit: 'FAKE_SSH_FAIL_EXIT',
      }[key]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await fake.cleanup()
  }
})
