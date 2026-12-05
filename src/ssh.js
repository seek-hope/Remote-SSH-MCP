/**
 * ssh.js — process-per-call SSH execution layer (pi-style).
 *
 * Every operation spawns one `ssh` process — no ssh2 dependency, no sftp.
 * Connection reuse is delegated to OpenSSH ControlMaster/ControlPersist:
 * ordinary calls use `auto` (reuse a master when one exists); the `connect`
 * action warms one up interactively in a temporary terminal. Plain key/agent
 * calls still use BatchMode.
 */

import { spawn } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { effectiveControlPersist, hasUnpairedSurrogate } from './target.js'
import { clearCachedSudoPassword, sudoCacheKey } from './sudocache.js'
import { withStoreLock } from './store.js'


/** ControlMaster socket directory (0700 — OpenSSH rejects a shared dir). */
const controlDir = () => {
  const dir = resolve(process.env.REMOTE_SSH_CONTROL_DIR || join(homedir(), '.cache', 'remote-ssh', 'control'))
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

/** Recent interactive warm-up failures, used to avoid popping terminal after terminal. */
const recentWarmFailures = new Map()
const WARM_FAILURE_RETRY_MS = 30_000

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
  '-o', 'IgnoreUnknown=RemoteCommand,SessionType,StdinNull,ForkAfterAuthentication',
  '-o', 'RemoteCommand=none', '-o', 'ClearAllForwardings=yes',
  '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ForwardX11Trusted=no',
  '-o', 'PermitLocalCommand=no',
]

/** Linux caps one argv element at 128 KiB; leave room for ssh's own options. */
const MAX_REMOTE_ARG_BYTES = 96 * 1024
/** Keep the first bytes of stderr so a wrapper's start marker survives a flood. */
const MAX_STDERR_HEAD = 8 * 1024
const HOST_KEY_RE = /host key verification failed|remote host identification has changed/i

/**
 * A changed host identity must not keep a sudo password cached for the old
 * host. Any tool's transport error can expose the change (including
 * controlPersist=0 targets where the warm-up path never runs).
 */
function clearSudoCacheOnHostKeyFailure(opts, stderr) {
  if (!HOST_KEY_RE.test(stderr)) return
  clearCachedSudoPassword(sudoCacheKey({ ssh: opts.target, port: opts.port }))
}

/** Apply the same keepalive policy to key/agent and terminal-created masters. */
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

/**
 * ControlMaster/ControlPersist args for ordinary tool calls. `auto` reuses an
 * existing master when present and otherwise falls back to a plain connection
 * (which still fails fast under BatchMode when the key needs a passphrase).
 * opts.controlPersist is the per-target seconds value (undefined = default).
 */
function controlArgs(opts) {
  if (process.platform === 'win32') return [] // ControlMaster sockets are not wired up on Windows here
  const seconds = effectiveControlPersist(opts)
  if (seconds <= 0) return ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']
  return [
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${controlDir()}/%C`,
    '-o', `ControlPersist=${seconds}`,
  ]
}

/** The shell transport is text: NUL and unpaired surrogates would be mutated. */
function assertNoNulOrUnpaired(text, label) {
  if (typeof text !== 'string') throw new Error(`${label} must be a string`)
  if (text.includes('\0')) throw new Error(`${label} contains a NUL byte, which the shell transport would drop`)
  if (hasUnpairedSurrogate(text)) throw new Error(`${label} contains an unpaired UTF-16 surrogate`)
}

/** Tool processes never prompt; authentication happens only in a terminal. */
export async function sshSpawn(opts, command) {
  const { target, port, controlPersist } = opts
  if (typeof target !== 'string' || !target || target.startsWith('-') || /[\s\0]/.test(target)) {
    throw new Error(`sshSpawn: target must be a non-empty ssh destination string (received ${typeof target})`)
  }
  assertNoNulOrUnpaired(target, 'ssh destination')
  assertNoNulOrUnpaired(command, 'remote command')
  const ctl = controlArgs({ controlPersist })
  if (effectiveControlPersist({ controlPersist }) > 0) await ensureControlDir()
  const portOptionArgs = portArgs({ port })
  // A single ASCII argument also survives csh/tcsh newline/history quoting.
  // Decode inside POSIX sh without consuming the command's stdin payload.
  const encoded = Buffer.from(command, 'utf8').toString('base64')
  const script = `remote_ssh_script=$(printf %s ${encoded} | base64 -d) && eval -- "$remote_ssh_script"`
  const remoteArg = `sh -c ${shq(script)}`
  const remoteArgBytes = Buffer.byteLength(remoteArg)
  if (remoteArgBytes > MAX_REMOTE_ARG_BYTES) {
    throw new Error(`remote command is too large for one ssh argument (${remoteArgBytes} bytes encoded, limit ${MAX_REMOTE_ARG_BYTES}); use bash run_in_background, or write the script to a remote file and run it`)
  }
  // Isolated integration environments can supply a client config without
  // changing HOME or a developer's real ~/.ssh/config. Normal calls leave
  // this unset and OpenSSH retains its standard configuration resolution.
  const configArgs = clientConfigArgs()
  return {
    command: 'ssh',
    // `--` ends option parsing so a destination can never be read as an option.
    args: ['-T', ...configArgs, ...SESSION_ARGS, ...keepaliveArgs(),
      '-o', 'SessionType=default', '-o', 'StdinNull=no', '-o', 'ForkAfterAuthentication=no',
      '-o', 'ConnectTimeout=20', '-o', 'LogLevel=ERROR', '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes',
      ...ctl, ...portOptionArgs, '--', target, remoteArg],
  }
}

/** Quote one string for POSIX shell single-quote context. */
export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

/**
 * A usable `ssh -G` answer needs complete, newline-terminated hostname, user
 * and port lines. A partial write (for example a truncated port) must not be
 * accepted as an identity: caching the password under it would make the next
 * complete resolution miss and prompt again.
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
    const spec = await sshSpawn({ target: target.ssh, port: target.port, controlPersist: 0 }, 'true')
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
  if (signal?.aborted) throw new Error('aborted')
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, ['-G', ...spec.args], {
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
 * mechanics shared by sshExec and sshRun. A race between abort, timeout, spawn
 * error and close settles exactly once.
 *
 * - `onTimeout` (optional): return the Error to reject with. When omitted, a
 *   timeout only kills the child and lets `close` resolve (sshRun reads
 *   `timedOut` itself).
 * - `onClose` receives the collected streams and a `settle` handle
 *   (`resolve`/`reject`) so each caller maps the transport result its own way.
 */
function runSshChild(spec, { stdin, signal, timeoutMs, maxStdout, maxStderr, wipeStdin, onTimeout, onClose, onStdout, onStderr }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      if (wipeStdin && Buffer.isBuffer(stdin)) stdin.fill(0)
      return reject(new Error('aborted'))
    }
    const child = spawn(spec.command, spec.args, {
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
    let timedOut = false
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
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          killTree()
          releasePipes()
          if (onTimeout) {
            invalidateMasterHealth()
            finish(reject, onTimeout())
          }
        }, timeoutMs)
      : undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    // keepTail bounds memory on both streams and keeps the TAIL, so the error
    // message (last stderr lines) and any truncation/exit marker stay accurate.
    child.stdout.on('data', (d) => {
      const kept = onStdout ? onStdout(d) : d
      if (!kept || kept.length === 0) return
      outTotal += kept.length
      outBytes = keepTail(outChunks, outBytes, kept, maxStdout)
    })
    child.stderr.on('data', (d) => {
      onStderr?.(d)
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
      onClose({
        transportCode, timedOut, settled, outChunks, errChunks, errHeadChunks, outTotal, errTotal, outBytes, errBytes,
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
  try {
    spec = await sshSpawn(opts, command)
  } catch (error) {
    invalidateMasterHealth()
    wipe()
    throw error
  }
  return runSshChild(spec, {
    stdin, signal, timeoutMs, maxStdout, maxStderr, wipeStdin,
    onTimeout: () => new Error(`ssh timeout after ${timeoutMs}ms: ${command.slice(0, 120)}`),
    onClose: ({ transportCode, timedOut, settled, outChunks, errChunks, errHeadChunks, outTotal, errTotal, settle }) => {
      // A timeout/abort already settled the promise; the late close must not
      // clear the sudo cache based on whatever stderr was collected.
      if (timedOut || settled) return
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
        if (hostKey) clearSudoCacheOnHostKeyFailure(opts, `${stderrHead}\n${stderrInfo.rawText}`)
        const tail = hostKey ? 'host key verification failed' : stderr.trim().split('\n').slice(-5).join('\n')
        const error = new Error(`remote command failed (exit ${transportCode}): ${tail || '(no stderr)'}`)
        if (hostKey) error.code = 'HOST_KEY_VERIFICATION_FAILED'
        return settle.reject(error)
      }
      const out = Buffer.concat(outChunks)
      if (outTotal > maxStdout) {
        return settle.resolve(Buffer.concat([Buffer.from(`[output truncated to last ${maxStdout} bytes]\n`), out]))
      }
      if (effectiveControlPersist(opts) > 0) recordMasterHealth(masterKey(opts))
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
export async function sshRun(opts) {
  const {
    command,
    stdin,
    signal,
    timeoutMs = 120_000,
    maxStdout = 4 * 1024 * 1024,
    maxStderr = 64 * 1024,
    wipeStdin = false,
    onStderr,
  } = opts
  const MARK = `__REMOTE_SSH_EXIT_${randomUUID()}__`
  // Subshell, not brace group: an `exit` inside the command must not kill the
  // wrapper before the marker is printed. The marker is random per call.
  const wrapped = `( ${command}\n); __rc=$?; echo "${MARK}\${__rc}"`
  const wipe = () => { if (wipeStdin && Buffer.isBuffer(stdin)) stdin.fill(0) }
  let spec
  try {
    spec = await sshSpawn(opts, wrapped)
  } catch (error) {
    invalidateMasterHealth()
    wipe()
    throw error
  }
  const needle = Buffer.from(MARK, 'utf8')
  let carry = Buffer.alloc(0)
  let markerCode
  // Detect the marker while streaming, before post-marker descendant output
  // can evict it from the tail buffer. Bytes after the marker line belong to
  // descendants, not the command, and are discarded.
  const scanMarker = (chunk) => {
    if (markerCode !== undefined) return Buffer.alloc(0)
    const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk
    carry = Buffer.alloc(0)
    let search = 0
    for (;;) {
      const idx = buf.indexOf(needle, search)
      if (idx === -1) {
        const keep = Math.min(buf.length, needle.length + 16)
        carry = Buffer.from(buf.subarray(buf.length - keep))
        return buf.subarray(0, buf.length - keep)
      }
      const end = buf.indexOf(0x0a, idx + needle.length)
      if (end === -1) {
        if (buf.length - idx > needle.length + 16) {
          // Too long to be our 'marker + small exit code' line.
          search = idx + needle.length
          continue
        }
        carry = Buffer.from(buf.subarray(idx))
        return buf.subarray(0, idx)
      }
      const text = buf.subarray(idx + needle.length, end).toString('latin1').trim()
      const code = Number(text)
      if (/^\d{1,3}$/.test(text) && code <= 255) {
        markerCode = code
        return buf.subarray(0, idx)
      }
      search = idx + needle.length
    }
  }
  // No onTimeout: a local timeout only kills the child and lets `close`
  // resolve with timedOut:true (unless a complete marker already proved the
  // command finished).
  return runSshChild(spec, {
    stdin, signal, timeoutMs, maxStdout, maxStderr, wipeStdin, onStdout: scanMarker, onStderr,
    onClose: ({ transportCode, timedOut, settled, outChunks, errChunks, errHeadChunks, outTotal, errTotal, settle }) => {
      if (settled) return
      if (markerCode !== undefined) {
        if (effectiveControlPersist(opts) > 0) recordMasterHealth(masterKey(opts))
      } else {
        invalidateMasterHealth()
      }
      // Decode once: a multi-byte character may straddle the outChunks/carry
      // boundary, and decoding the halves separately would corrupt it.
      const totalOutput = outTotal + (markerCode === undefined ? carry.length : 0)
      let outBuf = Buffer.concat([...outChunks, carry])
      if (totalOutput > maxStdout) {
        // The retained tail may start inside a multi-byte character.
        while (outBuf.length > 0 && (outBuf[0] & 0xc0) === 0x80) outBuf = outBuf.subarray(1)
      }
      const stdout = outBuf.toString('utf8')
      const stderrInfo = decodeTail(errChunks, errTotal, maxStderr)
      const stderr = stderrInfo.text
      const stderrHead = Buffer.concat(errHeadChunks).toString('utf8')
      const stdoutBytes = Buffer.byteLength(stdout, 'utf8')
      const capTail = (text) => {
        const bytes = Buffer.from(text, 'utf8')
        if (bytes.length <= maxStdout) return text
        let start = bytes.length - maxStdout
        // Do not start inside a multi-byte character: U+FFFD expansion would
        // push the re-encoded result above the byte cap.
        while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1
        return bytes.subarray(start).toString('utf8')
      }
      let commandOutput = capTail(stdout)
      if (markerCode !== undefined) commandOutput = commandOutput.replace(/\n$/, '')
      const truncated = {
        stdoutRawTruncated: totalOutput > maxStdout,
        stdoutTruncated: totalOutput > maxStdout || stdoutBytes > maxStdout,
        stderrRawTruncated: errTotal > maxStderr,
        stderrTruncated: errTotal > maxStderr || stderrInfo.truncated,
      }
      if (timedOut) {
        if (markerCode !== undefined) {
          return settle.resolve({ code: markerCode, stdout: commandOutput, stderr, stderrHead, timedOut: false, ...truncated })
        }
        return settle.resolve({ code: null, stdout: commandOutput, stderr, stderrHead, timedOut: true, ...truncated })
      }
      if (transportCode !== 0) {
        // Only ssh's own 255 is a client/transport failure; a remote command's
        // nonzero exit or its own stderr phrase is not a host-key problem. A
        // complete marker means the exit status came from the remote command.
        const hostKey = transportCode === 255 && markerCode === undefined
          && HOST_KEY_RE.test(`${stderrHead}\n${stderrInfo.rawText}`)
        if (hostKey) clearSudoCacheOnHostKeyFailure(opts, `${stderrHead}\n${stderrInfo.rawText}`)
        if (markerCode !== undefined) {
          // The wrapper already reported the command's exit; a late transport
          // failure must not turn a completed command into an error.
          return settle.resolve({ code: markerCode, stdout: commandOutput, stderr, stderrHead, timedOut: false, ...truncated })
        }
        const detail = hostKey ? 'host key verification failed' : stderr.trim().split('\n').slice(-3).join('\n')
        const error = new Error(`ssh transport failed (exit ${transportCode}): ${detail || '(no stderr)'}`)
        if (hostKey) error.code = 'HOST_KEY_VERIFICATION_FAILED'
        return settle.reject(error)
      }
      if (markerCode === undefined) {
        return settle.reject(new Error(`remote run ended without exit marker: ${commandOutput.slice(-200)}`))
      }
      settle.resolve({ code: markerCode, stdout: commandOutput, stderr, stderrHead, ...truncated })
    },
  })
}

const MAX_CONTROL_OUTPUT = 64 * 1024

/**
 * Run `ssh -O <op>` against a target's ControlPath (op: check|exit).
 * Resolves with { code, stdout, stderr }; throws only for an invalid op or a
 * control-directory setup failure.
 */
export async function sshControl(target, op, timeoutMs = 20_000, { fresh = false, signal } = {}) {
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
  const args = ['-o', 'ConnectTimeout=10', '-o', 'LogLevel=ERROR', ...clientConfigArgs(), '-o', `ControlPath=${controlDir()}/%C`, ...portArgs(target), '-O', op, '--', target.ssh]
  return new Promise((resolve) => {
    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let outTotal = 0
    let errTotal = 0
    let settled = false
    let timer
    const child = spawn('ssh', args, {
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
      else if (ttl > 0) recordMasterHealth(key)
      resolve({ code, stdout: out, stderr: extra?.aborted && !err ? 'aborted' : err, ...extra })
    }
    const onAbort = () => {
      killTree()
      done(null, { aborted: true })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      killTree()
      done(null)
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

/** Stable key for one ssh destination's master; all roots on a host share it. */
function masterKey(target) {
  return `${controlDir()}\u0000${process.env.REMOTE_SSH_SSH_CONFIG_FILE ?? ''}\u0000${target.ssh ?? target.target}\u0000${target.port ?? ''}`
}

async function warmControlMaster(target, options) {
  // Let OpenSSH resolve aliases, users, ports and ProxyJump exactly as it does
  // for a real command. All MCP processes sharing this socket share its lock.
  const spec = await sshSpawn({ target: target.ssh, port: target.port, controlPersist: target.controlPersist }, 'true')
  const stdout = await runSshG(spec, {
    timeoutMs: 10_000,
    accept: (out) => /^controlpath .+\r?\n/m.test(out),
  })
  // Require a complete line: a truncated clean-close answer must not become a
  // lock key that differs from sshControl's own ControlPath expansion.
  const socket = stdout.match(/^controlpath (.+)\r?\n/m)?.[1].trim()
  if (!socket || socket === 'none') throw new Error('OpenSSH did not resolve a reusable ControlPath')
  return withStoreLock(socket, async () => {
    const existing = await sshControl(target, 'check', 10_000, { fresh: true })
    if (existing.code === 0) return { ok: true, mode: 'reused', detail: (existing.stderr || existing.stdout).trim() }
    await removeStaleControlSocket(socket, existing)
    return establishControlMaster(target, options)
  }, { timeoutMs: 200_000 }) // Covers the headless probe plus terminal authentication.
}

/** OpenSSH auto mode disables multiplexing when a dead socket is still present. */
async function removeStaleControlSocket(socket, checked) {
  // A timeout or an ambiguous transport error proves nothing about liveness.
  // Only OpenSSH's own failed local socket connection justifies recovery.
  if (checked.code !== 255 || !/Control socket connect\([^\n]*\): (?:Connection refused|No such file or directory)/i.test(checked.stderr)) return
  let info
  try {
    info = await lstat(socket)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  // The lock and the immediately preceding failed control check establish that
  // no live master owns this pathname. Never follow links or remove user files.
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
 * Ensure a ControlMaster exists for `target` before any remote command runs.
 *
 * Order of operations:
 *  1. reuse an already-running master;
 *  2. try one headless `ssh ... true` probe (BatchMode/agent) — on success the `ControlMaster=auto` transport leaves
 *     a master behind via ControlPersist;
 *  3. when `interactive` is true, open the temporary terminal so the user can
 *     type the key passphrase, then poll until the master appears.
 *
 * Concurrent callers share one in-flight warm-up per destination. The shared
 * warm-up runs on its OWN lifecycle: a caller's abort detaches only that
 * caller (the warm-up is never killed out from under the others), and when a
 * caller that may open a terminal finds a headless-only warm-up in flight,
 * it waits for it and starts an interactive warm-up of its own if the
 * headless one failed ("any caller needing interactivity gets interactivity").
 * A recent failed terminal attempt is replayed for 30s instead of opening
 * another terminal; a later `ssh -O check` success always wins and clears it.
 *
 * @param {object} target remote target
 * @param {object} [options]
 * @param {boolean} [options.interactive] open a terminal when headless auth fails (default true)
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ ok: true, mode: 'reused'|'started'|'terminal'|'disabled', detail?: string }
 *         | { ok: false, mode: 'headless'|'terminal-unavailable'|'timeout'|'aborted'|'unexpected', error: string, detail?: string }>}
 */
export async function ensureControlMaster(target, options = {}) {
  const interactive = options.interactive !== false
  const signal = options.signal
  if (signal?.aborted) return { ok: false, mode: 'aborted', error: 'aborted' }

  // ControlMaster sockets are not wired up on Windows; probing one on every
  // call would only add a failing `ssh -O check` round trip. Tool calls still
  // work with key/agent authentication (ControlMaster=no).
  if (process.platform === 'win32') {
    return { ok: true, mode: 'disabled', detail: 'ControlMaster is not supported on Windows; each call uses key/agent authentication' }
  }

  if (effectiveControlPersist(target) <= 0) return { ok: true, mode: 'disabled', detail: 'ControlPersist is disabled' }

  // A master from any source (previous session, manual connect) is the answer.
  let existing
  try {
    existing = await sshControl(target, 'check', 10_000, { signal })
  } catch (error) {
    return { ok: false, mode: 'unexpected', error: String(error?.message ?? error) }
  }
  if (signal?.aborted || existing.aborted) return { ok: false, mode: 'aborted', error: 'aborted' }
  if (existing.code === 0) {
    recentWarmFailures.delete(masterKey(target))
    return { ok: true, mode: 'reused', detail: existing.stdout.trim() }
  }

  const key = masterKey(target)
  for (;;) {
    const inFlight = masterWarmers.get(key)
    if (inFlight !== undefined) {
      const result = await waitForWarm(inFlight.promise, signal)
      if (result.mode === 'aborted' || inFlight.interactive || !interactive || result.ok) return result
      // A headless-only warm-up failed, but THIS caller may open a terminal:
      // drop the spent entry and loop to start an interactive warm-up.
      if (masterWarmers.get(key) === inFlight) masterWarmers.delete(key)
      continue
    }

    const now = Date.now()
    for (const [candidate, entry] of recentWarmFailures) {
      if (now - entry.at >= WARM_FAILURE_RETRY_MS) recentWarmFailures.delete(candidate)
    }
    const recent = recentWarmFailures.get(key)
    if (recent !== undefined) return recent.result

    // establishControlMaster deliberately receives NO caller signal: the
    // shared warm-up must not be killed by one caller's abort.
    const warm = { interactive, promise: undefined }
    warm.promise = warmControlMaster(target, { interactive })
      .catch((error) => ({
        ok: false,
        mode: 'unexpected',
        error: String(error?.message ?? error),
      }))
      .then((result) => {
        // Only a failed TERMINAL attempt is worth replaying: it avoids a burst
        // of windows for the same bad credentials. A headless/transient failure
        // never opened a window, so it must not suppress a timely retry.
        if (!result.ok && interactive && (result.mode === 'timeout' || result.mode === 'terminal-unavailable')) {
          recentWarmFailures.set(key, { at: Date.now(), result })
        }
        return result
      })
      .finally(() => {
        // The task owns its registration until it settles, even if its first
        // caller has already detached. Later callers must still join it.
        if (masterWarmers.get(key) === warm) masterWarmers.delete(key)
      })
    masterWarmers.set(key, warm)
    return waitForWarm(warm.promise, signal)
  }
}

/**
 * Await a shared warm-up promise. A caller's abort detaches only that caller
 * (resolving to the 'aborted' result); the warm-up itself keeps running for
 * the other callers.
 */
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

async function establishControlMaster(target, { interactive }) {
  const persist = effectiveControlPersist(target)
  if (persist <= 0) return { ok: true, mode: 'disabled' }

  let headlessError = 'unknown ssh error'
  try {
    // `ControlMaster=auto` in sshSpawn creates and keeps a master on success.
    // sshExec's `target` field is the ssh DESTINATION STRING; passing the
    // whole RemoteTarget object here made spawn stringify it to
    // "[object Object]" and OpenSSH fail with
    // "hostname contains invalid characters".
    await sshExec({
      target: target.ssh,
      port: target.port,
      command: 'true',
      controlPersist: persist,
      timeoutMs: 20_000,
    })
    return { ok: true, mode: 'started' }
  } catch (error) {
    headlessError = String(error?.message ?? error)
  }

  // Only an authentication-shaped failure is worth a terminal: popping a
  // window for a dead host or a bad ssh alias would be noise.
  const authHint = /permission denied|publickey|password|passphrase|authentication|no supported authentication|host key verification failed/i
  // sshExec already clears the cache on a genuine ssh-255 host-key failure;
  // matching the error text here would also catch a remote exit 1 that merely
  // mentions the phrase.
  if (!interactive || !authHint.test(headlessError)) {
    return {
      ok: false,
      mode: 'headless',
      error: `automatic ssh connection failed for "${target.name}": ${headlessError}`,
    }
  }

  const opened = await openConnectTerminal(target)
  try {
    if (!opened.ok) {
      return {
        ok: false,
        mode: 'terminal-unavailable',
        error: `cannot open a terminal to authenticate "${target.name}": ${opened.error}`,
        detail: headlessError,
      }
    }

    // Same interactive-auth budget as the manual connect action.
    const waitMs = connectTimeoutMs()
    const wait = await waitForMaster(target, { timeoutMs: waitMs, exitFile: opened.exitFile })
    if (!wait.ok) {
      return {
        ok: false,
        mode: wait.exitCode === undefined ? 'timeout' : 'terminal-failed',
        error: wait.exitCode !== undefined
          ? `SSH authentication for "${target.name}" exited with code ${wait.exitCode} before creating a ControlMaster. Review the terminal error and retry; this is not a password timeout.`
          : `temporary terminal opened (${opened.terminal}) but no ControlMaster appeared within ${Math.round(waitMs / 1000)}s. Type the password/passphrase in the terminal window. Last status: ${wait.detail || '(none)'}`,
      }
    }
    return { ok: true, mode: 'terminal', detail: wait.detail }
  } finally {
    await opened.cleanup()
  }
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Poll `ssh -O check` until a master appears (or the deadline passes). */
export async function waitForMaster(target, { timeoutMs = 70_000, intervalMs = 750, signal, exitFile } = {}) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (signal?.aborted) return { ok: false, detail: 'aborted' }
    const r = await sshControl(target, 'check', 10_000, { fresh: true, signal })
    if (signal?.aborted || r.aborted) return { ok: false, detail: 'aborted' }
    if (r.code === 0) return { ok: true, detail: r.stdout.trim() }
    if (exitFile !== undefined) {
      try {
        const raw = (await readFile(exitFile, 'utf8')).trim()
        if (/^\d+$/.test(raw)) {
          // Re-check once: `ssh -f` may have created the master right after
          // our previous check and then exited 0.
          const recheck = await sshControl(target, 'check', 10_000, { fresh: true, signal })
          if (signal?.aborted || recheck.aborted) return { ok: false, detail: 'aborted' }
          if (recheck.code === 0) return { ok: true, detail: recheck.stdout.trim() }
          return { ok: false, exitCode: Number(raw), detail: (recheck.stderr || recheck.stdout).trim() }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    if (Date.now() >= deadline) return { ok: false, detail: (r.stderr || r.stdout).trim() }
    await sleepAbortable(Math.min(intervalMs, Math.max(1, deadline - Date.now())), signal)
  }
}

/**
 * The command a temporary terminal runs to warm up the master:
 * ssh authenticates interactively in the terminal, then `-f` daemonizes it
 * (so the window closes) and ControlPersist keeps the connection alive.
 */
export function buildConnectCommand(target) {
  const seconds = effectiveControlPersist(target)
  if (seconds <= 0) return undefined
  const args = [
    'ssh', '-T',
    ...clientConfigArgs(),
    ...SESSION_ARGS,
    '-o', 'ConnectTimeout=20',
    '-o', 'LogLevel=ERROR',
    '-o', 'ControlMaster=yes',
    '-o', `ControlPath=${controlDir()}/%C`,
    '-o', `ControlPersist=${seconds}`,
    '-o', 'BatchMode=no',
    '-o', 'StrictHostKeyChecking=ask',
    ...keepaliveArgs(),
    '-f', '-N',
    ...portArgs(target),
    '--',
    target.ssh,
  ]
  return args.map(shq).join(' ')
}

/** Split a REMOTE_SSH_TERMINAL override into argv (quotes and escapes supported). */
function splitShellWords(s) {
  const words = []
  let cur = ''
  let quote = null
  let escaped = false
  let hasWord = false
  for (const ch of s) {
    if (escaped === 'double') {
      if (ch === '"' || ch === '\\') cur += ch
      else cur += `\\${ch}`
      escaped = false
      continue
    }
    if (escaped) {
      cur += ch
      escaped = false
      hasWord = true
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '\\' && process.platform !== 'win32') {
        escaped = 'double'
        continue
      }
      cur += ch
      continue
    }
    if (ch === '\\' && process.platform !== 'win32') {
      escaped = true
      hasWord = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasWord = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (hasWord) {
        words.push(cur)
        cur = ''
        hasWord = false
      }
      continue
    }
    cur += ch
    hasWord = true
  }
  if (escaped) throw new Error('dangling backslash')
  if (quote !== null) throw new Error('unterminated quote')
  if (hasWord) words.push(cur)
  return words
}

/** Resolve once: an unref'd child that has actually spawned. */
function spawnDetached(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { detached: true, stdio: 'ignore', env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' } })
    let timer
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.unref()
      if (error) reject(error)
      else resolve(bin)
    }
    child.once('error', finish)
    child.once('exit', (code, signal) => finish(code === 0 ? undefined : new Error(`${bin} exited with ${signal ?? `exit code ${code}`}`)))
    child.once('spawn', () => {
      // ponytail: catch immediate launcher failures; the ControlMaster poll
      // remains the proof of authentication if a GUI fails after this window.
      timer = setTimeout(() => finish(), 500)
    })
  })
}

const LINUX_TERMINALS = [
  { name: 'gnome-terminal', args: (cmd) => ['--window', '--', 'bash', '-lc', cmd] },
  { name: 'konsole', args: (cmd) => ['--separate', '-e', 'bash', '-lc', cmd] },
  { name: 'xfce4-terminal', args: (cmd) => ['--window', '-x', 'bash', '-lc', cmd] },
  { name: 'mate-terminal', args: (cmd) => ['--window', '--', 'bash', '-lc', cmd] },
  { name: 'x-terminal-emulator', args: (cmd) => ['-e', 'bash', '-lc', cmd] },
  { name: 'xterm', args: (cmd) => ['-e', 'bash', '-lc', cmd] },
  { name: 'kitty', args: (cmd) => ['bash', '-lc', cmd] },
  { name: 'alacritty', args: (cmd) => ['-e', 'bash', '-lc', cmd] },
  { name: 'wezterm', args: (cmd) => ['start', '--', 'bash', '-lc', cmd] },
  { name: 'foot', args: (cmd) => ['bash', '-lc', cmd] },
]

/**
 * Interactive authentication wait budget in milliseconds. A positive safe
 * integer is clamped to 1000..150000; 0, negative, or non-numeric values use
 * the 150000 default (README-documented).
 */
export function connectTimeoutMs(raw = process.env.REMOTE_SSH_CONNECT_TIMEOUT_MS) {
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) return 150_000
  return Math.min(150_000, Math.max(value, 1_000))
}

/**
 * Open a temporary terminal that runs an arbitrary shell command line; used
 * for OpenSSH authentication (buildConnectCommand) and for the sudo password
 * prompt. The command receives no secret in argv.
 * @returns {Promise<{ok: true, terminal: string} | {ok: false, error: string}>}
 */
export async function runInTerminal(command) {
  const override = process.env.REMOTE_SSH_TERMINAL
  if (override !== undefined && override.trim() !== '') {
    let parts
    try { parts = splitShellWords(override.trim()) } catch (e) {
      return { ok: false, error: `REMOTE_SSH_TERMINAL: ${e.message}` }
    }
    if (parts.length === 0) return { ok: false, error: 'REMOTE_SSH_TERMINAL is empty' }
    try {
      await spawnDetached(parts[0], [...parts.slice(1), command])
      return { ok: true, terminal: parts[0] }
    } catch (e) {
      return { ok: false, error: `REMOTE_SSH_TERMINAL "${parts[0]}" failed to spawn: ${e.code ?? e.message}` }
    }
  }

  if (process.platform === 'darwin') {
    // Force bash so the command can rely on bash's `read` (the login shell may be zsh).
    const script = `tell application "Terminal" to do script ${JSON.stringify(`bash -lc ${shq(command)}`)}`
    try {
      await spawnDetached('osascript', ['-e', script])
      return { ok: true, terminal: 'Terminal.app' }
    } catch (e) {
      return { ok: false, error: `osascript failed to spawn: ${e.code ?? e.message}` }
    }
  }

  if (process.platform === 'win32') {
    return {
      ok: false,
      error: 'automatic terminal launch is not implemented for Windows — set REMOTE_SSH_TERMINAL to a command that opens a terminal and appends the shell command',
    }
  }

  const tried = []
  for (const term of LINUX_TERMINALS) {
    try {
      await spawnDetached(term.name, term.args(command))
      return { ok: true, terminal: term.name }
    } catch (e) {
      tried.push(`${term.name} (${e.code ?? 'missing'})`)
    }
  }
  return {
    ok: false,
    error: `no terminal emulator found (tried ${tried.join(', ')}). Set REMOTE_SSH_TERMINAL, e.g. REMOTE_SSH_TERMINAL='gnome-terminal -- bash -lc'`,
  }
}

/**
 * Open a temporary terminal that connects `ssh` to `target` for interactive
 * authentication, using the same command-connection options as tool calls.
 * @returns {Promise<{ok: true, terminal: string} | {ok: false, error: string}>}
 */
export async function openConnectTerminal(target) {
  const command = buildConnectCommand(target)
  if (command === undefined) {
    return { ok: false, error: `ControlPersist is disabled for "${target.name}" (set controlPersist > 0 first)`, cleanup: async () => {} }
  }
  // Only the connect command needs the ControlMaster socket directory; the
  // sudo password prompt uses its own private socket and must not fail just
  // because the control directory is unavailable.
  await ensureControlDir()
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-connect-'))
  const exitTmp = join(dir, 'exit.tmp')
  const exitFile = join(dir, 'exit')
  try {
    await chmod(dir, 0o700)
    // A status file, not a log: preserve the terminal's normal SSH interaction
    // without collecting authentication prompts or any user-entered secrets.
    // Publish atomically and trap window-close/interrupt signals so closing the
    // terminal reports promptly instead of waiting out the full connect timeout.
    const monitored = [
      '__remote_ssh_done=0',
      '__remote_ssh_report() {',
      '  if [ "$__remote_ssh_done" = 0 ]; then',
      '    __remote_ssh_done=1',
      `    printf '%s\\n' "$1" > ${shq(exitTmp)} 2>/dev/null && mv -f ${shq(exitTmp)} ${shq(exitFile)} 2>/dev/null || true`,
      '  fi',
      '}',
      "trap '__remote_ssh_report 129; exit 129' HUP",
      "trap '__remote_ssh_report 130; exit 130' INT",
      "trap '__remote_ssh_report 143; exit 143' TERM",
      `bash -c ${shq(command)}`,
      '__remote_ssh_status=$?',
      '__remote_ssh_report "$__remote_ssh_status"',
      'exit "$__remote_ssh_status"',
    ].join('\n')
    const opened = await runInTerminal(monitored)
    if (!opened.ok) await rm(dir, { recursive: true, force: true }).catch(() => {})
    return { ...opened, exitFile, cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => {}) }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
