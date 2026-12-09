/** Strict, bounded, read-only target configuration access. */
import { open, lstat, realpath } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { parseTargets } from './targets.js'

const MAX_STORE_BYTES = 8 * 1024 * 1024

async function canonicalStoreParent(file) {
  try {
    return join(await realpath(dirname(file)), basename(file))
  } catch {
    return file
  }
}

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
        throw new Error(`target store ${file} is a symlink to a missing path; refusing to treat it as empty`)
      }
      return canonicalStoreParent(file)
    }
    throw error
  }
}

async function readStoreFile(file) {
  file = await canonicalStore(file)
  let handle
  try {
    handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error(`target store ${file} is not a regular file; refusing to read it`)
    if (info.size > MAX_STORE_BYTES) throw new Error(`target store ${file} is too large (limit ${MAX_STORE_BYTES} bytes)`)
    const chunks = []
    let total = 0
    for (;;) {
      const chunk = Buffer.alloc(65536)
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > MAX_STORE_BYTES) throw new Error(`target store ${file} is too large (limit ${MAX_STORE_BYTES} bytes)`)
      chunks.push(chunk.subarray(0, bytesRead))
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    } catch {
      throw new Error(`target store ${file} is not valid UTF-8; save the configuration as UTF-8 first`)
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

export async function readTargetStoreStrict(file, parser = parseTargets) {
  const raw = await readStoreFile(file)
  if (raw === undefined) return []
  let json
  try {
    json = JSON.parse(raw)
  } catch (error) {
    throw new Error(`target store ${file} is not valid JSON (${error.message}); fix the configuration first`)
  }
  if (!Array.isArray(json)) throw new Error(`target store ${file} must be a JSON array of targets`)
  try {
    return parser(json)
  } catch (error) {
    throw new Error(`target store ${file} holds an invalid target (${error.message}); fix the configuration first`)
  }
}
