import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSudoPromptScript, markerLineWatcher, runSudoCommand, sudoPasswordPrompt } from '../src/sudo.js'
import { makeSudoTool } from '../src/tools/sudo.js'
import {
  clearAllSudoPasswords,
  getCachedSudoPasswordEntry,
  setCachedSudoPassword,
  sudoCacheKey,
  sudoCacheSize,
} from '../src/sudocache.js'
import { resolveSshIdentity } from '../src/ssh.js'
import { manageTargets } from '../src/manage.js'
import { saveTargetStore } from '../src/store.js'
import { installLocalSsh, installFakeSsh, installFakeSudo, installFakeTerminal } from './helpers.mjs'

const target = { ssh: 'h', name: 'h', port: undefined, controlPersist: 0 }
const key = sudoCacheKey(target)
const linux = { skip: process.platform !== 'linux' }

test.beforeEach(() => {
  clearAllSudoPasswords()
  delete process.env.REMOTE_SSH_SUDO_CACHE_MS
})

/**
 * The fake ssh executes the real remote wrapper locally; the fake sudo
 * emulates the ticket/password modes. The terminal fake delivers the password
 * without a desktop session.
 */
async function harness(options = {}) {
  const ssh = await installLocalSsh()
  const sudo = await installFakeSudo({ dir: ssh.dir, ...options })
  const term = await installFakeTerminal({ password: options.terminalPassword ?? options.password ?? 'fakepw', delayMs: options.terminalDelayMs ?? 0 })
  return {
    ssh,
    sudo,
    term,
    async cleanup() {
      await term.cleanup()
      await sudo.cleanup()
      await ssh.cleanup()
    },
  }
}

const run = (extra = {}) => runSudoCommand(target, { command: 'id -u', workdir: '/', timeoutMs: 10_000, ...extra })

test('the sudo prompt deduplicates a default name and labels IPv6 ports unambiguously', () => {
  assert.equal(sudoPasswordPrompt({ name: 'h', ssh: 'h' }), 'sudo password for h: ')
  assert.equal(sudoPasswordPrompt({ name: 'h', ssh: 'h', port: 2222 }), 'sudo password for h (port 2222): ')
  assert.equal(
    sudoPasswordPrompt({ name: 'gpu', ssh: 'user@::1', port: 2222 }),
    'sudo password for gpu (user@::1 (port 2222)): ',
  )
  const long = sudoPasswordPrompt({ name: 'h', ssh: 'x'.repeat(150), port: 2222 })
  assert.match(long, /\(port 2222\)/, 'the port survives a truncated destination')
  const split = sudoPasswordPrompt({ name: '😀'.repeat(39) + 'x' + '😀', ssh: 'h' })
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(split), 'no lone high surrogate at the cut')
  assert.match(sudoPasswordPrompt({ name: 'a\u2028b', ssh: 'h' }), /a\?b/)
})

test('the terminal prompt reads the password silently and delivers it over the private socket', () => {
  const script = buildSudoPromptScript({
    socket: '/tmp/sudo/askpass.sock',
    prompt: 'sudo password for h [h]: ',
    promptTimeoutSeconds: 150,
    nodePath: '/usr/bin/node',
  })
  // Read without echo, into a shell variable; never written to a file.
  assert.match(script, /read -r -s -t 150 pw/)
  assert.match(script, /set \+x \+v/)
  assert.match(script, /unset HISTFILE/)
  // The value is piped to the local node client (a builtin printf, never argv).
  assert.match(script, /printf 'OK\\n%s' "\$pw" \|/)
  assert.match(script, /askpass\.sock/)
  // The prompt path does not run the remote command or create result files.
  assert.doesNotMatch(script, /\bssh\b/)
  assert.doesNotMatch(script, /stdout|stderr|ssh\.pid/)
})

test('a valid remote ticket runs the command once without a password or terminal', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: 'printf root; exit 7' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.code, 7)
    assert.equal(result.stdout, 'root')
    assert.equal((await h.term.readLog()).length, 0, 'no terminal for a passwordless sudo')
    const sudoLog = await h.sudo.readLog()
    assert.equal(sudoLog.length, 3, 'probe, command-mode ticket check, and one command invocation')
    assert.equal(sudoLog.filter(line => line.includes(' -- ')).length, 1, 'the command runs exactly once')
    assert.doesNotMatch(JSON.stringify(sudoLog), /fakepw/)
    assert.doesNotMatch(JSON.stringify(await h.ssh.readLog()), /fakepw/, 'the password never enters ssh argv')
  } finally {
    await h.cleanup()
  }
})

test('invalid sudo limits are rejected before authentication or command execution', async () => {
  const h = await harness({ ticket: true })
  const dir = await mkdtemp(join(tmpdir(), 'remote-sudo-budget-'))
  const marker = join(dir, 'executed')
  try {
    const tool = makeSudoTool(target, '/')
    for (const bad of [{ max_stdout: 0 }, { max_stderr: 1024 * 1024 }, { timeoutMs: 0 }, { timeoutMs: 600001 }]) {
      await assert.rejects(tool.execute({ command: `touch ${JSON.stringify(marker)}`, ...bad }, {}), /sudo:/)
    }
    await assert.rejects(readFile(marker), error => error.code === 'ENOENT')
    assert.equal((await h.sudo.readLog()).length, 0, 'no sudo probe was started')
    assert.equal((await h.ssh.readLog()).length, 0, 'no SSH connection was started')
  } finally {
    await h.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a password entered once is reused from memory without another prompt', async () => {
  const h = await harness({ password: 'fakepw' })
  try {
    const first = await run({ command: 'printf root' })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.stdout, 'root')
    assert.equal((await h.term.readLog()).length, 1)
    const cached = getCachedSudoPasswordEntry(key, { identity: await resolveSshIdentity(target) })
    assert.equal(cached?.password.toString(), 'fakepw')
    cached?.password.fill(0)

    const second = await run({ command: 'printf root' })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal((await h.term.readLog()).length, 1, 'the cached password avoided a second terminal')
    assert.equal((await h.sudo.readLog()).filter(line => line.startsWith('-S ')).length, 2, 'both calls validated a password')
    assert.equal((await h.sudo.readLog()).filter(line => line.includes(' -- ')).length, 2)
    assert.doesNotMatch(JSON.stringify(await h.ssh.readLog()), /fakepw/)
  } finally {
    await h.cleanup()
  }
})

test('a rejected password is reported, not cached, and no command runs', async () => {
  const h = await harness({ password: 'right', terminalPassword: 'wrong' })
  try {
    const result = await run()
    assert.equal(result.ok, false)
    assert.match(result.error, /sudo authentication failed/)
    assert.match(result.error, /incorrect password/)
    assert.doesNotMatch(result.error, /wrong/)
    assert.equal(sudoCacheSize(), 0, 'a rejected password must not be cached')
    assert.equal((await h.sudo.readLog()).filter(line => line.includes(' -- ')).length, 0, 'the command never ran')
    assert.equal((await h.term.readLog()).length, 1)

    const again = await run()
    assert.equal(again.ok, false)
    assert.equal((await h.term.readLog()).length, 2, 'the rejected password was not reused')
  } finally {
    await h.cleanup()
  }
})

test('a disabled cache is not used even when an entry is still present', async () => {
  const h = await harness({ password: 'fakepw' })
  setCachedSudoPassword(key, Buffer.from('stale'), 60_000)
  process.env.REMOTE_SSH_SUDO_CACHE_MS = '0'
  try {
    const result = await run()
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal((await h.term.readLog()).length, 1, 'the disabled cache was bypassed')
  } finally {
    delete process.env.REMOTE_SSH_SUDO_CACHE_MS
    await h.cleanup()
  }
})

test('a failed no-cache prompt does not drop unrelated cached slots', async () => {
  const h = await harness({ password: 'right', terminalPassword: 'wrong' })
  setCachedSudoPassword(key, Buffer.from('keep'), 60_000)
  process.env.REMOTE_SSH_SUDO_CACHE_MS = '0'
  try {
    const result = await run()
    assert.equal(result.ok, false)
    assert.match(result.error, /sudo authentication failed/)
    assert.equal(sudoCacheSize(), 1, 'the disabled-cache call did not clear another slot')
    assert.equal(getCachedSudoPasswordEntry(key)?.password.toString(), 'keep')
  } finally {
    delete process.env.REMOTE_SSH_SUDO_CACHE_MS
    await h.cleanup()
  }
})

test('a stale cached password is dropped and the next call asks again', async () => {
  const h = await harness({ password: 'fakepw' })
  const identity = await resolveSshIdentity(target)
  setCachedSudoPassword(key, Buffer.from('stale'), undefined, Date.now(), undefined, identity)
  try {
    const first = await run()
    assert.equal(first.ok, false)
    assert.match(first.error, /sudo authentication failed/)
    assert.equal(sudoCacheSize(), 0, 'the rejected credential is dropped')
    assert.equal((await h.term.readLog()).length, 0, 'a stale credential is not retried in the same call')
    assert.equal((await h.sudo.readLog()).filter(line => line.includes(' -- ')).length, 0, 'the command never ran')

    const second = await run()
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal((await h.term.readLog()).length, 1, 'the next call asks for the replacement password')
    const cached = getCachedSudoPasswordEntry(key, { identity: await resolveSshIdentity(target) })
    assert.equal(cached?.password.toString(), 'fakepw')
    cached?.password.fill(0)
  } finally {
    await h.cleanup()
  }
})

test('concurrent sudo calls on one destination share a single terminal prompt', async () => {
  const h = await harness({ password: 'fakepw' })
  try {
    const [a, b] = await Promise.all([run(), run()])
    assert.equal(a.ok, true, JSON.stringify(a))
    assert.equal(b.ok, true, JSON.stringify(b))
    assert.equal((await h.term.readLog()).length, 1, 'one prompt serves both calls')
  } finally {
    await h.cleanup()
  }
})

test('a transient ssh -G failure does not lose a concurrent verified credential', async () => {
  const h = await harness({ password: 'fakepw' })
  const failFile = join(h.ssh.dir, 'g-fail-once')
  await writeFile(failFile, '')
  process.env.FAKE_SSH_G_FAIL_FILE = failFile
  try {
    const results = await Promise.all([run({ command: 'printf a' }), run({ command: 'printf b' })])
    assert.deepEqual(results.map(r => r.ok), [true, true], JSON.stringify(results))
    assert.deepEqual(results.map(r => r.stdout), ['a', 'b'])
    assert.equal((await h.term.readLog()).length, 2, 'one prompt per resolved identity')
    assert.equal(sudoCacheSize(), 2, 'neither identity slot overwrites the other')
  } finally {
    delete process.env.FAKE_SSH_G_FAIL_FILE
    await h.cleanup()
  }
})

test('a missing terminal surfaces an error instead of blocking', async () => {
  const h = await harness({ password: 'fakepw' })
  const previous = process.env.REMOTE_SSH_TERMINAL
  process.env.REMOTE_SSH_TERMINAL = 'remote-ssh-no-such-terminal-xyz'
  try {
    const result = await run({ timeoutMs: 5000 })
    assert.equal(result.ok, false)
    assert.match(result.error, /cannot open a terminal for the sudo password/)
  } finally {
    if (previous === undefined) delete process.env.REMOTE_SSH_TERMINAL
    else process.env.REMOTE_SSH_TERMINAL = previous
    await h.cleanup()
  }
})

test('a terminal that never delivers a password is bounded by the prompt budget', async () => {
  const h = await harness({ password: 'fakepw' })
  const previous = process.env.REMOTE_SSH_TERMINAL
  process.env.REMOTE_SSH_TERMINAL = 'true' // exits without sending a password
  try {
    const started = Date.now()
    const result = await run({ timeoutMs: 600 })
    const elapsed = Date.now() - started
    assert.equal(result.ok, false)
    assert.match(result.error, /no sudo password was entered/)
    assert.ok(elapsed < 3000, `the call returned after ${elapsed}ms`)
  } finally {
    if (previous === undefined) delete process.env.REMOTE_SSH_TERMINAL
    else process.env.REMOTE_SSH_TERMINAL = previous
    await h.cleanup()
  }
})

test('REMOTE_SSH_SUDO_CACHE_MS=0 prompts for every call and stores nothing', async () => {
  process.env.REMOTE_SSH_SUDO_CACHE_MS = '0'
  const h = await harness({ password: 'fakepw' })
  try {
    assert.equal((await run()).ok, true)
    assert.equal((await run()).ok, true)
    assert.equal((await h.term.readLog()).length, 2)
    assert.equal(sudoCacheSize(), 0)
  } finally {
    delete process.env.REMOTE_SSH_SUDO_CACHE_MS
    await h.cleanup()
  }
})

test('the command runs inside the sudo working directory', async () => {
  const h = await harness({ ticket: true })
  const dir = await mkdtemp(join(tmpdir(), 'remote-sudo-cwd-'))
  try {
    const result = await run({ command: 'pwd', workdir: dir })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.stdout.trim(), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await h.cleanup()
  }
})

test('a missing working directory is reported as such, not as an authentication failure', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ workdir: '/definitely/not/a/real/directory-xyz' })
    assert.equal(result.ok, false)
    assert.match(result.error, /cannot change to remote working directory/)
    assert.equal((await h.term.readLog()).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a sudoers that does not keep a ticket is reported instead of leaking the password', async () => {
  const h = await harness({ password: 'fakepw', noTicket: true })
  try {
    const result = await run()
    assert.equal(result.ok, false)
    assert.match(result.error, /timestamp_timeout/)
    assert.equal((await h.sudo.readLog()).filter(line => line.includes(' -- ')).length, 0, 'the command never ran')
  } finally {
    await h.cleanup()
  }
})

test('a sudo policy refusal never opens a password terminal', async () => {
  const h = await harness({ policy: true })
  try {
    const result = await run()
    assert.equal(result.ok, false)
    assert.match(result.error, /sudo is not permitted/)
    assert.equal((await h.term.readLog()).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a sudo configuration error is reported without opening a password terminal', async () => {
  const h = await harness({ configError: true })
  try {
    const result = await run()
    assert.equal(result.ok, false)
    assert.match(result.error, /sudo configuration error/)
    assert.doesNotMatch(result.error, /authentication failed/)
    assert.equal((await h.term.readLog()).length, 0, 'a configuration error is not an authentication challenge')
  } finally {
    await h.cleanup()
  }
})

test('the command cannot read a password sudo did not consume', linux, async () => {
  // NOPASSWD simulation: the password is sent (the probe failed) but sudo
  // does not read it. The wrapper must drain it before user code starts.
  const h = await harness({ password: 'fakepw', skipRead: true })
  try {
    const result = await run({ command: 'readlink /proc/$$/fd/0; cat /proc/$PPID/fd/0 2>/dev/null; echo "rc=$?"' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.match(result.stdout, /^\/dev\/null\n/, 'the command own stdin is /dev/null')
    assert.match(result.stdout, /rc=0/, 'the ancestor stdin must be readable, otherwise this test proves nothing')
    assert.doesNotMatch(result.stdout, /fakepw/, 'the password must not be readable by the command')
  } finally {
    await h.cleanup()
  }
})

test('a command syntax error is a command failure, not an authentication failure', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: 'if true' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.code, 2)
    assert.match(result.stderr, /syntax error/)
    assert.equal((await h.term.readLog()).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('a command that kills itself is reported once, never re-run', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: 'kill -9 $$' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.code, 137)
    assert.equal((await h.term.readLog()).length, 0)
    assert.equal((await h.sudo.readLog()).filter(line => line.includes(' -- ')).length, 1)
  } finally {
    await h.cleanup()
  }
})

test('the command exit code is preserved, including 255', async () => {
  const h = await harness({ ticket: true })
  try {
    assert.equal((await run({ command: 'exit 255' })).code, 255)
    assert.equal((await run({ command: 'exit 42' })).code, 42)
    const result = await makeSudoTool({ ...target, root: '/' }).execute(
      { command: 'printf partial; exit 42' },
      {},
      (text, extra) => ({ content: [{ type: 'text', text }], ...extra }),
    )
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /partial/)
    assert.match(result.content[0].text, /exit code: 42/)
  } finally {
    await h.cleanup()
  }
})

test('large stdout is tail-truncated with the documented flag', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: "head -c 600000 /dev/zero | tr '\\0' a" })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.stdoutTruncated, true)
    assert.ok(result.stdout.length <= 512 * 1024)
  } finally {
    await h.cleanup()
  }
})

test('removing, changing the destination of, or disconnecting a target drops its credential', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-sudo-manage-'))
  const storeFile = join(dir, 'targets.json')
  const ssh = await installLocalSsh()
  try {
    await saveTargetStore(storeFile, [{ name: 'h', ssh: 'h', root: '/', controlPersist: 0 }])
    setCachedSudoPassword(sudoCacheKey({ ssh: 'h' }), Buffer.from('x'))
    await manageTargets({ action: 'remove', target: 'h' }, storeFile)
    assert.equal(sudoCacheSize(), 0, 'remove clears the destination credential')

    await saveTargetStore(storeFile, [{ name: 'h', ssh: 'h', root: '/', controlPersist: 0 }])
    setCachedSudoPassword(sudoCacheKey({ ssh: 'h' }), Buffer.from('x'))
    await manageTargets({ action: 'update', target: 'h', root: '/tmp' }, storeFile)
    assert.equal(sudoCacheSize(), 1, 'an unrelated update keeps the credential')

    await manageTargets({ action: 'update', target: 'h', ssh: 'h2' }, storeFile)
    assert.equal(sudoCacheSize(), 0, 'changing ssh clears the old destination credential')

    setCachedSudoPassword(sudoCacheKey({ ssh: 'h2' }), Buffer.from('x'))
    await manageTargets({ action: 'disconnect', target: 'h' }, storeFile)
    assert.equal(sudoCacheSize(), 0, 'disconnect clears the credential even with ControlPersist disabled')
  } finally {
    await ssh.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a command that floods stderr and exits or kills itself is still reported as run', async () => {
  const h = await harness({ ticket: true })
  try {
    const exited = await run({ command: "head -c 200000 /dev/zero | tr '\\0' a >&2; exit 3" })
    assert.equal(exited.ok, true, JSON.stringify(exited))
    assert.equal(exited.code, 3)
    assert.equal(exited.stderrTruncated, true)
    const killed = await run({ command: "head -c 200000 /dev/zero | tr '\\0' a >&2; kill -9 $$" })
    assert.equal(killed.ok, true, JSON.stringify(killed))
    assert.equal(killed.code, 137)
  } finally {
    await h.cleanup()
  }
})

test('large sudo stdout is tail-truncated with the documented flag', async () => {
  const h = await harness({ password: 'fakepw' })
  try {
    const result = await run({ command: 'python3 -c "import sys; sys.stdout.write(\'A\' * 700000)"', maxStdout: 512 * 1024 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.stdoutTruncated, true)
    assert.ok(result.stdout.length <= 512 * 1024, `capped (${result.stdout.length})`)
    assert.ok(result.stdout.length > 480 * 1024, `not silently tiny (${result.stdout.length})`)
    assert.ok(result.stdout.endsWith('A'))
  } finally {
    await h.cleanup()
  }
})

test('a command timeout is reported as a timeout', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: 'sleep 2', timeoutMs: 400 })
    assert.equal(result.ok, false)
    assert.equal(result.timedOut, true)
  } finally {
    await h.cleanup()
  }
})

test('disconnect clears the credential even when closing the master fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-sudo-disconnect-'))
  const storeFile = join(dir, 'targets.json')
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_FAIL_MATCH = '-O'
  process.env.FAKE_SSH_FAIL_EXIT = '1'
  process.env.FAKE_SSH_FAIL_STDERR = 'Control socket connect: Permission denied\n'
  try {
    await saveTargetStore(storeFile, [{ name: 'h', ssh: 'h', root: '/', controlPersist: 43200 }])
    setCachedSudoPassword(sudoCacheKey({ ssh: 'h' }), Buffer.from('x'))
    await assert.rejects(
      manageTargets({ action: 'disconnect', target: 'h' }, storeFile),
      /Permission denied|Failed to disconnect/,
    )
    assert.equal(sudoCacheSize(), 0, 'an explicit disconnect drops the credential even on an error path')
  } finally {
    delete process.env.FAKE_SSH_FAIL_MATCH
    delete process.env.FAKE_SSH_FAIL_EXIT
    delete process.env.FAKE_SSH_FAIL_STDERR
    await fake.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disconnect clears the credential even when the control directory cannot be created', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-sudo-disconnect-throw-'))
  const storeFile = join(dir, 'targets.json')
  const previous = process.env.REMOTE_SSH_CONTROL_DIR
  process.env.REMOTE_SSH_CONTROL_DIR = '/proc/remote-ssh-no-such-control-dir'
  try {
    await saveTargetStore(storeFile, [{ name: 'h', ssh: 'h', root: '/', controlPersist: 43200 }])
    setCachedSudoPassword(sudoCacheKey({ ssh: 'h' }), Buffer.from('x'))
    await assert.rejects(manageTargets({ action: 'disconnect', target: 'h' }, storeFile))
    assert.equal(sudoCacheSize(), 0, 'a thrown close failure still drops the credential')
  } finally {
    if (previous === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('a drain that cannot run refuses to execute the command', linux, async () => {
  const ssh = await installLocalSsh()
  const sudo = await installFakeSudo({ dir: ssh.dir, password: 'fakepw', skipRead: true })
  const term = await installFakeTerminal({ password: 'fakepw' })
  const shimDir = await mkdtemp(join(tmpdir(), 'shim-bash-'))
  await writeFile(join(shimDir, 'bash'), '#!/bin/sh\nexit 126\n', { mode: 0o755 })
  const previousPath = process.env.PATH
  const previousTerm = process.env.REMOTE_SSH_TERMINAL
  process.env.PATH = `${shimDir}:${previousPath}`
  // The prompt launcher must keep working while the remote wrapper's bash is
  // the failing shim.
  process.env.REMOTE_SSH_TERMINAL = `/bin/bash ${join(term.dir, 'terminal.sh')}`
  try {
    const result = await run({ command: 'id' })
    assert.equal(result.ok, false)
    assert.match(result.error, /could not be drained safely/)
    assert.equal((await sudo.readLog()).filter(line => line.includes(' -- ')).length, 0, 'the command never ran')
  } finally {
    process.env.PATH = previousPath
    if (previousTerm === undefined) delete process.env.REMOTE_SSH_TERMINAL
    else process.env.REMOTE_SSH_TERMINAL = previousTerm
    await rm(shimDir, { recursive: true, force: true })
    await term.cleanup()
    await sudo.cleanup()
    await ssh.cleanup()
  }
})

test('a changed resolved SSH identity drops the cached credential', async () => {
  const h = await harness({ password: 'fakepw' })
  const previous = process.env.FAKE_SSH_IDENTITY_HOST
  process.env.FAKE_SSH_IDENTITY_HOST = 'host-a'
  try {
    assert.equal((await run()).ok, true)
    assert.equal(sudoCacheSize(), 1)
    assert.equal((await h.term.readLog()).length, 1)
    process.env.FAKE_SSH_IDENTITY_HOST = 'host-b'
    assert.equal((await run()).ok, true)
    assert.equal((await h.term.readLog()).length, 2, 'a changed HostName forces a new prompt')
  } finally {
    if (previous === undefined) delete process.env.FAKE_SSH_IDENTITY_HOST
    else process.env.FAKE_SSH_IDENTITY_HOST = previous
    await h.cleanup()
  }
})

test('a host-key failure after a cached password was offered drops exactly that credential', async () => {
  const fake = await installFakeSsh()
  await writeFile(join(fake.dir, 'ssh'), `#!${process.execPath}
const argv = process.argv.slice(2)
const command = Buffer.from(argv.at(-1).match(/printf %s ([A-Za-z0-9+/=]+)/)?.[1] ?? '', 'base64').toString()
if (argv.includes('-G')) { console.log('hostname h\\nuser testuser\\nport 22\\n'); process.exit(0) }
if (command.includes('__remote_ssh_drain')) { console.error('Host key verification failed.'); process.exit(255) }
const mark = command.match(/__REMOTE_SSH_EXIT_[0-9a-f-]+__/)[0]
const probe = command.match(/__REMOTE_SSH_SUDO_PROBE_[0-9a-f-]+__/)[0]
console.error(probe)
console.log(mark + '96')
`, { mode: 0o755 })
  const identity = await resolveSshIdentity(target)
  setCachedSudoPassword(key, Buffer.from('old'), undefined, Date.now(), undefined, identity)
  try {
    const result = await run()
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.match(result.error, /host key verification failed/)
    assert.equal(sudoCacheSize(), 0, 'the credential offered to a changed host must not remain cached')
  } finally {
    await fake.cleanup()
  }
})

test('a non-255 transport failure mentioning host keys does not clear the cache', async () => {
  const fake = await installFakeSsh()
  setCachedSudoPassword(key, Buffer.from('x'))
  process.env.FAKE_SSH_EXIT = '1'
  process.env.FAKE_SSH_STDERR = 'Host key verification failed.\n'
  try {
    const result = await run()
    assert.equal(result.ok, false)
    assert.match(result.error, /exit 1/)
    assert.equal(sudoCacheSize(), 1, 'text alone does not prove a host-key failure')
  } finally {
    delete process.env.FAKE_SSH_EXIT
    delete process.env.FAKE_SSH_STDERR
    await fake.cleanup()
  }
})

test('a wrapper denial is an error even though sudo echoes the marker command line', async () => {
  const h = await harness({ ticket: true, denyWrapper: true })
  try {
    const result = await run({ command: 'echo USER_COMMAND_RAN' })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.match(result.error, /did not run the command/)
    assert.match(result.error, /not allowed/)
    assert.doesNotMatch(String(result.stdout ?? ''), /USER_COMMAND_RAN/)
  } finally {
    await h.cleanup()
  }
})

test('a command-mode ticket re-check failure never runs the command', async () => {
  const h = await harness({ ticket: true, failAfterProbe: true })
  try {
    const result = await run()
    assert.equal(result.ok, false)
    assert.match(result.error, /timestamp_timeout/)
    assert.equal((await h.sudo.readLog()).filter(line => line.includes(' -- ')).length, 0, 'the command never ran')
  } finally {
    await h.cleanup()
  }
})

test('a command that prints its own cmdline is not misreported as a cd failure', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: "tr '\\0' '\\n' < /proc/$$/cmdline >&2; echo COMMAND_RAN" })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.match(result.stdout, /COMMAND_RAN/)
  } finally {
    await h.cleanup()
  }
})

test('a short-budget waiter does not abort a shared prompt for a longer caller', async () => {
  const h = await harness({ password: 'fakepw', terminalDelayMs: 2500 })
  try {
    const [short, long] = await Promise.all([
      run({ timeoutMs: 1200 }),
      run({ timeoutMs: 10_000 }),
    ])
    assert.equal(short.ok, false)
    assert.match(short.error, /no sudo password/)
    assert.equal(long.ok, true, JSON.stringify(long))
    assert.equal((await h.term.readLog()).length, 1, 'one shared prompt served both callers')
  } finally {
    await h.cleanup()
  }
})

test('a timed-out sudo command keeps output truncation flags', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: "head -c 600000 /dev/zero | tr '\\0' a; sleep 2", timeoutMs: 500, maxStdout: 512 * 1024 })
    assert.equal(result.timedOut, true)
    assert.equal(result.stdoutTruncated, true)
    assert.ok(result.stdout.length <= 512 * 1024)
  } finally {
    await h.cleanup()
  }
})

test('the sudo tool rejects undecodable commands before prompting', async () => {
  const tool = makeSudoTool({ ssh: 'h', name: 'h', root: '/', controlPersist: 0 })
  const signal = new AbortController().signal
  await assert.rejects(tool.execute({ command: 'echo \ud800' }, { signal }), /surrogate|UTF-8/)
  await assert.rejects(tool.execute({ command: 'id', workdir: 'bad\ud800' }, { signal }), /surrogate|UTF-8/)
})

test('the sudo password socket is usable under a restrictive umask', { skip: process.getuid?.() === 0 }, async () => {
  const h = await harness({ password: 'fakepw' })
  // Pre-create logs under the normal umask; the fakes append to them below.
  await writeFile(h.ssh.log, '')
  await writeFile(h.sudo.log, '')
  await writeFile(h.term.log, '')
  await writeFile(h.term.modeLog, '')
  const previous = process.umask(0o777)
  try {
    const result = await run({ timeoutMs: 3000 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.stdout, String(process.getuid()))
    assert.equal((await readFile(h.term.modeLog, 'utf8')).trim(), '700')
  } finally {
    process.umask(previous)
    await h.cleanup()
  }
})

test('sudo default output budgets are 32 KiB and 8 KiB', async () => {
  const h = await harness({ password: 'fakepw' })
  try {
    const out = await run({ command: 'head -c 524288 /dev/zero | tr "\\0" A' })
    assert.equal(out.stdout.length, 32 * 1024)
    assert.equal(out.stdoutTruncated, true)
    const err = await run({ command: 'head -c 65536 /dev/zero | tr "\\0" E >&2' })
    assert.equal(err.stderr.length, 8 * 1024)
    assert.equal(err.stderrTruncated, true)
  } finally {
    await h.cleanup()
  }
})

test('sudo output caps exclude the wrapper START marker', async () => {
  const h = await harness({ password: 'fakepw' })
  try {
    const out = await run({ command: 'head -c 524288 /dev/zero | tr "\\0" A', maxStdout: 512 * 1024 })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.stdout.length, 512 * 1024)
    assert.equal(out.stdoutTruncated, false)

    const err = await run({ command: 'head -c 65536 /dev/zero | tr "\\0" E >&2', maxStderr: 64 * 1024 })
    assert.equal(err.ok, true, JSON.stringify(err))
    assert.equal(err.stderr.length, 64 * 1024)
    assert.equal(err.stderrTruncated, false)

    const over = await run({ command: 'head -c 200000 /dev/zero | tr "\\0" E >&2', maxStderr: 64 * 1024 })
    assert.equal(over.ok, true, JSON.stringify(over))
    assert.equal(over.stderr.length, 64 * 1024)
    assert.equal(over.stderrTruncated, true)

    const merged = await run({ command: 'exec 2>&1; true' })
    assert.equal(merged.ok, true, JSON.stringify(merged))
    assert.equal(merged.stdout, '')
    assert.doesNotMatch(merged.stdout, /__REMOTE_SSH_SUDO_/)

    // A redirection that persists past the user command must not capture a
    // marker in a file (this would catch a POST marker written after eval).
    const capture = join(h.ssh.dir, 'stderr-capture')
    const redirect = await run({ command: `exec 2>${JSON.stringify(capture)}; true` })
    assert.equal(redirect.ok, true, JSON.stringify(redirect))
    assert.equal(await readFile(capture, 'utf8'), '')
  } finally {
    await h.cleanup()
  }
})

test('the START watcher finds a marker split at every byte boundary', () => {
  const mark = '__REMOTE_SSH_SUDO_START_TEST__'
  // Includes a >4096-byte unterminated line, so the carry reset path runs.
  const payload = Buffer.from(`banner\n${'x'.repeat(5000)}\n${mark}\nflood\n`)
  for (let i = 0; i <= payload.length; i++) {
    let seen = false
    const watch = markerLineWatcher(mark, () => { seen = true })
    watch(payload.subarray(0, i))
    watch(payload.subarray(i))
    assert.equal(seen, true, `split at ${i}`)
  }
})

test('a stderr flood after large pre-START noise still proves execution', async () => {
  const h = await harness({ ticket: true, preStderr: 'P'.repeat(9 * 1024) })
  try {
    const result = await run({ command: 'head -c 70000 /dev/zero | tr "\\0" a >&2; echo DONE' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.stdout, 'DONE')
    assert.equal(result.stderrTruncated, true)
    assert.ok(result.stderr.length <= 64 * 1024)
  } finally {
    await h.cleanup()
  }
})

test('markerLineWatcher does not false-match an oversized line ending with the marker', () => {
  const mark = '__REMOTE_SSH_SUDO_START_TEST__'
  const payload = Buffer.from(`${'x'.repeat(5000)}${mark}\n`)
  for (const split of [100, 4096, 4097, 4500, payload.length - mark.length - 1, payload.length - 5, payload.length]) {
    let seen = false
    const watch = markerLineWatcher(mark, () => { seen = true })
    watch(payload.subarray(0, split))
    watch(payload.subarray(split))
    assert.equal(seen, false, `must not match oversized line split at ${split}`)
  }
})

test('interrupting the sudo prompt fails fast instead of waiting out the prompt budget', async () => {
  const h = await harness({ password: 'fakepw' })
  const dir = await mkdtemp(join(tmpdir(), 'remote-sudo-sigint-'))
  const launcher = join(dir, 'sigint-term.sh')
  const previous = process.env.REMOTE_SSH_TERMINAL
  await writeFile(launcher, `#!/usr/bin/env bash
cmd="\${@: -1}"
/bin/bash -c "$cmd" >/dev/null 2>&1 &
pid=$!
sleep 0.08
kill -INT "$pid" 2>/dev/null || true
wait "$pid" || true
`, { mode: 0o700 })
  process.env.REMOTE_SSH_TERMINAL = `bash ${launcher}`
  const started = Date.now()
  try {
    const result = await run({ timeoutMs: 10_000 })
    assert.equal(result.ok, false)
    assert.match(result.error, /no sudo password entered/)
    assert.ok(Date.now() - started < 3000, `failed promptly (${Date.now() - started}ms)`)
  } finally {
    if (previous === undefined) delete process.env.REMOTE_SSH_TERMINAL
    else process.env.REMOTE_SSH_TERMINAL = previous
    await rm(dir, { recursive: true, force: true })
    await h.cleanup()
  }
})

test('sudo-rs auth errors drop the cached credential and nosuid/locked errors never prompt', async () => {
  const fake = await installFakeSsh()
  const terminal = await installFakeTerminal({ password: 'fakepw' })
  await writeFile(join(fake.dir, 'ssh'), `#!${process.execPath}
const argv = process.argv.slice(2)
const command = Buffer.from(argv.at(-1).match(/printf %s ([A-Za-z0-9+/=]+)/)?.[1] ?? '', 'base64').toString()
if (argv.includes('-G')) { console.log('hostname h\\nuser testuser\\nport 22\\n'); process.exit(0) }
const mark = command.match(/__REMOTE_SSH_EXIT_[0-9a-f-]+__/)?.[0]
const probe = command.match(/__REMOTE_SSH_SUDO_PROBE_[0-9a-f-]+__/)?.[0]
const auth = command.match(/(__REMOTE_SSH_SUDO_[0-9a-f-]+__)' >&2; exit 97/)?.[1]
if (process.env.SUDO_ERR_KIND === 'sudo-rs-auth' && command.includes('-S')) {
  console.error('sudo: Authentication failed, try again.')
  if (auth) console.error(auth)
  if (mark) console.log(mark + '97')
  process.exit(0)
}
if (process.env.SUDO_ERR_KIND === 'nosuid' || process.env.SUDO_ERR_KIND === 'locked') {
  console.error(process.env.SUDO_ERR_KIND === 'nosuid'
    ? 'sudo: Effective uid is not 0, is sudo installed setuid root?'
    : 'sudo: Account validation failure, is your account locked?')
  if (probe) console.error(probe)
  if (mark) console.log(mark + '96')
  process.exit(0)
}
if (probe) console.error(probe)
if (mark) console.log(mark + '96')
`, { mode: 0o755 })
  try {
    const identity = await resolveSshIdentity(target)
    setCachedSudoPassword(key, Buffer.from('bad'), undefined, Date.now(), undefined, identity)
    process.env.SUDO_ERR_KIND = 'sudo-rs-auth'
    const authErr = await run()
    assert.equal(authErr.ok, false)
    assert.match(authErr.error, /sudo authentication failed/)
    assert.equal(sudoCacheSize(), 0)

    process.env.SUDO_ERR_KIND = 'nosuid'
    const nosuidErr = await run()
    assert.equal(nosuidErr.ok, false)
    assert.match(nosuidErr.error, /sudo configuration error/)
    assert.equal((await terminal.readLog()).length, 0)

    process.env.SUDO_ERR_KIND = 'locked'
    const lockedErr = await run()
    assert.equal(lockedErr.ok, false)
    assert.match(lockedErr.error, /sudo is not permitted/)
    assert.equal((await terminal.readLog()).length, 0)
  } finally {
    delete process.env.SUDO_ERR_KIND
    await terminal.cleanup()
    await fake.cleanup()
  }
})

test('sudo commands starting with - execute through eval -- without option errors', async () => {
  const h = await harness({ ticket: true })
  try {
    const result = await run({ command: '-nonexistent-sudo-cmd' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.code, 127)
    assert.doesNotMatch(result.stderr, /eval:.*(?:illegal|invalid) option/i)
  } finally {
    await h.cleanup()
  }
})
