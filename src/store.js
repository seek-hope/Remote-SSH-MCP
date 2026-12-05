/**
 * store.js — atomic JSON target persistence.
 *
 * Callers read the current file for every operation; mutation ordering and
 * cross-process exclusion live in lock.js and are re-exported here so callers
 * keep a single import site.
 */

import { open, writeFile, rename, rm, readdir, lstat, realpath, chmod } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseTargets } from './target.js'

import { withStoreLock as withFileLock, ensureParentDirs, _lockTestHooks } from './lock.js'

export { _lockTestHooks }

const TMP_PREFIX = '.remote-ssh-targets.'
const TMP_SUFFIX = '.tmp'

/** Canonicalize the parent directory when the store file path itself does not resolve. */
async function canonicalStoreParent(file) {
  try {
    return join(await realpath(dirname(file)), basename(file))
  } catch {
    return file
  }
}

/** Follow symlink chains across file and parent components; absent stores canonicalize an existing parent. */
async function canonicalStore(file) {
  let info
  try {
    info = await lstat(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return canonicalStoreParent(file)
    throw error
  }
  try {
    return await realpath(file)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (info.isSymbolicLink()) {
        throw new Error(`target store ${file} is a symlink to a missing path; refusing to treat it as empty or replace the link`)
      }
      return canonicalStoreParent(file)
    }
    throw error
  }
}

export async function withStoreLock(file, callback, options) {
  return withFileLock(await canonicalStore(file), callback, options)
}

/** A tmp file this old can only be a leftover from a killed writer. */
const STALE_TMP_MS = 5 * 60 * 1000

/**
 * Remove tmp files left by a hard crash between write and rename. Saves are
 * atomic, but a SIGKILL/power loss skips the error cleanup; without a sweep
 * those files accumulate forever. Best effort: never fails a save.
 */
async function sweepStaleTmp(dir) {
  let names
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  const now = Date.now()
  await Promise.all(names
    .filter((name) => name.startsWith(TMP_PREFIX) && name.endsWith(TMP_SUFFIX))
    .map(async (name) => {
      const full = join(dir, name)
      try {
        const { mtimeMs } = await lstat(full)
        if (Math.abs(now - mtimeMs) > STALE_TMP_MS) await rm(full, { force: true })
      } catch { /* raced away or unreadable */ }
    }))
}

/**
 * Persist the target list atomically (tmp + rename).
 * @param {string} file
 * @param {import('./target.js').RemoteTarget[]} targets
 */
export async function saveTargetStore(file, targets) {
  file = await canonicalStore(file)
  const dir = dirname(file)
  await ensureParentDirs(dir)
  await sweepStaleTmp(dir)
  // Unique per call (pid alone would collide across concurrent writers in one
  // process); removed on failure so a crash never leaves a stale tmp behind.
  const tmp = join(dir, `${TMP_PREFIX}${process.pid}.${randomUUID()}${TMP_SUFFIX}`)
  const body = targets.map((t) => ({
    name: t.name,
    ssh: t.ssh,
    ...(t.port !== undefined ? { port: t.port } : {}),
    root: t.root,
    ...(t.controlPersist !== undefined ? { controlPersist: t.controlPersist } : {}),
  }))
  const text = JSON.stringify(body, null, 2) + '\n'
  // Refuse a save that the read path (and every later call) would reject.
  if (Buffer.byteLength(text, 'utf8') > MAX_STORE_BYTES) {
    throw new Error(`target store would exceed the ${MAX_STORE_BYTES}-byte limit; shorten name/ssh/root values`)
  }
  try {
    await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    // writeFile's mode is masked by the process umask; enforce the documented
    // 0600 before publishing the file.
    await chmod(tmp, 0o600)
    await rename(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/**
 * Strictly read the store for MUTATIONS and management lookups: a missing
 * file (ENOENT) means "no targets yet" and yields [], but every other
 * problem — malformed JSON, a non-array body, an invalid target row —
 * THROWS. A corrupt store must be diagnosed and preserved, never silently
 * read as [] (the next mutation would then persist that empty list over the
 * user's targets). Every caller uses this strict reader.
 * @param {string} file
 * @returns {Promise<import('./target.js').RemoteTarget[]>}
 */
const MAX_STORE_BYTES = 8 * 1024 * 1024

/**
 * Read a store file without blocking on/reading a planted FIFO or device.
 * O_NONBLOCK + fstat regular-file check + a bounded read; ENOENT returns
 * undefined (no store yet).
 */
async function readStoreFile(file) {
  file = await canonicalStore(file)
  let handle
  try {
    handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  } catch (e) {
    if (e?.code === 'ENOENT') return undefined
    throw e
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error(`target store ${file} is not a regular file; refusing to read it`)
    if (info.size > MAX_STORE_BYTES) throw new Error(`target store ${file} is too large (limit ${MAX_STORE_BYTES} bytes)`)
    const chunks = []
    let total = 0
    for (;;) {
      const buf = Buffer.alloc(65536)
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > MAX_STORE_BYTES) throw new Error(`target store ${file} is too large (limit ${MAX_STORE_BYTES} bytes)`)
      chunks.push(buf.subarray(0, bytesRead))
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    await handle.close().catch(() => {})
  }
}

export async function readTargetStoreStrict(file) {
  const raw = await readStoreFile(file)
  if (raw === undefined) return [] // no store yet: no targets
  let json
  try {
    // Strip a UTF-8 BOM: editors add one, JSON.parse rejects it, and the store
    // is documented as hand-editable.
    const body = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    json = JSON.parse(body)
  } catch (e) {
    throw new Error(`target store ${file} is not valid JSON (${e.message}); refusing to modify it — fix or remove the file first`)
  }
  const list = json
  if (!Array.isArray(list)) {
    throw new Error(`target store ${file} must be a JSON array of targets; refusing to modify it`)
  }
  try {
    return parseTargets(list)
  } catch (e) {
    throw new Error(`target store ${file} holds an invalid target (${e.message}); refusing to modify it — fix or remove the file first`)
  }
}
