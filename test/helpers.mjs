/**
 * helpers.mjs — a configurable fake `ssh` for offline tests. It records its
 * argv (when FAKE_SSH_LOG is set) and can emit controlled stdout/stderr so the
 * ssh layer can be exercised without a remote host.
 */
import { mkdtemp, mkdir, writeFile, chmod, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { publicTarget } from '../src/targets.js'

export async function writeTargetStore(file, targets) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(targets.map(publicTarget)), { mode: 0o600 })
}

export function remoteCommand(argv) {
  const outer = argv.at(-1) || ''
  const encoded = outer.match(/printf %s ([A-Za-z0-9+/=]+) \| base64 -d/)
  return encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') : outer
}

/**
 * Test fixtures share process-global PATH and FAKE_* variables. Each install
 * must start from a clean slate and restore exactly what it replaced, so a
 * leaked flag (or a concurrently installed fixture) cannot change another
 * test's fake binaries. PATH is edited by removing this fixture's own entry
 * instead of restoring a whole snapshot, which keeps nested installs safe.
 */
function takeFakeEnv(prefix) {
  const previous = {}
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith(prefix)) continue
    previous[key] = process.env[key]
    delete process.env[key]
  }
  return previous
}

function restoreFakeEnv(prefix, previous) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith(prefix)) delete process.env[key]
  }
  Object.assign(process.env, previous)
}

function removePathEntry(dir) {
  const current = process.env.PATH ?? ''
  const entries = current.split(delimiter)
  const index = entries.indexOf(dir)
  if (index !== -1) entries.splice(index, 1)
  process.env.PATH = entries.join(delimiter)
}

const FAKE_SSH = `#!/usr/bin/env node
// Synchronous fd writes: process.stdout.write + process.exit can drop the tail
// of a large stream before the pipe drains, which would corrupt the test.
const fs = require('node:fs')
const argv = process.argv.slice(2)
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(argv) + '\\n')
// resolveSshIdentity timeout tests: emit a complete (hold) or partial
// (partial) -G answer, then keep the pipe open past the caller's deadline.
if (argv.includes('-G') && process.env.FAKE_SSH_G_MODE === 'split-utf8') {
  // Split the UTF-8 bytes of "héllo"/"usér" across pipe writes.
  fs.writeSync(1, Buffer.from('hostname h', 'utf8'))
  fs.writeSync(1, Buffer.from([0xc3]))
  // Block (without timers) so the bytes reach the pipe as separate chunks.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60)
  fs.writeSync(1, Buffer.concat([
    Buffer.from([0xa9]),
    Buffer.from('llo\\nuser us', 'utf8'),
    Buffer.from([0xc3, 0xa9]),
    Buffer.from('r\\nport 22\\n', 'utf8'),
  ]))
} else if (argv.includes('-G') && process.env.FAKE_SSH_G_MODE === 'controlpath-stdin') {
  // Blocks until stdin is closed/ignored; verifies the -G probe ignores stdin.
  try { fs.readFileSync(0) } catch {}
  fs.writeSync(1, 'controlpath ' + (process.env.FAKE_SSH_CONTROL_PATH || '/tmp/remote-ssh-cp') + '\\n')
  process.exit(0)
} else if (argv.includes('-G') && process.env.FAKE_SSH_G_MODE === 'controlpath-ok') {
  fs.writeSync(1, 'controlpath ' + (process.env.FAKE_SSH_CONTROL_PATH || '/tmp/remote-ssh-cp') + '\\n')
  process.exit(0)
} else if (argv.includes('-G') && process.env.FAKE_SSH_G_MODE === 'controlpath-truncated') {
  // A clean close with a controlpath line lacking its terminating newline.
  fs.writeSync(1, 'controlpath /tmp/remote-ssh-truncated')
} else if (argv.includes('-G') && process.env.FAKE_SSH_G_MODE) {
  const mode = process.env.FAKE_SSH_G_MODE
  fs.writeSync(1, mode === 'partial'
    ? 'user testuser\\nhostname foo\\n'
    : mode === 'truncated'
      ? 'hostname h\\nuser testuser\\nport 22'
      : mode === 'nouser' || mode === 'nouser-close'
        ? 'hostname h\\nport 22\\n'
        : mode === 'crlf'
          ? 'hostname h\\r\\nuser testuser\\r\\nport 22\\r\\n'
          : 'hostname h\\nuser testuser\\nport 22\\n')
  if (mode === 'partial') {
    // Block without timers or CPU until the resolver's SIGKILL.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  } else if (mode === 'nouser-close') {
    // Clean close with an incomplete answer: exercises the post-close check.
    process.exit(0)
  } else {
    const holder = require('node:child_process').spawn('sleep', ['2'], { stdio: ['ignore', 'inherit', 'ignore'] })
    holder.unref()
    setTimeout(() => process.exit(0), 0)
  }
}
const outer = argv.at(-1) || ''
const encoded = outer.match(/printf %s ([A-Za-z0-9+/=]+) \\| base64 -d/)
const wrapped = encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') : outer
// Selective failure: an exact option (for example -O) or a substring of the
// wrapped remote command exits with FAKE_SSH_FAIL_EXIT. Do not search the
// joined argv: a random temp path or hostname containing the same characters
// must not turn an unrelated invocation into a failure.
const failMatch = process.env.FAKE_SSH_FAIL_MATCH
if (failMatch && (argv.includes(failMatch) || wrapped.includes(failMatch))) {
  if (process.env.FAKE_SSH_FAIL_STDERR) fs.writeSync(2, process.env.FAKE_SSH_FAIL_STDERR)
  process.exit(Number(process.env.FAKE_SSH_FAIL_EXIT || '1'))
}
// A local descendant that inherits stderr and outlives ssh keeps the pipe
// open; used to prove timeouts still settle.
if (process.env.FAKE_SSH_HOLD_STDERR) {
  const { spawn } = require('node:child_process')
  const holder = spawn('sleep', ['2'], { stdio: ['ignore', 'ignore', 'inherit'] })
  holder.unref()
}
const big = Number(process.env.FAKE_SSH_BIG || '0')
if (big > 0) {
  const chunk = Buffer.alloc(65536, 0x41)
  let w = 0
  while (w < big) { const n = Math.min(65536, big - w); fs.writeSync(1, n === 65536 ? chunk : chunk.subarray(0, n)); w += n }
  if (process.env.FAKE_SSH_TAIL) fs.writeSync(1, process.env.FAKE_SSH_TAIL)
}
if (process.env.FAKE_SSH_STDOUT) {
  // __SEP__ is replaced by the read tool's per-call separator, extracted from
  // the wrapped remote command (mirrors the FAKE_SSH_MARK mechanism).
  let out = process.env.FAKE_SSH_STDOUT
  const sep = wrapped.match(/__REMOTE_SSH_SEP_[0-9a-f]+__/)?.[0]
  if (sep) out = out.split('__SEP__').join(sep)
  out = out.split('__NUL__').join('\0')
  fs.writeSync(1, out)
}
if (process.env.FAKE_SSH_SPLIT_OUTPUT) {
  // Two writes with a pause: exercises streaming boundaries/carry logic.
  const buf = Buffer.from(process.env.FAKE_SSH_SPLIT_OUTPUT, 'utf8')
  fs.writeSync(1, buf.subarray(0, 15))
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  fs.writeSync(1, buf.subarray(15))
}
if (process.env.FAKE_SSH_MARK) {
  // A job/command wrapper's exit marker is random per call and embedded in the command;
  // echo that exact marker back so the exit code rides the expected line.
  const marker = wrapped.match(/__REMOTE_SSH_EXIT_[0-9a-f-]+__/)?.[0] || '__REMOTE_SSH_EXIT__'
  fs.writeSync(1, marker + process.env.FAKE_SSH_MARK + '\\n')
}
if (process.env.FAKE_SSH_MID_STDERR) {
  // 8 KiB filler swallows the phrase from the retained head; invalid bytes
  // after it make the decoded text expand past the stderr cap.
  fs.writeSync(2, Buffer.from('A'.repeat(8192) + ' Host key verification failed. '))
  fs.writeSync(2, Buffer.alloc(42000, 0x80))
}
if (process.env.FAKE_SSH_HEAD_STDERR) fs.writeSync(2, process.env.FAKE_SSH_HEAD_STDERR)
const bigErr = Number(process.env.FAKE_SSH_BIG_ERR || '0')
if (bigErr > 0) {
  const chunk = Buffer.alloc(65536, 0x45)
  let w = 0
  while (w < bigErr) { const n = Math.min(65536, bigErr - w); fs.writeSync(2, n === 65536 ? chunk : chunk.subarray(0, n)); w += n }
}
if (process.env.FAKE_SSH_STDERR) fs.writeSync(2, process.env.FAKE_SSH_STDERR)
process.exit(Number(process.env.FAKE_SSH_EXIT || '0'))
`

export async function installFakeSsh() {
  const previousPath = process.env.PATH
  const previousFake = takeFakeEnv('FAKE_SSH_')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-test-ssh-'))
  const bin = join(dir, 'ssh')
  await writeFile(bin, FAKE_SSH)
  await chmod(bin, 0o755)
  const log = join(dir, 'argv.log')
  process.env.FAKE_SSH_LOG = log
  // Never fall back to a shared global path: parallel test files must not
  // contend on the same lock/socket name.
  process.env.FAKE_SSH_CONTROL_PATH = join(dir, 'cp')
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ''}`
  return {
    dir,
    log,
    async readLog() {
      try {
        const raw = await readFile(log, 'utf8')
        return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      } catch {
        return []
      }
    },
    async cleanup() {
      restoreFakeEnv('FAKE_SSH_', previousFake)
      removePathEntry(dir)
      if (!process.env.PATH) process.env.PATH = previousPath ?? ''
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** Execute the generated remote command locally, only for temp-directory tests. */
export async function installLocalSsh() {
  const fake = await installFakeSsh()
  // A faithful stand-in for sshd's session stdin: Node's own stdio "pipe" is a
  // socketpair (reopening it via /proc fails with ENXIO), while a real remote
  // shell gets an OS pipe. The bridge copies the socketpair through os.pipe().
  const bridge = join(fake.dir, 'bridge.py')
  await writeFile(bridge, `import os, subprocess, sys
cmd = sys.argv[1]
r, w = os.pipe()
child = subprocess.Popen(['sh', '-c', cmd], stdin=r)
os.close(r)
try:
    while True:
        data = os.read(0, 65536)
        if not data:
            break
        os.write(w, data)
finally:
    os.close(w)
sys.exit(child.wait())
`)
  await writeFile(join(fake.dir, 'ssh'), `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const argv = process.argv.slice(2)
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(argv) + '\\n')
if (argv.includes('-G')) {
  const host = process.env.FAKE_SSH_IDENTITY_HOST || 'h'
  const user = process.env.FAKE_SSH_IDENTITY_USER || 'testuser'
  const port = process.env.FAKE_SSH_IDENTITY_PORT || '22'
  process.stdout.write('controlpath ' + (process.env.FAKE_SSH_CONTROL_PATH || '/tmp/remote-ssh-cp') + '\\n')
  process.stdout.write('hostname ' + host + '\\nuser ' + user + '\\nport ' + port + '\\n')
  process.exit(0)
}
if (argv.includes('-O')) {
  const delay = Number(process.env.FAKE_SSH_O_DELAY_MS || '0')
  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
  // No reused master exists in the local fixture. Closing is idempotently
  // successful; checking reports the socket as absent.
  process.exit(argv.includes('exit') ? 0 : 255)
}
const outer = argv.at(-1) || ''
const encoded = outer.match(/printf %s ([A-Za-z0-9+/=]+) \\| base64 -d/)
const wrapped = encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') : outer
const failMatch = process.env.FAKE_SSH_FAIL_MATCH
if (failMatch && (argv.includes(failMatch) || wrapped.includes(failMatch))) {
  if (process.env.FAKE_SSH_FAIL_STDERR) fs.writeSync(2, process.env.FAKE_SSH_FAIL_STDERR)
  if (process.env.FAKE_SSH_HOLD_STDERR) {
    const holder = spawn('sleep', ['2'], { stdio: ['ignore', 'ignore', 'inherit'] })
    holder.unref()
  }
  process.exit(Number(process.env.FAKE_SSH_FAIL_EXIT || '1'))
}
const stdout = process.env.FAKE_SSH_STDOUT_FULL ? fs.openSync('/dev/full', 'w') : 'inherit'
const child = spawn('python3', [${JSON.stringify(bridge)}, argv.at(-1)], { stdio: ['inherit', stdout, 'inherit'] })
child.on('error', () => process.exit(1))
child.on('close', (code) => process.exit(code ?? 1))
`, { mode: 0o755 })
  return fake
}

/**
 * installFakeTerminal — replaces REMOTE_SSH_TERMINAL with a launcher that runs
 * the generated terminal command and feeds `password` on its stdin, so the
 * sudo flow can run without a desktop session. The password is passed through
 * the environment (never written into the script or interpolated into shell
 * code); every invocation is logged so tests can assert that a cached
 * credential avoided another prompt.
 */
export async function installFakeTerminal({ password = 'fakepw', delayMs = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fake-terminal-'))
  const bin = join(dir, 'terminal.sh')
  const log = join(dir, 'invocations.log')
  const modeLog = join(dir, 'socket-mode.log')
  const delay = (Math.max(0, Number(delayMs) || 0) / 1000).toFixed(3)
  await writeFile(bin, `#!/usr/bin/env bash\ncmd="\${@: -1}"\nsleep ${delay}\nsock=$(printf '%s' "$cmd" | grep -o "[^ '\\"]*askpass[.]sock" | head -n 1)\nif [ -n "$sock" ]; then { stat -c '%a' "$sock" 2>/dev/null || stat -f '%Lp' "$sock" 2>/dev/null; } >> ${JSON.stringify(modeLog)}; fi\nprintf 'prompt\\n' >> ${JSON.stringify(log)}\nprintf '%s\\n' "$FAKE_TERMINAL_PASSWORD" | /bin/bash -c "$cmd"\n`)
  await chmod(bin, 0o700)
  const previousTerminal = process.env.REMOTE_SSH_TERMINAL
  const previousPassword = process.env.FAKE_TERMINAL_PASSWORD
  process.env.REMOTE_SSH_TERMINAL = `bash ${bin}`
  process.env.FAKE_TERMINAL_PASSWORD = password
  return {
    dir,
    log,
    modeLog,
    async readLog() {
      try {
        const raw = await readFile(log, 'utf8')
        return raw.trim().split('\n').filter(Boolean)
      } catch {
        return []
      }
    },
    async cleanup() {
      if (previousTerminal === undefined) delete process.env.REMOTE_SSH_TERMINAL
      else process.env.REMOTE_SSH_TERMINAL = previousTerminal
      if (previousPassword === undefined) delete process.env.FAKE_TERMINAL_PASSWORD
      else process.env.FAKE_TERMINAL_PASSWORD = previousPassword
      await rm(dir, { recursive: true, force: true })
    },
  }
}
