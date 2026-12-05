/**
 * lock.js — cross-process locking for the target store (Node stdlib only).
 *
 * Mutations go through withStoreLock, which is safe across PROCESSES: the
 * lock is the DIRECTORY `<store>.lock` holding an `owner` record (random
 * token + pid). Acquisition builds the lock in a PRIVATE staging directory and
 * publishes it with an atomic `rename`, so the canonical path never exists
 * without a complete owner record; a stalled creator cannot write into a
 * successor's directory (this closed a real race found by the TLA+ model in
 * formal/LockHuskRace.tla). Recovery of a dead holder's lock follows a gate
 * protocol:
 *
 *   - A lock with a valid owner record whose pid is ALIVE is never broken,
 *     no matter how old it is (a wedged holder surfaces as a bounded-wait
 *     timeout instead of a stolen lock).
 *   - A lock with no valid record (a legacy/abandoned husk) is broken only
 *     after a short mtime grace; publish replaces such an empty husk atomically
 *     once aging has made it recoverable.
 *   - Breaking happens under the recovery gate `<store>.lock.recover`, which
 *     follows the same rules as the lock itself: a gate whose recorded pid is
 *     ALIVE is never stolen for age, an ownerless gate (crash between mkdir
 *     and the record write) only after GATE_STALE_MS, a dead recoverer's
 *     gate immediately. Acquirers stay out of an in-flight recovery — they
 *     back off while a live gate exists before creating the lock, and after
 *     creating theirs they wait any gate out and re-confirm their token — so
 *     a recovery verdict can never land on a lock created afterwards. Under
 *     the gate the lock is RE-inspected (so stale recovery can never delete
 *     or move a fresh successor) and a still-stale lock is moved aside by
 *     ATOMIC RENAME to a unique trash name inside the gate; the recursive
 *     cleanup runs on that copy, never on the shared main path, and a
 *     crashed cleanup is swept away with the gate itself.
 *   - Release is token-checked for the lock AND the gate: a holder removes
 *     either only when its own token is still the one on disk.
 *
 * On top of this sits the per-process promise queue that keeps same-process
 * writers ordered.
 */

import { open, writeFile, rename, rm, mkdir, stat, lstat, readdir, chmod } from 'node:fs/promises'
import { constants as fsConstants, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'


/**
 * Per-store-file mutation queue. add/update/remove each do a read-modify-write
 * on the store; serializing them on this queue (keyed by file path) prevents
 * concurrent writers in ONE process from clobbering each other's updates.
 * Cross-process exclusion is layered underneath it in withStoreLock.
 */
const storeQueues = new Map()

// ---------------------------------------------------------------------------
// Cross-process lock (Node stdlib only: atomic mkdir + owner record + gate).
// ---------------------------------------------------------------------------

/** Positive integer from an env var, or the fallback. Test/ops tuning knob. */
function numEnv(name, fallback) {
  const v = Number(process.env[name])
  return Number.isSafeInteger(v) && v > 0 ? v : fallback
}

/**
 * Lock tuning for one withStoreLock call. timeoutMs must cover the longest
 * legal in-lock work: store mutations are short, while the ControlMaster
 * warm-up passes its own 200s budget. graceMs is the mtime grace that
 * protects an empty/in-flight lock create from being broken too early.
 */
function lockOpts(opts = {}) {
  return {
    timeoutMs: opts.timeoutMs ?? numEnv('REMOTE_SSH_LOCK_TIMEOUT_MS', 150_000),
    graceMs: opts.graceMs ?? numEnv('REMOTE_SSH_LOCK_GRACE_MS', 5_000),
    retryMs: opts.retryMs ?? numEnv('REMOTE_SSH_LOCK_RETRY_MS', 50),
    signal: opts.signal,
  }
}

/**
 * Grace for an OWNERLESS recovery gate (a crash between mkdir and the owner
 * write): taken over only once older than this. A gate whose record holds a
 * LIVE pid is never stolen for age at all.
 */
const GATE_STALE_MS = 30_000

const sleep = (ms, signal) => {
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
const lockPathFor = (file) => `${file}.lock`
const gatePathFor = (file) => `${file}.lock.recover`
const ownerPathFor = (lockPath) => join(lockPath, 'owner')

/**
 * Create missing parent directories component-wise with 0700 so a restrictive
 * process umask cannot leave intermediate directories unsearchable. Already
 * existing directories keep their current permissions.
 */
export async function ensureParentDirs(dir) {
  const missing = []
  let existing = dir
  for (;;) {
    try {
      const info = await stat(existing)
      if (!info.isDirectory()) throw new Error(`store parent ${existing} is not a directory`)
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
      // EEXIST may be a dangling symlink or a regular file; stat() surfaces
      // ENOENT/ENOTDIR immediately instead of retrying into a lock timeout.
      const info = await stat(existing)
      if (!info.isDirectory()) throw new Error(`store parent ${existing} is not a directory`)
      continue
    }
    await chmod(existing, 0o700)
  }
}

/**
 * Remove orphaned staging directories left by crashed publishers. A staging
 * directory `<path>.staging.<token>` is private to its token, so anything
 * older than the grace can only belong to a creator that died before the
 * atomic publish — deleting it is safe. Runs best-effort and never throws.
 */
async function cleanStaleStaging(path, graceMs) {
  const dir = dirname(path)
  const prefix = `${basename(path)}.staging.`
  let names
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  const now = Date.now()
  await Promise.all(names.filter((n) => n.startsWith(prefix)).map(async (name) => {
    const full = join(dir, name)
    try {
      const { mtimeMs } = await lstat(full)
      // A staging dir from a clock step back is still an orphan; do not let a
      // future mtime keep it forever.
      if (Math.abs(now - mtimeMs) > graceMs) await rm(full, { recursive: true, force: true }).catch(() => {})
    } catch { /* raced away already */ }
  }))
}

/**
 * Test-only seams for store-lock.test.mjs (deterministic fault/race
 * injection). Never set in production code.
 */
export const _lockTestHooks = {}

/**
 * Liveness probe for a pid. signal 0 sees zombies as alive, so on Linux a
 * Z/X state is treated as dead: a zombie can never release the lock itself.
 */
function pidAlive(pid) {
  // pid 0 signals the caller's own process group; it is never a valid owner.
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
  } catch (e) {
    if (e?.code !== 'EPERM') return false // ESRCH etc.
  }
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const rest = raw.slice(raw.lastIndexOf(')') + 2).trim()
      if (rest[0] === 'Z' || rest[0] === 'X') return false
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ESRCH') {
        // hidepid=2 returns ENOENT for a live, non-traceable process. Re-probe
        // signal 0: only ESRCH proves it died since the first probe.
        try {
          process.kill(pid, 0)
          return true
        } catch (again) {
          return again?.code === 'EPERM'
        }
      }
      // EACCES or another procfs error: keep the conservative verdict.
    }
  }
  return true
}

function ownerRecord(token) {
  return `${JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() })}\n`
}

async function writeOwnerRecord(lockPath, token) {
  const ownerPath = ownerPathFor(lockPath)
  await writeFile(ownerPath, ownerRecord(token), { encoding: 'utf8', mode: 0o600 })
  // writeFile's mode is umask-masked; enforce owner-only read/write.
  await chmod(ownerPath, 0o600)
}

/**
 * Read a lock directory's owner record; undefined when missing, unparsable,
 * or not shaped like one (an empty husk from a crash between mkdir and the
 * owner write, a foreign file, or a plain file left by an older plugin
 * version).
 */
async function readOwnerRecord(lockPath) {
  const ownerPath = ownerPathFor(lockPath)
  let handle
  try {
    // O_NONBLOCK avoids hanging on a FIFO planted at the owner path.
    handle = await open(ownerPath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  } catch (e) {
    // Permanent shape/missing errors mean an ownerless husk; EACCES/EIO/EMFILE
    // are UNKNOWN and callers must not treat the lock as dead.
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENXIO'].includes(e?.code)) return undefined
    throw e
  }
  let raw
  try {
    const info = await handle.stat()
    // FIFO/device/directory/socket, or an implausibly large planted file.
    if (!info.isFile() || info.size > 64 * 1024) return undefined
    // Bound the read even if the file grows after the fstat, and loop because
    // regular-file reads may be short.
    const buf = Buffer.alloc(Math.min(info.size, 64 * 1024) + 1)
    let total = 0
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > 64 * 1024) return undefined
    raw = buf.subarray(0, total).toString('utf8')
  } catch (e) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'ENXIO'].includes(e?.code)) return undefined
    throw e
  } finally {
    await handle.close().catch(() => {})
  }
  try {
    const rec = JSON.parse(raw)
    if (rec && typeof rec.token === 'string' && rec.token.length > 0) return rec
  } catch { /* invalid JSON is an ownerless husk */ }
  return undefined
}

/** Read with a few retries for transient I/O errors; rethrows if still unknown. */
async function readOwnerRecordRetry(lockPath, attempts = 4) {
  let last
  for (let i = 0; i < attempts; i++) {
    try {
      return await readOwnerRecord(lockPath)
    } catch (e) {
      last = e
      await sleep(20)
    }
  }
  throw last
}

/**
 * Judge the existing lock at lockPath:
 *   'gone'   — vanished since we looked; just retry the create.
 *   'held'   — do not touch: either a valid record with a LIVE pid (never
 *              stolen, whatever its age) or no valid record yet but young
 *              enough to be an in-flight create (within graceMs).
 *   'stale'  — safe to recover under the gate: a valid record whose pid is
 *              dead, or no valid record and older than graceMs.
 */
async function judgeLock(lockPath, graceMs) {
  let rec
  try {
    rec = await readOwnerRecord(lockPath)
  } catch {
    // A transient read error proves nothing about liveness: never steal.
    return 'held'
  }
  if (rec !== undefined) {
    return Number.isInteger(rec.pid) && pidAlive(rec.pid) ? 'held' : 'stale'
  }
  let mtimeMs
  try {
    // lstat: a dangling/looping symlink at the canonical path is itself an
    // aged husk and must be recoverable, not "gone" forever.
    ;({ mtimeMs } = await lstat(lockPath))
  } catch {
    return 'gone'
  }
  // An ownerless husk from a future clock (snapshot restore, clock step back)
  // is stale: a legitimate in-flight create is only seconds old.
  const age = Date.now() - mtimeMs
  return age > graceMs || age < -graceMs ? 'stale' : 'held'
}

/**
 * Judge the recovery gate at gatePath: true while a live recoverer may hold
 * it — a valid owner record with a LIVE pid (never stealable, whatever its
 * age), or an ownerless husk that may be a create mid-flight (within the
 * GATE_STALE_MS grace). False for no gate, a dead recoverer's gate, or an
 * ownerless husk past its grace.
 */
async function gateLive(gatePath) {
  let g
  try {
    g = await readOwnerRecord(gatePath)
  } catch {
    return true // unknown: treat as live, never take over
  }
  if (g !== undefined) return Number.isInteger(g.pid) && pidAlive(g.pid)
  try {
    return Math.abs(Date.now() - (await lstat(gatePath)).mtimeMs) <= GATE_STALE_MS
  } catch {
    return false // vanished mid-check
  }
}

/**
 * Take the recovery gate: serializes concurrent recoverers. A gate whose
 * recorded pid is LIVE is never stolen — whatever its age (a wedged
 * recoverer surfaces as the acquirer's bounded-wait timeout instead); a DEAD
 * recoverer's gate is taken over immediately; an ownerless one only after
 * GATE_STALE_MS. Like the lock itself, the gate is built in a private staging
 * directory and published with an atomic rename, so the canonical gate path
 * never exists as an ownerless husk; a takeover renames the stale gate to a
 * unique trash name (atomic: no half-removed gate is ever visible) before
 * publishing ours.
 * @returns {Promise<boolean>} true when WE now hold the gate
 */
async function enterGate(gatePath, token) {
  await cleanStaleStaging(gatePath, GATE_STALE_MS)
  const staging = `${gatePath}.staging.${token}`
  try {
    await mkdir(staging, { mode: 0o700 })
    await chmod(staging, 0o700)
    await writeOwnerRecord(staging, token)
  } catch {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    return false // e.g. EACCES: leave recovery to others
  }
  try {
    if (await gateLive(gatePath)) return false // another live recoverer owns the gate
    try {
      await rename(staging, gatePath)
      return true
    } catch (e) {
      if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM', 'EACCES'].includes(e?.code)) return false
    }
    // The target is non-empty (or a Windows empty-dir refusal): take it over
    // only when it is not live, by moving it aside first.
    if (await gateLive(gatePath)) return false
    const trash = `${gatePath}.${process.pid}.${randomUUID()}.trash`
    try {
      await rename(gatePath, trash)
    } catch {
      return false // another breaker moved/won it; let it proceed
    }
    await rm(trash, { recursive: true, force: true }).catch(() => {})
    try {
      await rename(staging, gatePath)
      return true
    } catch {
      return false // another breaker won the gate; let it proceed
    }
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Release the gate — only when our own token is still the one on disk
 * (never delete a successor's gate).
 */
async function releaseGate(gatePath, token) {
  // Retry transient read/rm errors: a live-pid gate is never taken over.
  // Stay best-effort afterwards so recovery results are not masked.
  for (let i = 0; i < 5; i++) {
    try {
      const g = await readOwnerRecord(gatePath)
      if (g?.token !== token) return // gone or a successor's gate
      await rm(gatePath, { recursive: true, force: true })
      return
    } catch {
      await sleep(20)
    }
  }
}

/**
 * Break a lock already judged stale — under the recovery gate. The gate
 * freezes the lock while we RE-judge it: between the contended inspection
 * and this point an in-flight create may have completed into a valid live
 * lock, which we must leave alone. Only a lock that is still stale under the
 * gate is recovered — by ATOMIC RENAME to a unique trash name inside the
 * gate we hold, so the shared main path never sees a partial removal — and
 * the recursive cleanup runs on that copy off to the side; a crashed cleanup
 * is swept away together with the gate by the next takeover.
 */
async function recoverLock(lockPath, gatePath, token, graceMs) {
  if (!(await enterGate(gatePath, token))) return
  try {
    await _lockTestHooks.onGateEntered?.(lockPath) // test-only race-injection seam
    if (await judgeLock(lockPath, graceMs) === 'stale') {
      const trash = join(gatePath, `victim.${process.pid}.${randomUUID()}`)
      try {
        await rename(lockPath, trash)
      } catch {
        return // vanished since the verdict; nothing to clean
      }
      await rm(trash, { recursive: true, force: true }).catch(() => {})
    }
  } finally {
    await releaseGate(gatePath, token)
  }
}

/**
 * Acquire the cross-process lock: build the lock privately (owner record
 * included) and publish it with an atomic rename, then re-read the owner
 * record and proceed only when our own token is on disk. Acquirers also stay
 * clear of an in-flight recovery: while a live recovery gate exists they do
 * not even attempt the publish (its verdict may predate our owner record),
 * and after a successful publish they wait any gate out and re-confirm their
 * token before trusting the lock. Orphaned staging directories left by
 * crashed publishers are swept once they pass the grace period.
 * @returns {Promise<{ lockPath: string, token: string }>}
 */
async function acquireStoreLock(file, opts) {
  const lockPath = lockPathFor(file)
  const gatePath = gatePathFor(file)
  const token = `${process.pid}.${randomUUID()}`
  const deadline = Date.now() + opts.timeoutMs
  const timedOut = () => new Error(`timed out after ${opts.timeoutMs}ms waiting for the lock ${lockPath} (held by another process)`)
  for (;;) {
    if (opts.signal?.aborted) throw new Error('aborted')
    let created = false
    // A live recovery gate owns the next move on the lock: don't create it,
    // and don't start a competing recovery underneath an in-flight verdict.
    // Dead/aged gates fall through so the recovery below can take them over.
    if (!(await gateLive(gatePath))) {
      const verdict = await judgeLock(lockPath, opts.graceMs)
      if (verdict !== 'held') {
        await cleanStaleStaging(lockPath, opts.graceMs)
        // Build the lock PRIVATELY, owner record included, then publish it with
        // an atomic rename. The canonical path therefore only ever appears with
        // a complete owner record: a creator that stalls between mkdir and the
        // owner write targets its own staging directory, never the shared path,
        // so it can no longer overwrite a successor's lock.
        const staging = `${lockPath}.staging.${token}`
        try {
          await mkdir(staging, { mode: 0o700 })
          await chmod(staging, 0o700)
          try {
            await (_lockTestHooks.writeOwner ?? writeOwnerRecord)(staging, token, lockPath)
            try {
              await rename(staging, lockPath)
              created = true
            } catch (e) {
              // A non-empty or non-directory target means somebody else
              // published first (Windows also reports an existing empty
              // directory); ENOENT means our staging was swept by the cleanup
              // above. Both are contention-ish: retry. Permission and I/O
              // errors are surfaced, not swallowed.
              if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM', 'ENOENT'].includes(e?.code)) throw e
            }
          } finally {
            await rm(staging, { recursive: true, force: true }).catch(() => {})
          }
        } catch (e) {
          // EEXIST on a unique staging name is practically impossible; ENOENT
          // from the private owner write means the cleanup raced this create
          // (retry). Everything else (EACCES, EIO, ...) is surfaced.
          if (!['EEXIST', 'ENOENT'].includes(e?.code)) throw e
        }
      }
      if (created) {
        let rec
        try {
          rec = await readOwnerRecordRetry(lockPath)
        } catch {
          rec = undefined
        }
        if (rec?.token === token) {
          // A gate that appeared around our publish may hold a verdict taken
          // BEFORE our owner record landed; wait it out, then re-confirm our
          // token is still on disk before trusting the lock.
          while (await gateLive(gatePath)) {
            if (opts.signal?.aborted) {
              await releaseStoreLock({ lockPath, token }) // never hold a cancelled caller's lock
              throw new Error('aborted')
            }
            if (Date.now() >= deadline) {
              await releaseStoreLock({ lockPath, token }) // don't leak our own verified lock
              throw timedOut()
            }
            await sleep(opts.retryMs, opts.signal)
          }
          let confirmed
          try {
            confirmed = await readOwnerRecordRetry(lockPath)
          } catch {
            confirmed = undefined
          }
          if (confirmed?.token === token) return { lockPath, token }
        }
        // We published but could not confirm ownership (a transient read error
        // or an overwrite). Do not leave our verified lock behind; the release
        // is token-checked, so a successor's lock is left alone.
        await releaseStoreLock({ lockPath, token })
      } else if (verdict === 'stale') {
        await recoverLock(lockPath, gatePath, token, opts.graceMs)
      }
    }
    if (Date.now() >= deadline) {
      throw timedOut()
    }
    await sleep(opts.retryMs, opts.signal)
  }
}

/**
 * Release the lock — only when our own token is still the one on disk
 * (never delete a successor's lock).
 */
async function releaseStoreLock(handle) {
  if (handle === undefined) return
  // Retry transient read/rm errors: leaving a live-pid lock behind would make
  // every later acquisition wait out its timeout (live owners are never stolen).
  // After the retries stay best-effort: a release failure must not mask the
  // caller's committed result. A persistently unreadable owner needs manual
  // removal of <store>.lock.
  for (let i = 0; i < 5; i++) {
    try {
      const rec = await readOwnerRecord(handle.lockPath)
      if (rec?.token !== handle.token) return // gone or a successor's lock
      await rm(handle.lockPath, { recursive: true, force: true })
      return
    } catch {
      await sleep(20)
    }
  }
}

/**
 * Run `fn` exclusively against `file`. Same-process callers are serialized on
 * a promise queue (cheap, preserves ordering); the queued run then takes the
 * cross-process `<file>.lock` DIRECTORY, so writers in different MCP
 * processes cannot interleave their
 * read-modify-writes either. `fn` MUST re-read the store under the lock —
 * manage-core does, strictly. Resolves/rejects with fn's own result; the lock
 * is always released.
 * @param {string} file
 * @param {() => Promise<T>} fn
 * @param {{ timeoutMs?: number, graceMs?: number, retryMs?: number }} [opts]
 * @returns {Promise<T>}
 * @template T
 */
export function withStoreLock(file, fn, opts) {
  const signal = opts?.signal
  if (signal?.aborted) return Promise.reject(new Error('aborted'))
  const prev = storeQueues.get(file) ?? Promise.resolve()
  let started = false
  let cancelledWhileQueued = false
  let rejectQueued
  const queuedAbort = signal ? new Promise((_, reject) => { rejectQueued = reject }) : undefined
  const onQueuedAbort = () => {
    if (!started) {
      cancelledWhileQueued = true
      rejectQueued(new Error('aborted'))
    }
  }
  signal?.addEventListener('abort', onQueuedAbort, { once: true })

  const run = prev.then(async () => {
    if (cancelledWhileQueued || signal?.aborted) throw new Error('aborted')
    started = true
    signal?.removeEventListener('abort', onQueuedAbort)
    await ensureParentDirs(dirname(file))
    const lockOpts_ = lockOpts(opts)
    const handle = await acquireStoreLock(file, lockOpts_)
    try {
      if (signal?.aborted) throw new Error('aborted')
      return await fn()
    } finally {
      await releaseStoreLock(handle)
    }
  })
  const tail = run.then(() => {}, () => {}) // never rejects; keep the queue alive
  storeQueues.set(file, tail)
  tail.then(() => { if (storeQueues.get(file) === tail) storeQueues.delete(file) })
  if (!queuedAbort) return run
  const race = Promise.race([run, queuedAbort])
  // Avoid unhandled rejection if `run` fails after `queuedAbort` already won.
  run.catch(() => {})
  return race.finally(() => {
    signal.removeEventListener('abort', onQueuedAbort)
  })
}
