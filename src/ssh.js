/**
 * ssh.js — process-per-call SSH execution layer (pi-style).
 *
 * Every operation spawns one `ssh` process — no ssh2 dependency, no sftp.
 * Connection reuse is delegated to OpenSSH ControlMaster/ControlPersist:
 * ordinary calls use `auto` (reuse a master when one exists). Tailscale and
 * OpenSSH authentication both happen without interactive tool prompts.
 */

import { spawn } from 'node:child_process'
import { chmod, lstat, mkdir, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { effectiveControlPersist, hasUnpairedSurrogate } from './targets.js'
import { withStoreLock } from './lock.js'
import { tailscaleAuthorizationUrl } from './tailscale.js'


/** ControlMaster socket directory (0700 — OpenSSH rejects a shared dir). */
const controlDir = () => {
  const dir = resolve(process.env.REMOTE_SSH_CONTROL_DIR || join(homedir(), '.cache', 'remote-ssh', 'control-v3'))
  // OpenSSH reparses -o values: whitespace and control chars are invalid or
  // split tokens, quotes change parsing, $/{}/% trigger expansion, and a
  // backslash pair is unescaped. A single backslash and a mid-value # are
  // accepted by OpenSSH and allowed here.
  if (process.platform !== 'win32' && (/[\x00-\x1f\x7f\s"'$%{}]/.test(dir) || dir.includes('\\\\'))) {
    throw new Error('REMOTE_SSH_CONTROL_DIR must not contain whitespace, control characters, quotes, $, %, {}, or a double backslash (OpenSSH -o parsing/expansion)')
  }
  return dir
}

/** In-flight ControlMaster warm-ups, one per ssh destination. */
const masterWarmers = new Map()
const shutdown = new AbortController()
const sshChildren = new Set()

function sshSignal(signal) {
  return signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal
}

function spawnSsh(command, args, options) {
  const child = spawn(command, args, options)
  const closed = new Promise(resolve => child.once('close', resolve))
  sshChildren.add(closed)
  closed.then(() => sshChildren.delete(closed))
  return child
}

/** CLI lifetime only: a cancelled request must leave shared warm-ups intact. */
export async function shutdownSsh() {
  shutdown.abort()
  await Promise.allSettled([...masterWarmers.values(), ...sshChildren])
}

// A responsive mux control socket does not prove a remote session can open.
// Only a successful remote probe can clear a timeout for this destination.
const suspectMasters = new Map()
const MASTER_COOLDOWN_MS = 30_000
const BYPASS = { ok: true, mode: 'bypass' }

function quarantineMaster(key) {
  masterHealth.delete(key)
  suspectMasters.set(key, { retryAt: Date.now() + MASTER_COOLDOWN_MS, bypassed: false })
}

/** A short-lived performance hint only; a real transport result always wins. */
const masterHealth = new Map()
const DEFAULT_HEALTH_CACHE_MS = 30_000
const MAX_HEALTH_CACHE_MS = 60_000

function healthCacheMs() {
  const raw = process.env.REMOTE_SSH_HEALTH_CACHE_MS
  const value = raw === undefined ? DEFAULT_HEALTH_CACHE_MS : Number(raw)
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_HEALTH_CACHE_MS || (raw !== undefined && raw.trim() === '')) {
    throw new Error(`REMOTE_SSH_HEALTH_CACHE_MS must be an integer between 0 and ${MAX_HEALTH_CACHE_MS}`)
  }
  return value
}

function invalidateMasterHealth() {
  // Aliases can share one resolved ControlPath. Dropping every short-lived hint
  // is cheaper than retaining a stale alias after a disconnect/transport error.
  masterHealth.clear()
}

function recordMasterHealth(key) {
  const now = Date.now()
  if (masterHealth.size >= 64) {
    for (const [candidate, at] of masterHealth) {
      if (now - at >= MAX_HEALTH_CACHE_MS) masterHealth.delete(candidate)
    }
    while (masterHealth.size >= 64) {
      const oldest = masterHealth.keys().next().value
      if (oldest === undefined) break
      masterHealth.delete(oldest)
    }
  }
  masterHealth.set(key, now)
}

// Keep host/key/proxy settings, but do not inherit interactive login commands,
// forwarding or local commands from the user's config: the service's command
// channel is not an interactive session. Older clients lack the newer session
// options (and cannot have those options in their config either).
const SESSION_ARGS = [
  '-o', 'IgnoreUnknown=RemoteCommand,SessionType,StdinNull,ForkAfterAuthentication,ProxyJump',
  '-o', 'RemoteCommand=none', '-o', 'ClearAllForwardings=yes',
  '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ForwardX11Trusted=no',
  '-o', 'PermitLocalCommand=no',
]
const TAILSCALE_SESSION_ARGS = [...SESSION_ARGS, '-o', 'ProxyJump=none', '-o', 'ProxyCommand=none']
const sessionArgs = opts => opts.backend === 'openssh' ? SESSION_ARGS : TAILSCALE_SESSION_ARGS

/** Linux caps one argv element at 128 KiB; leave room for ssh's own options. */
const MAX_REMOTE_ARG_BYTES = 96 * 1024
/** Keep the first bytes of stderr so a wrapper's start marker survives a flood. */
const MAX_STDERR_HEAD = 8 * 1024
const HOST_KEY_RE = /host key verification failed|remote host identification has changed/i

/** Apply the same keepalive policy to every SSH connection. */
function keepaliveArgs() {
  const option = (name, fallback, min) => {
    const raw = process.env[name]
    const value = Number(raw === undefined || raw.trim() === '' ? fallback : raw)
    if (!Number.isSafeInteger(value) || value < min || value > 2147483647) {
      throw new Error(`${name} must be an integer between ${min} and 2147483647`)
    }
    return value
  }
  return [
    '-o', `ServerAliveInterval=${option('REMOTE_SSH_SERVER_ALIVE_INTERVAL', 30, 0)}`,
    '-o', `ServerAliveCountMax=${option('REMOTE_SSH_SERVER_ALIVE_COUNT_MAX', 3, 1)}`,
  ]
}

/** Create the ControlPath directory once per process (and keep it private). */
async function ensurePrivateDir(dir) {
  const missing = []
  let existing = dir
  for (;;) {
    try {
      const info = await stat(existing)
      if (!info.isDirectory()) throw new Error(`${existing} is not a directory`)
      break
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e
      const parent = dirname(existing)
      if (parent === existing) throw e
      missing.unshift(basename(existing))
      existing = parent
    }
  }
  for (const part of missing) {
    existing = join(existing, part)
    try {
      await mkdir(existing, { mode: 0o700 })
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e
      const info = await stat(existing)
      if (!info.isDirectory()) throw new Error(`${existing} is not a directory`)
      continue
    }
    await chmod(existing, 0o700)
  }
  await chmod(dir, 0o700)
}

async function ensureControlDir() {
  // Component-wise creation: recursive mkdir's mode is umask-masked, and a
  // 0000 parent would block its own child under a restrictive umask.
  await ensurePrivateDir(controlDir())
}

/** Optional isolated OpenSSH client configuration; normal OpenSSH lookup is unchanged. */
function clientConfigArgs() {
  const file = process.env.REMOTE_SSH_SSH_CONFIG_FILE
  if (file === undefined) return []
  assertNoNulOrUnpaired(file, 'REMOTE_SSH_SSH_CONFIG_FILE')
  return ['-F', file]
}

/** [-p port] for targets that override the port. */
function portArgs(target) {
  return target.port !== undefined ? ['-p', String(target.port)] : []
}

/** Pin Tailscale's canonical endpoint ahead of any HostName from ssh_config. */
function hostNameArgs(target) {
  if (target.hostName === undefined) return []
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(target.hostName)) throw new Error('SSH HostName must be a canonical Tailscale DNS name or IP')
  return ['-o', `HostName=${target.hostName}`]
}

/**
 * ControlMaster/ControlPersist args for ordinary tool calls. `auto` reuses an
 * existing master when present and otherwise falls back to a plain connection
 * (which still fails fast under BatchMode when the key needs a passphrase).
 * opts.controlPersist is the per-target seconds value (undefined = default).
 */
// sockaddr_un.sun_path is 108 bytes on Linux and 104 on macOS; OpenSSH treats
// a path that does not fit as fatal ("ControlPath too long"), so every ssh
// call would fail. Reject it here with an actionable message.
const MAX_CONTROL_PATH = process.platform === 'darwin' ? 104 : 108
function assertControlPathLength(path) {
  const bytes = Buffer.byteLength(path)
  if (bytes >= MAX_CONTROL_PATH) {
    throw new Error(`SSH ControlPath is too long for a Unix socket (${bytes} >= ${MAX_CONTROL_PATH} bytes): ${path}. Set REMOTE_SSH_CONTROL_DIR to a shorter directory.`)
  }
}

function controlArgs(opts) {
  if (process.platform === 'win32') return [] // ControlMaster sockets are not wired up on Windows here
  const seconds = effectiveControlPersist(opts)
  if (seconds <= 0) return ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']
  // A warm-up resolves %C once with ssh -G; every command for that master must
  // use the identical path, because options such as ProxyJump=none change the
  // %C hash. resolvedSocket removes that mismatch entirely.
  const socket = opts.resolvedSocket ?? `${controlDir()}/%C`
  // %C is 40 hex characters; check the expanded length before ssh runs.
  assertControlPathLength(opts.resolvedSocket ?? `${controlDir()}/${'x'.repeat(40)}`)
  return [
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${socket}`,
    '-o', `ControlPersist=${seconds}`,
  ]
}

/** The shell transport is text: NUL and unpaired surrogates would be mutated. */
function assertNoNulOrUnpaired(text, label) {
  if (typeof text !== 'string') throw new Error(`${label} must be a string`)
  if (text.includes('\0')) throw new Error(`${label} contains a NUL byte, which the shell transport would drop`)
  if (hasUnpairedSurrogate(text)) throw new Error(`${label} contains an unpaired UTF-16 surrogate`)
}

/** Tool processes never prompt; Tailscale SSH handles authentication. */
export async function sshSpawn(opts, command) {
  const { target, port, controlPersist } = opts
  if (typeof target !== 'string' || !target || target.startsWith('-') || /[\s\0]/.test(target)) {
    throw new Error(`sshSpawn: target must be a non-empty ssh destination string (received ${typeof target})`)
  }
  assertNoNulOrUnpaired(target, 'ssh destination')
  assertNoNulOrUnpaired(command, 'remote command')
  const ctl = controlArgs({ controlPersist, resolvedSocket: opts.resolvedSocket })
  if (effectiveControlPersist({ controlPersist }) > 0) await ensureControlDir()
  const portOptionArgs = portArgs({ port })
  const canonicalHostArgs = hostNameArgs(opts)
  // A single ASCII argument also survives csh/tcsh newline/history quoting.
  // Decode inside POSIX sh without consuming the command's stdin payload.
  const encoded = Buffer.from(command, 'utf8').toString('base64')
  // A leading space protects dash-prefixed commands. POSIX eval takes no
  // options, and shells such as ash would execute `--` as a command.
  const script = `remote_ssh_script=$(printf %s ${encoded} | base64 -d) && eval " $remote_ssh_script"`
  const remoteArg = `sh -c ${shq(script)}`
  const remoteArgBytes = Buffer.byteLength(remoteArg)
  if (remoteArgBytes > MAX_REMOTE_ARG_BYTES) {
    throw new Error(`remote command is too large for one ssh argument (${remoteArgBytes} bytes encoded, limit ${MAX_REMOTE_ARG_BYTES}); start a persistent job, or write the script to a remote file and run it`)
  }
  // Isolated integration environments can supply a client config without
  // changing HOME or a developer's real ~/.ssh/config. Normal calls leave
  // this unset and OpenSSH retains its standard configuration resolution.
  const configArgs = clientConfigArgs()
  return {
    command: 'ssh',
    // `--` ends option parsing so a destination can never be read as an option.
    args: ['-T', ...configArgs, ...sessionArgs(opts), ...keepaliveArgs(),
      '-o', 'SessionType=default', '-o', 'StdinNull=no', '-o', 'ForkAfterAuthentication=no',
      '-o', 'ConnectTimeout=20', '-o', 'LogLevel=ERROR', '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes',
      ...ctl, ...canonicalHostArgs, ...portOptionArgs, '--', target, remoteArg],
  }
}

/** Quote one string for POSIX shell single-quote context. */
export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

/**
 * A usable `ssh -G` answer needs complete, newline-terminated hostname, user
 * and port lines. A partial write (for example a truncated port) must not be
 * accepted as a complete identity: partial configuration is never cached.
 */
function completeSshIdentity(out) {
  // Accept LF and CRLF: `.` matches the CR, and `pick()` trims it later.
  return /^hostname .+\r?\n/m.test(out) && /^user .+\r?\n/m.test(out) && /^port .+\r?\n/m.test(out)
}

/**
 * Resolve an SSH destination through `ssh -G` to a stable credential identity
 * (hostname, user, port). `undefined` means ssh -G is unavailable or the
 * output is unusable; callers then fall back to the configured alias key.
 * @param {{ ssh: string, port?: number }} target
 * @returns {Promise<string|undefined>}
 */
export async function resolveSshIdentity(target, { timeoutMs = 5000, signal } = {}) {
  if (signal?.aborted) return undefined
  try {
    const spec = await sshSpawn({ target: target.ssh, port: target.port, backend: target.backend, controlPersist: 0 }, 'true')
    const stdout = await runSshG(spec, {
      timeoutMs: Math.min(timeoutMs, 5000),
      accept: completeSshIdentity,
      signal,
    })
    if (!completeSshIdentity(stdout)) return undefined
    const pick = (name) => (stdout.match(new RegExp(`^${name} (.+)$`, 'm'))?.[1] ?? '').trim()
    const hostname = pick('hostname')
    if (!hostname) return undefined
    return `${hostname}\u0000${pick('user')}\u0000${pick('port')}`
  } catch {
    return undefined
  }
}

/**
 * Decode a tail-capped stderr buffer, dropping leading UTF-8 continuation
 * bytes when truncation started inside a multi-byte character.
 */
function decodeTail(chunks, total, cap) {
  let buf = Buffer.concat(chunks)
  let truncated = total > cap
  if (truncated) {
    while (buf.length > 0 && (buf[0] & 0xc0) === 0x80) buf = buf.subarray(1)
  }
  const rawText = buf.toString('utf8')
  let text = rawText
  // Invalid bytes decode to 3-byte U+FFFD; re-cap the decoded text so the
  // returned string still respects the byte budget. rawText is retained for
  // phrase detection (the re-cap can push a phrase out of the message).
  let bytes = Buffer.from(text, 'utf8')
  if (bytes.length > cap) {
    truncated = true
    let start = bytes.length - cap
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1
    text = bytes.subarray(start).toString('utf8')
  }
  return { text, rawText, truncated }
}

/**
 * Run `ssh -G` with stdin ignored, a detached process group, and a bounded
 * buffer. `accept(out)` decides whether a complete answer already arrived when
 * the deadline fires, so a descendant holding the pipes cannot force a false
 * timeout. Resolves with the collected output; rejects on a bad exit or a
 * timeout without an acceptable answer.
 */
async function runSshG(spec, { timeoutMs, accept, signal }) {
  signal = sshSignal(signal)
  if (signal.aborted) throw new Error('aborted')
  return new Promise((resolve, reject) => {
    const child = spawnSsh(spec.command, ['-G', ...spec.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    let out = ''
    let outBytes = 0
    let err = ''
    // Preserve multi-byte characters split across pipe chunks.
    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    let settled = false
    let timer
    const killTree = () => {
      if (child.pid === undefined) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* gone */ }
      }
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      // Drop listeners/streams so a Match exec child that outlives the
      // timeout cannot keep appending to an abandoned buffer.
      child.stdout?.removeAllListeners()
      child.stderr?.removeAllListeners()
      child.stdout?.destroy()
      child.stderr?.destroy()
      fn(value)
    }
    const onAbort = () => {
      killTree()
      finish(reject, new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      killTree()
      if (accept(out)) {
        finish(resolve, out)
        return
      }
      finish(reject, new Error('ssh -G timed out'))
    }, Math.max(1, timeoutMs))
    child.stdout.on('data', (chunk) => {
      if (settled) return
      outBytes += chunk.length
      out += outDecoder.write(chunk)
      if (outBytes > 512 * 1024) {
        killTree()
        finish(reject, new Error('ssh -G output too large'))
      }
    })
    child.stderr.on('data', (chunk) => {
      if (settled) return
      err = (err + errDecoder.write(chunk)).slice(-4096)
    })
    child.on('error', (error) => finish(reject, error))
    child.on('close', (code) => {
      if (!settled) {
        out += outDecoder.end()
        err += errDecoder.end()
      }
      finish(code === 0 ? resolve : reject, code === 0 ? out : new Error(err.trim() || `ssh -G exited ${code}`))
    })
  })
}

/**
 * Append `chunk` to `chunks`, dropping bytes from the head so the buffered
 * total stays <= `cap`. Returns the new total. Used to bound memory while
 * keeping the tail of a stream.
 * @param {Buffer[]} chunks
 * @param {number} byteCount current total
 * @param {Buffer} chunk
 * @param {number} cap
 * @returns {number}
 */
export function keepTail(chunks, byteCount, chunk, cap) {
  chunks.push(chunk)
  let total = byteCount + chunk.length
  while (total > cap && chunks.length > 0) {
    const head = chunks[0]
    const excess = total - cap
    if (head.length <= excess) {
      chunks.shift()
      total -= head.length
    } else {
      chunks[0] = head.subarray(excess)
      total = cap
    }
  }
  return total
}

/**
 * Spawn one ssh child and collect its streams with tail-keeping; the transport
 * mechanics used by sshExec. A race between abort, timeout, spawn
 * error and close settles exactly once.
 *
 * - `onTimeout` returns the Error to reject with, using only safe counters.
 * - `onClose` receives the collected streams and a `settle` handle
 *   (`resolve`/`reject`) so each caller maps the transport result its own way.
 */
function runSshChild(spec, { stdin, signal, timeoutMs, maxStdout, maxStderr, wipeStdin, onTimeout, onClose, onStdout, onStderr }) {
  signal = sshSignal(signal)
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      if (wipeStdin && Buffer.isBuffer(stdin)) stdin.fill(0)
      return reject(new Error('aborted'))
    }
    const child = spawnSsh(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const outChunks = []
    const errChunks = []
    const errHeadChunks = []
    let errHeadBytes = 0
    let outBytes = 0
    let errBytes = 0
    let outTotal = 0
    let errTotal = 0
    let settled = false
    const killTree = () => {
      if (child.pid === undefined) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* gone */ }
      }
    }
    // A local descendant (ProxyCommand/ProxyJump) may inherit and hold the
    // stdio pipes after the direct ssh process dies; 'close' would then wait
    // for EOF forever. Destroying the read ends lets close settle once the
    // process is reaped, honoring the timeout/abort budget.
    const releasePipes = () => {
      try { child.stdout?.destroy() } catch { /* already closed */ }
      try { child.stderr?.destroy() } catch { /* already closed */ }
    }
    const wipeStdinNow = () => {
      if (wipeStdin && Buffer.isBuffer(stdin)) stdin.fill(0)
    }
    const finish = (fn, val) => {
      if (settled) return
      settled = true
      cleanup()
      // Also covers an early child exit/EPIPE where stdin never emitted
      // 'finish'; at this point no further bytes will be written.
      wipeStdinNow()
      fn(val)
    }
    const onAbort = () => { invalidateMasterHealth(); killTree(); releasePipes(); finish(reject, new Error('aborted')) }
    let drainTimer
    const timeout = (drainExpired = false) => {
      if (settled) return
      const exited = child.exitCode !== null || child.signalCode !== null
      invalidateMasterHealth()
      killTree()
      releasePipes()
      finish(reject, onTimeout({ outTotal, errTotal, exited, drainExpired }))
    }
    const timer = timeoutMs > 0 ? setTimeout(timeout, timeoutMs) : undefined
    child.once('exit', () => {
      // An inherited pipe can stay open indefinitely after ssh exits. Drain
      // queued output briefly; without EOF even valid-looking JSON is partial.
      if (!settled && timeoutMs > 0) drainTimer = setTimeout(timeout, 1000, true)
    })
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(drainTimer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    // keepTail bounds memory on both streams and keeps the TAIL, so the error
    // message (last stderr lines) and any truncation/exit marker stay accurate.
    child.stdout.on('data', (d) => {
      if (settled) return
      const kept = onStdout ? onStdout(d) : d
      if (!kept || kept.length === 0) return
      outTotal += kept.length
      outBytes = keepTail(outChunks, outBytes, kept, maxStdout)
    })
    child.stderr.on('data', (d) => {
      if (settled) return
      const earlyError = onStderr?.(d)
      if (earlyError instanceof Error) {
        killTree()
        releasePipes()
        finish(reject, earlyError)
        return
      }
      if (errHeadBytes < MAX_STDERR_HEAD) {
        const take = Math.min(d.length, MAX_STDERR_HEAD - errHeadBytes)
        errHeadChunks.push(d.subarray(0, take))
        errHeadBytes += take
      }
      errTotal += d.length
      errBytes = keepTail(errChunks, errBytes, d, maxStderr)
    })
    child.on('error', (e) => {
      invalidateMasterHealth()
      finish(reject, new Error(`ssh spawn failed: ${e.message}`))
    })
    child.on('close', (transportCode) => {
      if (settled) return
      onClose({
        transportCode, outChunks, errChunks, errHeadChunks, outTotal, errTotal,
        settle: { resolve: (v) => finish(resolve, v), reject: (e) => finish(reject, e) },
      })
    })
    if (stdin !== undefined) {
      child.stdin.on('error', () => {}) // remote closed early; close event reports it
      // Wipe a caller-owned secret as soon as the bytes are handed to the OS,
      // instead of keeping it for the whole remote command lifetime.
      if (wipeStdin && Buffer.isBuffer(stdin)) child.stdin.once('finish', wipeStdinNow)
      child.stdin.end(stdin)
    } else {
      child.stdin.end()
    }
  })
}

/**
 * Run a remote command via ssh. Resolves with stdout (Buffer).
 * Rejects on non-zero exit (message carries stderr tail), spawn failure,
 * abort, or local timeout (the local ssh client is killed; the remote
 * process is best-effort reaped by the server's SIGHUP handling).
 *
 * @param {object} opts
 * @param {string} opts.target      ssh destination (alias or user@host)
 * @param {string} opts.command     remote command line (run via the remote login shell)
 * @param {Buffer|string} [opts.stdin]  bytes piped to the remote command's stdin
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs] local watchdog, default 120s; 0 = no timeout
 * @param {number} [opts.maxStdout] cap collected stdout bytes (tail kept), default 8 MiB
 * @param {number} [opts.maxStderr] cap collected stderr bytes (tail kept), default 64 KiB
 * @param {number} [opts.controlPersist] per-target ControlPersist seconds
 *   (undefined = default on; 0 disables ControlMaster reuse)
 * @returns {Promise<Buffer>}
 */
export async function sshExec(opts) {
  const {
    command,
    stdin,
    signal,
    timeoutMs = 120_000,
    maxStdout = 8 * 1024 * 1024,
    maxStderr = 64 * 1024,
    wipeStdin = false,
  } = opts
  const wipe = () => { if (wipeStdin && Buffer.isBuffer(stdin)) stdin.fill(0) }
  let spec
  let key
  try {
    if (process.platform !== 'win32' && effectiveControlPersist(opts) > 0) {
      key = masterKey(opts)
      if (suspectMasters.has(key) && !opts.recoveryProbe) {
        opts = { ...opts, controlPersist: 0 }
        key = undefined
      }
    }
    spec = await sshSpawn(opts, command)
  } catch (error) {
    invalidateMasterHealth()
    wipe()
    throw error
  }
  let authTail = ''
  const watchTailscaleAuth = chunk => {
    // The URL is ASCII and can arrive split across chunks. Tailscale keeps the
    // SSH process open while the user authorizes, so waiting for close would
    // hide the only actionable instruction until the command timeout.
    authTail = (authTail + chunk.toString('utf8')).slice(-8192)
    const url = tailscaleAuthorizationUrl(authTail)
    if (!url) return undefined
    const error = new Error(`Tailscale SSH authorization is required: ${url}`)
    error.code = 'AUTH_REQUIRED'
    error.details = { authorization_url: url }
    return error
  }
  const onStderr = opts.backend === 'openssh'
    ? opts.onStderr
    : (chunk) => watchTailscaleAuth(chunk) ?? opts.onStderr?.(chunk)
  return runSshChild(spec, {
    stdin, signal, timeoutMs, maxStdout, maxStderr, wipeStdin,
    onStderr,
    onTimeout: ({ outTotal, errTotal, exited, drainExpired }) => {
      if (key) quarantineMaster(key)
      const error = new Error(drainExpired
        ? 'ssh timeout: output pipes remained open for 1000ms after ssh exited; response incomplete'
        : `ssh timeout after ${timeoutMs}ms`)
      error.code = 'SSH_TIMEOUT'
      error.timeoutMs = timeoutMs
      error.details = {
        timeout_ms: timeoutMs, stdout_bytes: outTotal, stderr_bytes: errTotal,
        ssh_exited: exited, control_master: key ? 'auto' : 'disabled',
      }
      return error
    },
    onClose: ({ transportCode, outChunks, errChunks, errHeadChunks, outTotal, errTotal, settle }) => {
      const stderrInfo = decodeTail(errChunks, errTotal, maxStderr)
      const stderr = stderrInfo.text
      const stderrHead = Buffer.concat(errHeadChunks).toString('utf8')
      if (transportCode !== 0) {
        invalidateMasterHealth()
        // Only ssh's own 255 is a client/transport failure. A remote command
        // may exit 1..254 (or print the phrase itself) without a host-key
        // problem. Scan the head as well as the tail so a stderr flood after
        // the host-key line does not hide it.
        const hostKey = transportCode === 255 && HOST_KEY_RE.test(`${stderrHead}\n${stderrInfo.rawText}`)
        const tail = hostKey ? 'host key verification failed' : stderr.trim().split('\n').slice(-5).join('\n')
        const error = new Error(`remote command failed (exit ${transportCode}): ${tail || '(no stderr)'}`)
        error.code = hostKey ? 'HOST_KEY_VERIFICATION_FAILED'
          : transportCode === 255 ? 'SSH_TRANSPORT_FAILED' : 'REMOTE_HELPER_FAILED'
        error.transportCode = transportCode
        return settle.reject(error)
      }
      const out = Buffer.concat(outChunks)
      if (outTotal > maxStdout) {
        return settle.resolve(Buffer.concat([Buffer.from(`[output truncated to last ${maxStdout} bytes]\n`), out]))
      }
      if (key && !suspectMasters.has(key)) recordMasterHealth(key)
      settle.resolve(out)
    },
  })
}

/**
 * Like sshExec, but never rejects on the remote exit code: resolves with
 * { code, stdout, stderr } so callers (bash) can report non-zero exits as
 * data. Still rejects on spawn failure, abort, or missing marker; a timeout
 * resolves as { timedOut: true }, unless a complete wrapper exit marker already
 * arrived, in which case the known exit code is reported as a normal result.
 *
 * The remote command is wrapped so the remote exit code rides along as the
 * final stdout line, making the ssh transport exit code always 0 for a
 * completed remote run.
 *
 * @param {object} opts same as sshExec, plus
 * @param {number} [opts.maxStderr] cap collected stderr bytes (tail kept), default 64 KiB
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string,
 *   stderrHead: string, timedOut?: boolean, stdoutRawTruncated?: boolean,
 *   stdoutTruncated?: boolean, stderrRawTruncated?: boolean,
 *   stderrTruncated?: boolean }>}
 */
const MAX_CONTROL_OUTPUT = 64 * 1024

/**
 * Run `ssh -O <op>` against a target's ControlPath (op: check|exit).
 * Resolves with { code, stdout, stderr }; throws only for an invalid op or a
 * control-directory setup failure.
 */
export async function sshControl(target, op, timeoutMs = 20_000, { fresh = false, signal, resolvedSocket } = {}) {
  signal = sshSignal(signal)
  if (op !== 'check' && op !== 'exit') throw new Error(`sshControl: unsupported operation "${op}"`)
  if (process.platform === 'win32') {
    return { code: 255, stdout: '', stderr: 'ControlMaster control operations are not supported on Windows' }
  }
  if (signal?.aborted) {
    return { code: null, stdout: '', stderr: 'aborted', aborted: true }
  }
  // status/disconnect operate on an existing socket. ControlPersist only
  // controls creation/reuse, so a master established earlier must remain
  // closable after the target is changed to controlPersist: 0.
  const ttl = healthCacheMs()
  if (op === 'exit') invalidateMasterHealth()
  const hintsEnabled = ttl > 0
  await ensureControlDir()
  if (signal?.aborted) {
    return { code: null, stdout: '', stderr: 'aborted', aborted: true }
  }
  const key = masterKey(target)
  // `disconnect` is authoritative even when OpenSSH cannot remove its socket.
  if (op === 'check' && hintsEnabled && !fresh && Date.now() - (masterHealth.get(key) ?? -Infinity) < ttl) {
    return { code: 0, stdout: 'recently verified ControlMaster', stderr: '' }
  }
  // -O operations only address an existing socket: ControlMaster is not used.
  // `--` ends option parsing before the destination.
  // The control operation resolves the same %C as the command path. Without
  // the Tailscale session options a wildcard ProxyJump in ssh_config changes
  // the hash, so -O would inspect a socket the commands never create.
  const socket = resolvedSocket ?? `${controlDir()}/%C`
  assertControlPathLength(resolvedSocket ?? `${controlDir()}/${'x'.repeat(40)}`)
  const args = ['-o', 'ConnectTimeout=10', '-o', 'LogLevel=ERROR', ...clientConfigArgs(), ...sessionArgs(target), '-o', `ControlPath=${socket}`, ...hostNameArgs(target), ...portArgs(target), '-O', op, '--', target.ssh]
  return new Promise((resolve) => {
    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let outTotal = 0
    let errTotal = 0
    let settled = false
    let timer
    const child = spawnSsh('ssh', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C' },
      detached: process.platform !== 'win32',
    })
    const killTree = () => {
      if (child.pid === undefined) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch {}
      }
    }
    const done = (code, extra) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      child.stdout?.removeAllListeners()
      child.stderr?.removeAllListeners()
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
      const out = decodeTail(outChunks, outTotal, MAX_CONTROL_OUTPUT).text
      const err = decodeTail(errChunks, errTotal, MAX_CONTROL_OUTPUT).text
      if (op === 'exit' || code !== 0) masterHealth.delete(key)
      else if (ttl > 0 && !suspectMasters.has(key)) recordMasterHealth(key)
      resolve({ code, stdout: out, stderr: extra?.aborted && !err ? 'aborted' : err, ...extra })
    }
    const onAbort = () => {
      killTree()
      done(null, { aborted: true })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      killTree()
      quarantineMaster(key)
      done(null, { timedOut: true, timeoutMs, stdout: '', stderr: `ssh -O ${op} timed out after ${timeoutMs}ms` })
    }, timeoutMs)
    child.stdout.on('data', (d) => {
      if (settled) return
      outTotal += d.length
      outBytes = keepTail(outChunks, outBytes, d, MAX_CONTROL_OUTPUT)
    })
    child.stderr.on('data', (d) => {
      if (settled) return
      errTotal += d.length
      errBytes = keepTail(errChunks, errBytes, d, MAX_CONTROL_OUTPUT)
    })
    child.on('error', (e) => {
      const msg = Buffer.from(`ssh spawn failed: ${e.message}`)
      errTotal += msg.length
      errBytes = keepTail(errChunks, errBytes, msg, MAX_CONTROL_OUTPUT)
      done(null)
    })
    child.on('close', (code) => done(code))
  })
}

/**
 * Stable key for one ssh destination's master. Callers pass either an options
 * object whose destination is `target` (sshExec) or a target object whose
 * destination is `ssh` (sshControl); both must produce the same key.
 */
function masterKey(target) {
  return `${controlDir()}\u0000${process.env.REMOTE_SSH_SSH_CONFIG_FILE ?? ''}\u0000${target.backend ?? ''}\u0000${target.ssh ?? target.target}\u0000${target.hostName ?? ''}\u0000${target.port ?? ''}`
}

async function warmControlMaster(target) {
  // One resolved socket for the probe, the stale check, and every command.
  const spec = await sshSpawn({ target: target.ssh, hostName: target.hostName, port: target.port, backend: target.backend, controlPersist: target.controlPersist }, 'true')
  const stdout = await runSshG(spec, {
    timeoutMs: 10_000,
    accept: (out) => /^controlpath .+\r?\n/m.test(out),
  })
  const socket = stdout.match(/^controlpath (.+)\r?\n/m)?.[1].trim()
  if (!socket || socket === 'none') throw new Error('OpenSSH did not resolve a reusable ControlPath')
  assertControlPathLength(socket)
  return withStoreLock(socket, async () => {
    const existing = await sshControl(target, 'check', 10_000, { fresh: true, resolvedSocket: socket })
    if (existing.aborted) throw new Error('aborted')
    if (existing.timedOut) return BYPASS
    if (existing.code === 0) return { ok: true, mode: 'reused', detail: (existing.stderr || existing.stdout).trim() }
    const result = await removeStaleControlSocket(target, socket, existing)
    return result ?? establishControlMaster(target, socket)
  }, { timeoutMs: 40_000, signal: shutdown.signal })
}

function staleSocket(result) {
  return result.code === 255 && /Control socket connect\([^\n]*\): (?:Connection refused|No such file or directory)/i.test(result.stderr)
}

/** OpenSSH auto mode disables multiplexing when a dead socket is still present. */
async function removeStaleControlSocket(target, socket, checked) {
  if (!staleSocket(checked)) return
  // Another process may have won the race and published a live master between
  // the check and the unlink. Re-confirm before removing user-visible state.
  const confirm = await sshControl(target, 'check', 10_000, { fresh: true, resolvedSocket: socket })
  if (confirm.aborted) throw new Error('aborted')
  if (confirm.timedOut) return BYPASS
  if (confirm.code === 0) return { ok: true, mode: 'reused', detail: (confirm.stderr || confirm.stdout).trim() }
  if (!staleSocket(confirm)) return BYPASS
  let info
  try {
    info = await lstat(socket)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (!info.isSocket()) {
    throw new Error(`SSH ControlPath exists but is not a Unix socket: ${socket}; remove it manually before reconnecting`)
  }
  try {
    await unlink(socket)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

/**
 * Ensure a ControlMaster exists for target. All Tailscale authentication is
 * non-interactive. Concurrent callers share one warm-up, and aborting one
 * caller only detaches that caller from the shared result.
 */
export async function ensureControlMaster(target, options = {}) {
  const signal = options.signal
  if (signal?.aborted) return { ok: false, mode: 'aborted', error: 'aborted' }
  if (process.platform === 'win32') {
    return { ok: true, mode: 'disabled', detail: 'ControlMaster is not supported on Windows; each call uses a fresh SSH connection' }
  }
  if (effectiveControlPersist(target) <= 0) return { ok: true, mode: 'disabled', detail: 'ControlPersist is disabled' }

  let key
  let suspect
  try {
    key = masterKey(target)
    suspect = suspectMasters.get(key)
    if (shutdown.signal.aborted) return { ok: false, mode: 'aborted', error: 'aborted' }
    if (suspect) {
      if (!suspect.bypassed || Date.now() < suspect.retryAt) {
        suspect.bypassed = true
        return BYPASS
      }
    } else {
      const existing = await sshControl(target, 'check', 10_000, { signal })
      if (signal?.aborted || shutdown.signal.aborted || existing.aborted) return { ok: false, mode: 'aborted', error: 'aborted' }
      if (existing.timedOut || suspectMasters.has(key)) return BYPASS
      if (existing.code === 0) return { ok: true, mode: 'reused', detail: existing.stdout.trim() }
    }
  } catch (error) {
    return { ok: false, mode: 'unexpected', error: String(error?.message ?? error), cause: error }
  }

  const inFlight = masterWarmers.get(key)
  if (inFlight) return waitForWarm(inFlight, signal)
  const warm = (suspect ? recoverMaster(target, key, suspect) : warmControlMaster(target))
    .catch((error) => ({
      ok: false,
      mode: 'unexpected',
      error: String(error?.message ?? error),
      cause: error,
    }))
    .finally(() => masterWarmers.delete(key))
  masterWarmers.set(key, warm)
  return waitForWarm(warm, signal)
}

async function recoverMaster(target, key, suspect) {
  const result = await establishControlMaster(target, undefined, true)
  // A newer timeout supersedes even a successful concurrent probe.
  if (suspectMasters.get(key) !== suspect) return BYPASS
  if (!result.ok) {
    quarantineMaster(key)
    return BYPASS
  }
  suspectMasters.delete(key)
  recordMasterHealth(key)
  return result
}

function waitForWarm(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.resolve({ ok: false, mode: 'aborted', error: 'aborted' })
  return new Promise((resolve) => {
    const onAbort = () => resolve({ ok: false, mode: 'aborted', error: 'aborted' })
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then((result) => {
      signal.removeEventListener('abort', onAbort)
      resolve(result)
    })
  })
}

async function establishControlMaster(target, resolvedSocket, recoveryProbe = false) {
  const persist = effectiveControlPersist(target)
  if (persist <= 0) return { ok: true, mode: 'disabled' }
  try {
    await sshExec({
      target: target.ssh,
      hostName: target.hostName,
      port: target.port,
      backend: target.backend,
      command: 'true',
      controlPersist: persist,
      resolvedSocket,
      recoveryProbe,
      timeoutMs: recoveryProbe ? 5000 : 20_000,
    })
    return { ok: true, mode: 'started' }
  } catch (error) {
    return {
      ok: false,
      mode: 'headless',
      error: `automatic SSH connection failed for "${target.name}": ${error?.message ?? String(error)}`,
      cause: error,
    }
  }
}
