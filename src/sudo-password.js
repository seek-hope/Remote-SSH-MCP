import { createServer } from 'node:net'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shq } from './ssh.js'
import { runInTerminal } from './terminal.js'
import {
  getCachedSudoPasswordEntry,
  setCachedSudoPassword,
  sudoCacheGeneration,
  sudoCacheKey,
} from './sudocache.js'

const DEFAULT_PROMPT_TIMEOUT_MS = 150_000
const MAX_PASSWORD_BYTES = 8 * 1024
const ASKPASS_CLIENT = 'const net=require("net"),fs=require("fs");const s=net.connect(process.argv[1]);s.on("error",()=>process.exit(1));s.end(fs.readFileSync(0),()=>process.exit(0))'

export function buildSudoPromptScript({ socket, prompt, promptTimeoutSeconds, nodePath = process.execPath }) {
  const askpass = [shq(nodePath), '-e', shq(ASKPASS_CLIENT), shq(socket)].join(' ')
  return [
    'set +x +v',
    'umask 077',
    'unset HISTFILE',
    '__pw_sent=0',
    '__pw_cleanup() {',
    '  stty echo 2>/dev/null || true',
    '  unset pw',
    '  if [ "$__pw_sent" = 0 ]; then',
    '    __pw_sent=1',
    `    printf 'ERR\\n' | ${askpass} 2>/dev/null || true`,
    '  fi',
    '}',
    "trap '__pw_cleanup' EXIT",
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    `printf '%s\\n' ${shq(prompt)} >&2`,
    `if ! IFS= read -r -s -t ${promptTimeoutSeconds} pw; then`,
    `  printf '\\n' >&2`,
    '  __pw_sent=1',
    `  printf 'ERR\\n' | ${askpass}`,
    `  exit 1`,
    `fi`,
    `printf '\\n' >&2`,
    '__pw_sent=1',
    `printf 'OK\\n%s' "$pw" | ${askpass}`,
    `unset pw`,
  ].join('\n')
}

/** Strip control, zero-width and bidi characters from text shown in a terminal. */
function promptText(value, limit) {
  const text = String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u2069\ufeff]/g, '?')
  if (text.length <= limit) return text
  let cut = limit
  const last = text.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return text.slice(0, cut)
}

/** Parse `OK\n<password>` / `ERR\n` from the terminal's socket payload. */
function parsePasswordPayload(outcome) {
  if (!outcome.ok) return outcome
  const { data } = outcome
  try {
    const newline = data.indexOf(0x0a)
    if (newline === -1) return { ok: false, error: 'the terminal did not report a sudo password status' }
    const status = data.subarray(0, newline).toString('latin1')
    const password = data.subarray(newline + 1)
    if (status === 'ERR') return { ok: false, error: 'no sudo password entered' }
    if (status !== 'OK') return { ok: false, error: 'the terminal sent an invalid sudo password response' }
    if (password.length === 0) return { ok: false, error: 'an empty sudo password was entered' }
    return { ok: true, password: Buffer.from(password) }
  } finally {
    // The private copy above is the only survivor; wipe the raw payload.
    data.fill(0)
  }
}

/**
 * Open a terminal, wait for the password over a private Unix socket, and
 * resolve with a private copy. The socket directory is 0700 and removed in
 * every path; the payload is bounded and never written to a file. Never
 * rejects: a filesystem or launcher failure becomes an error result, so one
 * failed shared prompt cannot strand the callers waiting on it.
 * @returns {Promise<{ok: true, password: Buffer} | {ok: false, error: string}>}
 */
async function promptForPassword(target, { promptTimeoutMs, signal }) {
  const abandoned = { ok: false, error: 'the sudo password prompt was abandoned' }
  if (signal?.aborted) return abandoned
  let dir
  let server
  let timer
  let raceLost = false
  const connections = new Set()
  // Register the abort listener before the (possibly slow) terminal launch:
  // addEventListener never fires for an already-aborted signal, and the
  // terminal can outlive the request.
  let resolveAbort
  const aborted = new Promise((resolve) => { resolveAbort = () => resolve(abandoned) })
  const onAbort = () => {
    raceLost = true
    resolveAbort()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    dir = await mkdtemp(join(tmpdir(), 'remote-ssh-sudo-'))
    await chmod(dir, 0o700)
    if (signal?.aborted) return abandoned
    const socketPath = join(dir, 'askpass.sock')
    const seconds = Math.max(1, Math.ceil(promptTimeoutMs / 1000))
    const prompt = sudoPasswordPrompt(target)

    let settlePrompt
    const received = new Promise((resolve) => {
      let settled = false
      settlePrompt = (value) => {
        if (settled) return false
        settled = true
        resolve(value)
        return true
      }
      server = createServer((connection) => {
        if (settled || raceLost) {
          connection.destroy()
          return
        }
        connections.add(connection)
        connection.on('close', () => connections.delete(connection))
        const chunks = []
        let size = 0
        const discard = () => {
          for (const chunk of chunks) chunk.fill(0)
          chunks.length = 0
        }
        connection.on('data', (chunk) => {
          if (settled || raceLost) {
            chunk.fill(0)
            connection.destroy()
            discard()
            return
          }
          size += chunk.length
          if (size > MAX_PASSWORD_BYTES) {
            chunk.fill(0)
            connection.destroy()
            discard()
            settlePrompt({ ok: false, error: 'the terminal sent an oversized sudo password payload' })
            return
          }
          chunks.push(chunk)
        })
        connection.on('end', () => {
          const data = Buffer.concat(chunks)
          discard()
          // A late connection after the timer/abort won must not leave its
          // secret in a dropped Buffer.
          if (raceLost || !settlePrompt({ ok: true, data })) data.fill(0)
        })
        connection.on('close', () => discard())
        connection.on('error', () => {
          discard()
          settlePrompt({ ok: false, error: 'the local sudo password channel failed' })
        })
      })
    })

    try {
      await new Promise((resolve, reject) => {
        const onListening = () => {
          server.off('error', onListenError)
          resolve()
        }
        const onListenError = (error) => {
          server.off('listening', onListening)
          reject(error)
        }
        server.once('listening', onListening)
        server.once('error', onListenError)
        server.listen(socketPath)
      })
    } catch (error) {
      return { ok: false, error: `cannot open the local sudo password socket: ${error.message}` }
    }
    server.on('error', (error) => settlePrompt({ ok: false, error: `cannot open the local sudo password socket: ${error.message}` }))

    // listen() creates the socket 0777 & ~umask; make it owner-only so a
    // restrictive umask cannot leave the same-user client unable to connect.
    // 0700 (not 0600): Darwin requires the execute bit on a socket inode.
    try {
      await chmod(socketPath, 0o700)
    } catch (error) {
      return { ok: false, error: `cannot secure the local sudo password socket: ${error.message}` }
    }
    if (signal?.aborted) return abandoned
    const opened = await Promise.race([
      runInTerminal(buildSudoPromptScript({
        socket: socketPath,
        prompt,
        promptTimeoutSeconds: seconds,
      })),
      aborted,
    ])
    if (opened === abandoned) return abandoned
    if (!opened.ok) return { ok: false, error: `cannot open a terminal for the sudo password: ${opened.error}` }

    // The terminal's `read -t` is rounded up to whole seconds; the extra
    // second lets a last-moment delivery reach the cache for other callers.
    const timed = new Promise((resolve) => {
      timer = setTimeout(() => {
        raceLost = true
        resolve({
          ok: false,
          error: `no sudo password was entered within ${seconds}s`,
        })
      }, Math.max(1, promptTimeoutMs) + 1000)
      timer.unref()
    })
    const outcome = await Promise.race([received, timed, aborted])
    return parsePasswordPayload(outcome)
  } catch (error) {
    return { ok: false, error: `the sudo password prompt failed: ${error?.message ?? error}` }
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    // A rogue local client must not keep the prompt (and its Map entry) alive.
    for (const connection of connections) connection.destroy()
    try { server?.close() } catch { /* already closed */ }
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** In-flight terminal prompts, one per SSH destination. */
const pendingPrompts = new Map() // key -> { promise, controller, waiters }

/** Await a shared prompt; an abort detaches only this caller. */
function waitForPrompt(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.resolve({ ok: false, error: 'aborted' })
  return new Promise((resolve) => {
    const onAbort = () => resolve({ ok: false, error: 'aborted' })
    signal.addEventListener('abort', onAbort, { once: true })
    const finish = (result) => {
      signal.removeEventListener('abort', onAbort)
      resolve(result)
    }
    promise.then(finish, (error) => finish({ ok: false, error: error?.message ?? String(error) }))
  })
}

/**
 * Bound one caller's wait by its own password budget. Each caller of a shared
 * prompt enforces its own deadline, so a short-lived caller never truncates
 * the prompt for a caller with a longer budget.
 */
function withPromptDeadline(promise, promptTimeoutMs) {
  const seconds = Math.max(1, Math.ceil(promptTimeoutMs / 1000))
  let timer
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: `no sudo password was entered within ${seconds}s` }),
        Math.max(1, promptTimeoutMs),
      )
      timer.unref()
    }),
  ]).finally(() => { if (timer) clearTimeout(timer) })
}

/**
 * Resolve a password for `target`: a private copy from the cache, or one
 * entered in a terminal. Concurrent misses on one destination share a single
 * terminal prompt; the winner caches the password, waiters read the cache.
 * The returned Buffer MUST be wiped by the caller.
 */
export async function obtainPassword(target, { ttlMs, promptTimeoutMs, identity, signal, validate }) {
  const key = sudoCacheKey(target)

  // With caching disabled there is nowhere to publish a shared result, so
  // each call prompts on its own. Its internal timer is sized by this caller's
  // budget, so the prompt cannot outlive it by more than the delivery grace.
  if (ttlMs <= 0) {
    // No shared cache is involved, so give this prompt its own controller and
    // abort it when the deadline wins; a password delivered in the grace
    // second is then wiped instead of left in a dropped Buffer.
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener('abort', forwardAbort, { once: true })
    try {
      const outcome = await withPromptDeadline(
        waitForPrompt(promptForPassword(target, { promptTimeoutMs, signal: controller.signal }), signal),
        promptTimeoutMs,
      )
      if (!outcome.ok) return outcome
      if (validate !== undefined) {
        const verdict = await validate(outcome.password, controller.signal)
        if (!verdict.ok) {
          outcome.password.fill(0)
          return { ok: false, error: verdict.error }
        }
      }
      return { ...outcome, source: 'prompt' }
    } finally {
      controller.abort()
      signal?.removeEventListener('abort', forwardAbort)
    }
  }

  // A disabled cache must never satisfy a call, even if an entry from an
  // earlier TTL setting is still present.
  const cached = getCachedSudoPasswordEntry(key, { identity })
  if (cached !== undefined) return { ok: true, password: cached.password, token: cached.token, source: 'cache' }

  // Share a prompt only among callers with the same resolved identity: a
  // caller whose `ssh -G` failed must not join (and then miss) a prompt whose
  // credential is stored for another identity, and two identities must not
  // overwrite each other's cache slot.
  const promptKey = JSON.stringify([key, identity ?? null])
  let entry = pendingPrompts.get(promptKey)
  if (entry === undefined) {
    const controller = new AbortController()
    const generation = sudoCacheGeneration(key)
    entry = { controller, waiters: 0, promise: undefined }
    entry.promise = promptForPassword(target, {
      promptTimeoutMs: DEFAULT_PROMPT_TIMEOUT_MS,
      signal: controller.signal,
    }).then(async (outcome) => {
      if (!outcome.ok) return outcome
      // Verify once, before publishing to the waiters and the cache: a typo
      // then causes exactly one failed authentication, not one per caller.
      if (validate !== undefined) {
        let verdict
        try {
          verdict = await validate(outcome.password, controller.signal)
        } catch (error) {
          verdict = { ok: false, error: error?.message ?? String(error) }
        }
        if (!verdict.ok) {
          outcome.password.fill(0)
          return { ok: false, error: verdict.error }
        }
      }
      // Do not resurrect a credential cleared while the prompt was open
      // (target removed, ssh/port changed, disconnect, shutdown).
      const stored = setCachedSudoPassword(key, outcome.password, ttlMs, Date.now(), generation, identity)
      outcome.password.fill(0)
      return stored ? { ok: true } : { ok: false, error: 'the sudo password cache was cleared while the prompt was open' }
    })
    pendingPrompts.set(promptKey, entry)
    entry.promise.finally(() => {
      if (pendingPrompts.get(promptKey) === entry) pendingPrompts.delete(promptKey)
    }).catch(() => {})
  }

  entry.waiters += 1
  let outcome
  try {
    outcome = await withPromptDeadline(waitForPrompt(entry.promise, signal), promptTimeoutMs)
  } finally {
    entry.waiters -= 1
    // The last caller gave up: stop the prompt instead of leaving a socket
    // server and a Map entry alive until the terminal times out.
    if (entry.waiters === 0 && pendingPrompts.get(promptKey) === entry) {
      pendingPrompts.delete(promptKey)
      entry.controller.abort()
    }
  }
  if (!outcome.ok) return outcome
  const stored = getCachedSudoPasswordEntry(key, { identity })
  if (stored === undefined) {
    return { ok: false, error: `the cached sudo password for "${target.name}" was cleared or rejected before it could be used; retry the call` }
  }
  return { ok: true, password: stored.password, token: stored.token, source: 'prompt' }
}

/**
 * Terminal prompt text: show the target name and the configured destination
 * (with a separate port label so IPv6 is not ambiguous), avoiding a duplicate
 * when the name defaults to the destination.
 */
export function sudoPasswordPrompt(target) {
  // Leave room for the port label so a long destination cannot truncate it.
  const base = promptText(target.ssh, 100)
  const where = target.port !== undefined ? `${base} (port ${target.port})` : base
  return target.name === target.ssh
    ? `sudo password for ${where}: `
    : `sudo password for ${promptText(target.name, 80)} (${where}): `
}
