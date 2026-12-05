/**
 * store-lock.test.mjs — cross-process behavior of the target-store lock
 * (lock DIRECTORY + recovery gate protocol):
 *   - child-process RMW stress: 5 processes x 12 mutations = 60 locked
 *     read-modify-writes, none lost;
 *   - the required recovery properties: a live valid pid is NEVER stolen for
 *     age alone; an invalid/empty lock is broken only after the mtime grace;
 *     stale recovery cannot delete/move a fresh successor; an owner-write
 *     failure cleans its lock; release is token-checked;
 *   - dead-pid / corrupt / old-format locks are recovered, a live foreign
 *     lock times out intact, and the lock is released in finally;
 *   - the recovery gate obeys the same rules: a live recorded pid is never
 *     stolen for age, an ownerless gate gets its grace, a dead recoverer's
 *     gate is taken over, gate release is token-checked, acquirers back off
 *     before / wait after creating the lock, and stale recovery moves the
 *     lock aside by rename-to-trash (no residue on the shared path).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, mkdir, utimes, rm, readdir, readFile, stat, chmod, symlink, lutimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withStoreLock, readTargetStoreStrict as readTargetStore, saveTargetStore, _lockTestHooks } from '../src/store.js'
import { manageTargets } from '../src/manage.js'
import { installFakeSsh, installLocalSsh } from './helpers.mjs'

const STORE_URL = new URL('../src/store.js', import.meta.url).href
const OWNER = 'owner'

/** A pid that is guaranteed dead: start a child that exits immediately. */
async function deadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
    child.on('exit', () => resolve(child.pid))
    child.on('error', reject)
  })
}

/** Spawn a live foreign process and a kill() cleanup for it. */
function liveForeignProcess() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'])
  return { pid: child.pid, kill: () => new Promise((resolve) => { child.on('exit', resolve); child.kill('SIGKILL') }) }
}

/** Seed a lock DIRECTORY whose owner record belongs to `record`. */
async function seedLock(file, record, { empty = false, ageMs = 0 } = {}) {
  const lockPath = `${file}.lock`
  await mkdir(lockPath, { recursive: true })
  if (!empty) await writeFile(join(lockPath, OWNER), `${JSON.stringify(record)}\n`, 'utf8')
  if (ageMs > 0) {
    const past = new Date(Date.now() - ageMs)
    await utimes(lockPath, past, past)
  }
  return lockPath
}

async function readOwner(lockPath) {
  return JSON.parse(await readFile(join(lockPath, OWNER), 'utf8'))
}

/** Seed a recovery-gate DIRECTORY whose owner record belongs to `record`. */
async function seedGate(file, record, { empty = false, ageMs = 0 } = {}) {
  const gatePath = `${file}.lock.recover`
  await mkdir(gatePath, { recursive: true })
  if (!empty) await writeFile(join(gatePath, OWNER), `${JSON.stringify(record)}\n`, 'utf8')
  if (ageMs > 0) {
    const past = new Date(Date.now() - ageMs)
    await utimes(gatePath, past, past)
  }
  return gatePath
}

/** Leftover lock/gate/staging/trash artifacts in a store dir. */
async function lockArtifacts(dir) {
  return (await readdir(dir)).filter((n) => n.endsWith('.lock') || n.endsWith('.recover')
    || n.includes('.staging.') || n.includes('.trash'))
}

/**
 * Run one worker process that performs `count` locked read-modify-write adds,
 * each re-reading under the lock with a random delay inside the critical
 * section to maximize interleaving pressure.
 */
function spawnWorker(file, id, count) {
  const worker = `
import { withStoreLock, readTargetStoreStrict as readTargetStore, saveTargetStore } from ${JSON.stringify(STORE_URL)}
const [file, id, count] = process.argv.slice(2)
for (let i = 0; i < Number(count); i++) {
  await withStoreLock(file, async () => {
    const cur = await readTargetStore(file)
    await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 15)))
    cur.push({ name: 'w' + id + '-' + i, ssh: 'host' + id, root: '/r' })
    await saveTargetStore(file, cur)
  }, { timeoutMs: 20000, graceMs: 1000, retryMs: 5 })
}
process.stdout.write('ok')
`
  return new Promise((resolve, reject) => {
    // `node -e <script>` puts extra args at argv[1..]; the leading placeholder
    // keeps file/id/count aligned at argv.slice(2) across node versions.
    const child = spawn(process.execPath, ['-e', worker, 'placeholder', file, String(id), String(count)])
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('exit', (code) => code === 0 ? resolve(out) : reject(new Error(`worker ${id} exited ${code}: ${err}`)))
  })
}

test('withStoreLock serializes read-modify-write across CHILD PROCESSES: 60 mutations, none lost', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-xproc-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  // 5 processes x 12 mutations each (>= 50 total); every mutation re-reads
  // under the lock, with randomized in-lock delays to force interleaving.
  await Promise.all(Array.from({ length: 5 }, (_, w) => spawnWorker(file, w, 12)))
  const final = await readTargetStore(file)
  assert.equal(final.length, 60, `expected 60 targets, got ${final.length}`)
  assert.equal(new Set(final.map((t) => t.name)).size, 60, 'every mutation must survive')
  assert.deepEqual(await lockArtifacts(dir), [], 'no lock/gate artifacts left behind')
  await rm(dir, { recursive: true, force: true })
})

test('a burst of concurrent in-process acquirers keeps every critical section atomic', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-burst-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  let counter = 0
  const delay = (ms) => new Promise((r) => setTimeout(r, ms))
  await Promise.all(Array.from({ length: 12 }, () =>
    withStoreLock(file, async () => {
      const cur = await readTargetStore(file)
      const seen = cur.length
      await delay(Math.random() * 5)
      cur.push({ name: `t${seen}`, ssh: 'h', root: '/r' }) // name derived from the read: duplicates prove a lost update
      await saveTargetStore(file, cur)
      counter++
    }, { graceMs: 1000 }),
  ))
  assert.equal(counter, 12)
  const final = await readTargetStore(file)
  assert.equal(final.length, 12)
  assert.equal(new Set(final.map((t) => t.name)).size, 12, 'no lost update under concurrency')
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('a lock whose owner pid is DEAD is recovered instead of blocking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-dead-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const ghost = await deadPid()
  await seedLock(file, { token: 'ghost.was-here', pid: ghost, at: new Date().toISOString() })
  const t0 = Date.now()
  await withStoreLock(file, async () => {
    const cur = await readTargetStore(file)
    cur.push({ name: 'recovered', ssh: 'h', root: '/r' })
    await saveTargetStore(file, cur)
  }, { timeoutMs: 5000, graceMs: 60_000, retryMs: 5 })
  assert.ok(Date.now() - t0 < 4000, 'dead-owner lock must be recovered quickly')
  assert.equal((await readTargetStore(file)).length, 1)
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('a lock with a LIVE valid pid is NEVER stolen for age alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-livepid-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const foreign = liveForeignProcess()
  try {
    const lockPath = await seedLock(
      file,
      { token: 'wedged.holder', pid: foreign.pid, at: '2020-01-01T00:00:00Z' },
      { ageMs: 10 * 60_000 }, // mtime far older than any grace: age must not matter
    )
    await assert.rejects(
      () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 400, graceMs: 100, retryMs: 25 }),
      /timed out.*waiting for the lock /,
    )
    // The live holder's owner record was never touched by our failed acquisition.
    const rec = await readOwner(lockPath)
    assert.equal(rec.token, 'wedged.holder')
    assert.equal(rec.pid, foreign.pid)
  } finally {
    await foreign.kill()
  }
  await rm(dir, { recursive: true, force: true })
})

test('an EMPTY/invalid lock is only broken after the mtime grace (in-flight creates are safe)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-grace-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  // Fresh empty lock dir = a create that is mid-flight (mkdir done, owner
  // write pending): within the grace it must NOT be broken.
  const lockPath = await seedLock(file, {}, { empty: true })
  await assert.rejects(
    () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 400, graceMs: 60_000, retryMs: 25 }),
    /timed out.*waiting for the lock /,
  )
  await assert.rejects(() => readFile(join(lockPath, OWNER), 'utf8'), /ENOENT/, 'fresh empty lock left untouched (still empty)')
  // Once the same empty lock ages past the grace, it is recovered.
  const past = new Date(Date.now() - 10_000)
  await utimes(lockPath, past, past)
  await withStoreLock(file, async () => {}, { timeoutMs: 5000, graceMs: 1000, retryMs: 5 })
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('a CORRUPT (unparsable) owner record is recovered once past the grace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-corrupt-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const lockPath = `${file}.lock`
  await mkdir(lockPath)
  await writeFile(join(lockPath, OWNER), 'not json at all', 'utf8')
  const past = new Date(Date.now() - 10_000)
  await utimes(lockPath, past, past)
  await withStoreLock(file, async () => {}, { timeoutMs: 5000, graceMs: 1000, retryMs: 5 })
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('a stale recovery cannot delete or move a FRESH SUCCESSOR lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-successor-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const lockPath = `${file}.lock`
  const ghost = await deadPid()
  await seedLock(file, { token: 'ghost.stale', pid: ghost }, { ageMs: 60_000 })
  const foreign = liveForeignProcess()
  try {
    // While the recoverer is under its gate (lock judged stale, break
    // imminent), a fresh successor acquires the lock. The gate protocol must
    // re-judge and back off instead of removing the successor.
    let swapped = false
    _lockTestHooks.onGateEntered = async () => {
      if (swapped) return
      swapped = true
      await writeFile(join(lockPath, OWNER), `${JSON.stringify({ token: 'successor.fresh', pid: foreign.pid, at: new Date().toISOString() })}\n`, 'utf8')
    }
    try {
      await assert.rejects(
        () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 600, graceMs: 100, retryMs: 25 }),
        /timed out.*waiting for the lock /,
        'the contender must wait on the fresh successor, not steal it',
      )
    } finally {
      delete _lockTestHooks.onGateEntered
    }
    assert.ok(swapped, 'the recovery gate must have been entered')
    const rec = await readOwner(lockPath)
    assert.equal(rec.token, 'successor.fresh', 'the fresh successor lock must be intact')
    assert.equal(rec.pid, foreign.pid)
    assert.deepEqual((await lockArtifacts(dir)).filter((n) => n.endsWith('.recover')), [], 'gate released')
  } finally {
    await foreign.kill()
    await rm(lockPath, { recursive: true, force: true }).catch(() => {})
  }
  // Control: the same stale lock without a successor is recovered normally.
  await withStoreLock(file, async () => {}, { timeoutMs: 5000, graceMs: 1000, retryMs: 5 })
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('an owner-write failure cleans its lock and surfaces the error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-ownwrite-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  _lockTestHooks.writeOwner = async () => {
    const e = new Error('injected EIO')
    e.code = 'EIO'
    throw e
  }
  try {
    await assert.rejects(
      () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 2000, graceMs: 500, retryMs: 5 }),
      /injected EIO/,
    )
  } finally {
    delete _lockTestHooks.writeOwner
  }
  assert.deepEqual(await lockArtifacts(dir), [], 'the empty lock husk must be cleaned up')
  // And the next acquisition works normally.
  const value = await withStoreLock(file, async () => 42, { timeoutMs: 5000, graceMs: 500, retryMs: 5 })
  assert.equal(value, 42)
  await rm(dir, { recursive: true, force: true })
})

test('release is token-checked: a successor owner record survives our release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-release-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const lockPath = `${file}.lock`
  await withStoreLock(file, async () => {
    // Simulate a successor having taken over the (directory) lock while we
    // held it: our token is no longer the one on disk.
    await writeFile(join(lockPath, OWNER), `${JSON.stringify({ token: 'successor.token', pid: process.pid, at: new Date().toISOString() })}\n`, 'utf8')
  }, { timeoutMs: 5000, graceMs: 60_000, retryMs: 5 })
  const rec = await readOwner(lockPath)
  assert.equal(rec.token, 'successor.token', 'release must not delete a lock it no longer owns')
  await rm(lockPath, { recursive: true, force: true })
  await rm(dir, { recursive: true, force: true })
})

test('a LIVE foreign lock times out (bounded wait), stays intact, and works again after release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-live-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const foreign = liveForeignProcess()
  try {
    const lockPath = await seedLock(file, { token: 'foreign.holder', pid: foreign.pid, at: new Date().toISOString() })
    await assert.rejects(
      () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 300, graceMs: 60_000, retryMs: 25 }),
      /timed out.*waiting for the lock /,
    )
    // The live holder's lock was never destroyed by our failed acquisition.
    const rec = await readOwner(lockPath)
    assert.equal(rec.token, 'foreign.holder')
  } finally {
    await foreign.kill()
  }
  // Once the foreign lock is gone, acquisition works again.
  await withStoreLock(file, async () => {}, { timeoutMs: 5000, graceMs: 60_000, retryMs: 5 })
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('a plain-file lock from an older plugin version is recovered (self-heal)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-oldfmt-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const lockPath = `${file}.lock`
  await writeFile(lockPath, `${JSON.stringify({ owner: 'old.format', pid: 1, at: '2020-01-01T00:00:00Z' })}\n`, 'utf8')
  const past = new Date(Date.now() - 10_000)
  await utimes(lockPath, past, past)
  await withStoreLock(file, async () => {}, { timeoutMs: 5000, graceMs: 1000, retryMs: 5 })
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('the lock is released in finally even when fn throws or times out waiting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-finally-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  await assert.rejects(
    () => withStoreLock(file, async () => { throw new Error('boom') }, { timeoutMs: 5000, graceMs: 1000, retryMs: 5 }),
    /boom/,
  )
  assert.deepEqual(await lockArtifacts(dir), [], 'lock removed after fn throws')
  // And the next acquisition is not blocked by the leaked lock.
  const value = await withStoreLock(file, async () => 42, { timeoutMs: 5000, graceMs: 1000, retryMs: 5 })
  assert.equal(value, 42)
  await rm(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Recovery-gate protocol: the gate obeys the same rules as the lock itself.
// ---------------------------------------------------------------------------

test('a recovery GATE whose recorded pid is LIVE is never stolen for age alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gatelive-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const ghost = await deadPid()
  const lockPath = await seedLock(file, { token: 'ghost.stale', pid: ghost }, { ageMs: 60_000 })
  const foreign = liveForeignProcess()
  try {
    const gatePath = await seedGate(
      file,
      { token: 'wedged.recoverer', pid: foreign.pid },
      { ageMs: 10 * 60_000 }, // far older than GATE_STALE_MS: age must not matter
    )
    await assert.rejects(
      () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 400, graceMs: 100, retryMs: 25 }),
      /timed out.*waiting for the lock /,
    )
    const rec = await readOwner(gatePath)
    assert.equal(rec.token, 'wedged.recoverer', 'the live recoverer\'s gate was never touched')
    assert.equal(rec.pid, foreign.pid)
    const lockRec = await readOwner(lockPath)
    assert.equal(lockRec.token, 'ghost.stale', 'no recovery ran under someone else\'s live gate')
  } finally {
    await foreign.kill()
  }
  await rm(dir, { recursive: true, force: true })
})

test('an OWNERLESS recovery gate gets its grace; once aged it is taken over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gategrace-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const ghost = await deadPid()
  await seedLock(file, { token: 'ghost.stale', pid: ghost }, { ageMs: 60_000 })
  // Fresh empty gate dir = a recoverer that crashed between mkdir and the
  // owner write (or is mid-write): within the grace it must NOT be stolen.
  const gatePath = await seedGate(file, {}, { empty: true })
  await assert.rejects(
    () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 400, graceMs: 100, retryMs: 25 }),
    /timed out.*waiting for the lock /,
  )
  await assert.rejects(() => readFile(join(gatePath, OWNER), 'utf8'), /ENOENT/, 'fresh ownerless gate left untouched')
  // Once it ages past GATE_STALE_MS, it is taken over and the stale lock
  // behind it is recovered normally — no artifacts, no trash residue.
  const past = new Date(Date.now() - 10 * 60_000)
  await utimes(gatePath, past, past)
  await withStoreLock(file, async () => {}, { timeoutMs: 5000, graceMs: 1000, retryMs: 5 })
  assert.deepEqual(await lockArtifacts(dir), [])
  await rm(dir, { recursive: true, force: true })
})

test('a recovery GATE with a DEAD owner is taken over immediately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gatedead-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const ghost = await deadPid()
  await seedLock(file, { token: 'ghost.stale', pid: ghost }, { ageMs: 60_000 })
  await seedGate(file, { token: 'dead.recoverer', pid: ghost })
  const t0 = Date.now()
  await withStoreLock(file, async () => {
    const cur = await readTargetStore(file)
    cur.push({ name: 'recovered', ssh: 'h', root: '/r' })
    await saveTargetStore(file, cur)
  }, { timeoutMs: 5000, graceMs: 60_000, retryMs: 5 })
  assert.ok(Date.now() - t0 < 4000, 'a dead recoverer\'s gate must not block')
  assert.equal((await readTargetStore(file)).length, 1)
  assert.deepEqual(await lockArtifacts(dir), [], 'gate + lock cleaned up, no trash residue')
  await rm(dir, { recursive: true, force: true })
})

test('GATE release is token-checked: a foreign gate survives our recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gatetoken-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const ghost = await deadPid()
  const lockPath = await seedLock(file, { token: 'ghost.stale', pid: ghost }, { ageMs: 60_000 })
  const gatePath = `${file}.lock.recover`
  _lockTestHooks.onGateEntered = async () => {
    // Simulate another breaker having taken the gate over while we worked:
    // the record on disk is no longer ours.
    await writeFile(join(gatePath, OWNER), `${JSON.stringify({ token: 'foreign.recoverer', pid: process.pid })}\n`, 'utf8')
  }
  try {
    await assert.rejects(
      () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 600, graceMs: 100, retryMs: 25 }),
      /timed out.*waiting for the lock /,
      'the contender must back off behind the live foreign gate',
    )
  } finally {
    delete _lockTestHooks.onGateEntered
  }
  const rec = await readOwner(gatePath)
  assert.equal(rec.token, 'foreign.recoverer', 'release must not delete a gate it no longer owns')
  await assert.rejects(() => readOwner(lockPath), /ENOENT/, 'the genuinely stale lock was still recovered')
  await rm(gatePath, { recursive: true, force: true })
  await rm(dir, { recursive: true, force: true })
})

test('an acquirer backs off BEFORE creating the lock while a live gate stands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gatepre-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const foreign = liveForeignProcess()
  try {
    // No main lock exists at all — only a live recovery gate. Creating the
    // lock underneath an in-flight verdict could get it renamed away after
    // the fact, so the acquirer must wait instead of creating.
    await seedGate(file, { token: 'busy.recoverer', pid: foreign.pid })
    await assert.rejects(
      () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 400, graceMs: 100, retryMs: 25 }),
      /timed out.*waiting for the lock /,
    )
    const names = await readdir(dir)
    assert.ok(!names.includes('targets.json.lock'), 'no lock was created under a live recovery gate')
    const rec = await readOwner(`${file}.lock.recover`)
    assert.equal(rec.token, 'busy.recoverer', 'the gate was never touched either')
  } finally {
    await foreign.kill()
  }
  await rm(dir, { recursive: true, force: true })
})

test('an acquirer waits out a gate that appears around its create, then confirms its token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gatepost-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  let armed = false
  _lockTestHooks.writeOwner = async (staging, token, lockPath) => {
    if (armed) return
    armed = true
    // The real owner write (into our private staging dir), then a recovery
    // gate springs up at the canonical path right after our record lands but
    // before the acquirer can trust the published lock.
    await writeFile(join(staging, OWNER), `${JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() })}\n`, 'utf8')
    const gatePath = `${lockPath}.recover`
    await mkdir(gatePath)
    await writeFile(join(gatePath, OWNER), `${JSON.stringify({ token: 'slow.recoverer', pid: process.pid })}\n`, 'utf8')
    setTimeout(() => { rm(gatePath, { recursive: true, force: true }).catch(() => {}) }, 60)
  }
  try {
    const value = await withStoreLock(file, async () => 'ran', { timeoutMs: 5000, graceMs: 1000, retryMs: 10 })
    assert.equal(value, 'ran', 'acquisition succeeded once the transient gate cleared and the token re-checked')
    assert.ok(armed, 'the create actually went through the instrumented owner write')
  } finally {
    delete _lockTestHooks.writeOwner
  }
  assert.deepEqual(await lockArtifacts(dir), [], 'released cleanly afterwards')
  await rm(dir, { recursive: true, force: true })
})

test('a WEDGED live gate bounds even a verified acquisition (own verified lock given up)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gatewedge-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  let armed = false
  _lockTestHooks.writeOwner = async (staging, token, lockPath) => {
    if (armed) return
    armed = true
    await writeFile(join(staging, OWNER), `${JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() })}\n`, 'utf8')
    // A gate whose holder never finishes: the bounded wait must win.
    const gatePath = `${lockPath}.recover`
    await mkdir(gatePath)
    await writeFile(join(gatePath, OWNER), `${JSON.stringify({ token: 'wedged.recoverer', pid: process.pid })}\n`, 'utf8')
  }
  try {
    await assert.rejects(
      () => withStoreLock(file, async () => assert.fail('must not run'), { timeoutMs: 500, graceMs: 1000, retryMs: 20 }),
      /timed out.*waiting for the lock /,
    )
  } finally {
    delete _lockTestHooks.writeOwner
  }
  const names = await readdir(dir)
  assert.ok(!names.includes('targets.json.lock'), 'our own verified lock was released on the way out, not leaked')
  await rm(`${file}.lock.recover`, { recursive: true, force: true })
  await rm(dir, { recursive: true, force: true })
})

test('an orphaned lock-staging directory older than the grace is swept during acquisition', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-stalestage-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const stale = `${file}.lock.staging.dead.token`
  await mkdir(stale)
  const past = new Date(Date.now() - 60_000)
  await utimes(stale, past, past)
  const value = await withStoreLock(file, async () => 'ran', { timeoutMs: 5000, graceMs: 1000, retryMs: 10 })
  assert.equal(value, 'ran')
  assert.ok(!(await readdir(dir)).includes('targets.json.lock.staging.dead.token'), 'aged staging dir was swept')
  // A fresh staging dir may belong to a live creator and is left alone.
  const fresh = `${file}.lock.staging.fresh.token`
  await mkdir(fresh)
  await withStoreLock(file, async () => {}, { timeoutMs: 5000, graceMs: 1000, retryMs: 10 })
  assert.ok((await readdir(dir)).includes('targets.json.lock.staging.fresh.token'), 'fresh staging dir is left alone')
  await rm(dir, { recursive: true, force: true })
})

test('an orphaned gate-staging directory older than the grace is swept during recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-gatestage-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  const ghost = await deadPid()
  await seedLock(file, { token: 'ghost.stale', pid: ghost }, { ageMs: 60_000 })
  const stale = `${file}.lock.recover.staging.dead.token`
  await mkdir(stale)
  const past = new Date(Date.now() - 60_000)
  await utimes(stale, past, past)
  const value = await withStoreLock(file, async () => 'ran', { timeoutMs: 5000, graceMs: 1000, retryMs: 10 })
  assert.equal(value, 'ran')
  assert.ok(!(await readdir(dir)).includes('targets.json.lock.recover.staging.dead.token'), 'aged gate-staging dir was swept')
  await rm(dir, { recursive: true, force: true })
})

test('a target store with a UTF-8 BOM is accepted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-bom-'))
  const file = join(dir, 'targets.json')
  try {
    await writeFile(file, '\uFEFF[{"name":"h","ssh":"h","root":"/"}]\n')
    const targets = await readTargetStore(file)
    assert.equal(targets.length, 1)
    assert.equal(targets[0].name, 'h')
    await saveTargetStore(file, targets)
    assert.equal((await readTargetStore(file))[0].ssh, 'h')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the target store is 0600 even under a restrictive umask', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-mode-'))
  const file = join(dir, 'targets.json')
  const previous = process.umask(0o777)
  try {
    await saveTargetStore(file, [])
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  } finally {
    process.umask(previous)
    await rm(dir, { recursive: true, force: true })
  }
})

test('update compares normalized destinations for the port override', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-manage-port-'))
  const file = join(dir, 'targets.json')
  const fake = await installLocalSsh()
  try {
    await saveTargetStore(file, [{ name: 'v6', ssh: 'user@::1', port: 2222, root: '/', controlPersist: 0 }])
    await manageTargets({ action: 'update', target: 'v6', ssh: 'user@[::1]' }, file)
    let [target] = await readTargetStore(file)
    assert.equal(target.ssh, 'user@::1')
    assert.equal(target.port, 2222, 'repeating the same bracketed destination keeps the port')

    await manageTargets({ action: 'update', target: 'v6', ssh: 'other-host' }, file)
    ;[target] = await readTargetStore(file)
    assert.equal(target.port, undefined, 'a real ssh change clears the old port override')

    await saveTargetStore(file, [{ name: 'v6', ssh: 'user@::1', port: 2222, root: '/', controlPersist: 0 }])
    await manageTargets({ action: 'update', target: 'v6', ssh: 'user@[::1]:2200' }, file)
    ;[target] = await readTargetStore(file)
    assert.equal(target.ssh, 'user@::1')
    assert.equal(target.port, 2200, 'an inline port replaces the stored override')

    await manageTargets({ action: 'update', target: 'v6', ssh: 'user@[::1]:2300', port: null }, file)
    ;[target] = await readTargetStore(file)
    assert.equal(target.ssh, 'user@::1')
    assert.equal(target.port, 2300, 'an inline port wins over port:null in the same update')
  } finally {
    await fake.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a zombie lock owner is treated as dead and recovered', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-zombie-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  const py = spawn('python3', ['-c', 'import os,time; p=os.fork()\nif p==0: os._exit(0)\nprint(p, flush=True); time.sleep(30)'])
  try {
    let pid
    await new Promise((resolve, reject) => {
      let buf = ''
      py.stdout.on('data', (chunk) => {
        buf += chunk
        const match = /^(\d+)\n/.exec(buf)
        if (match) { pid = Number(match[1]); resolve() }
      })
      py.on('error', reject)
    })
    let zombie = false
    for (let i = 0; i < 200 && !zombie; i++) {
      try {
        const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
        if (raw.slice(raw.lastIndexOf(')') + 2).trim()[0] === 'Z') zombie = true
        else await new Promise((resolve) => setTimeout(resolve, 10))
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    assert.equal(zombie, true, 'the helper child is a zombie')
    await mkdir(lock)
    await writeFile(join(lock, 'owner'), JSON.stringify({ token: 'zombie-token', pid, at: new Date().toISOString() }))
    const started = Date.now()
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
    assert.ok(Date.now() - started < 2500, `the lock was recovered without waiting for the timeout (${Date.now() - started}ms)`)
  } finally {
    py.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})

test('an unreadable live lock owner is never treated as stale', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-unreadable-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  const owner = join(lock, 'owner')
  try {
    await mkdir(lock)
    await writeFile(owner, JSON.stringify({ token: 'live', pid: process.pid, at: new Date().toISOString() }))
    await chmod(owner, 0)
    await assert.rejects(readFile(owner, 'utf8'), /EACCES/, 'the owner record is actually unreadable')
    const old = new Date(Date.now() - 60_000)
    await utimes(lock, old, old)
    await assert.rejects(
      withStoreLock(file, async () => 'x', { timeoutMs: 300, graceMs: 1000, retryMs: 10 }),
      /timed out/,
    )
    await chmod(owner, 0o644)
    const rec = JSON.parse(await readFile(owner, 'utf8'))
    assert.equal(rec.token, 'live', 'the live owner was not moved aside')
  } finally {
    await chmod(owner, 0o644).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('a directory at the owner path is recovered as an ownerless husk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-dir-owner-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  try {
    await mkdir(join(lock, 'owner'), { recursive: true })
    const old = new Date(Date.now() - 60_000)
    await utimes(lock, old, old)
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a FIFO at the owner path is recovered without blocking', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-fifo-owner-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  try {
    await mkdir(lock)
    assert.equal(spawnSync('mkfifo', [join(lock, 'owner')]).status, 0)
    const old = new Date(Date.now() - 60_000)
    await utimes(lock, old, old)
    const started = Date.now()
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
    assert.ok(Date.now() - started < 2500)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a transient release read error is retried and the lock is removed', { skip: process.getuid?.() === 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-release-retry-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  const owner = join(lock, 'owner')
  try {
    const result = await withStoreLock(file, async () => {
      await chmod(owner, 0)
      setTimeout(() => { chmod(owner, 0o644).catch(() => {}) }, 10)
      return 'ok'
    }, { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
    await assert.rejects(stat(lock), /ENOENT/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an oversized owner record is treated as an ownerless husk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-huge-owner-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  try {
    await mkdir(lock)
    // A VALID live record padded past 64 KiB: only the size cap makes it
    // recoverable (uncapped it would be held by this process).
    await writeFile(join(lock, 'owner'), JSON.stringify({
      token: 'x', pid: process.pid, at: new Date().toISOString(), padding: 'x'.repeat(100_000),
    }))
    const old = new Date(Date.now() - 60_000)
    await utimes(lock, old, old)
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a persistent release read error does not mask a committed result', { skip: process.platform !== 'linux' || process.getuid?.() === 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-release-mask-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  const owner = join(lock, 'owner')
  try {
    const result = await withStoreLock(file, async () => {
      await chmod(owner, 0)
      return 'ok'
    }, { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok', 'a release failure must not mask the committed result')
    await stat(lock) // the unreadable live lock remains for manual cleanup
    await chmod(owner, 0o644)
  } finally {
    await chmod(owner, 0o644).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('lock creation is independent of a restrictive umask', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-umask-'))
  const file = join(dir, 'targets.json')
  const previous = process.umask(0o777)
  try {
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
    await assert.rejects(stat(`${file}.lock`), /ENOENT/)
  } finally {
    process.umask(previous)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a FIFO target store is rejected without blocking', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-fifo-read-'))
  const file = join(dir, 'targets.json')
  try {
    assert.equal(spawnSync('mkfifo', [file]).status, 0)
    const started = Date.now()
    await assert.rejects(readTargetStore(file), /not a regular file/)
    assert.ok(Date.now() - started < 2000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a dangling symlink at the lock path is recovered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-symlink-lock-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  try {
    await symlink(join(dir, 'missing-target'), lock)
    const old = new Date(Date.now() - 60_000)
    await lutimes(lock, old, old)
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a symlink loop at the lock path is recovered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-symlink-loop-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  try {
    await symlink(lock, lock)
    const old = new Date(Date.now() - 60_000)
    await lutimes(lock, old, old)
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('lock creation chmods newly created nested directories under a restrictive umask', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-store-nested-umask-'))
  const file = join(base, 'a', 'b', 'targets.json')
  const previous = process.umask(0o777)
  try {
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
    assert.equal((await stat(join(base, 'a'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(base, 'a', 'b'))).mode & 0o777, 0o700)
    await assert.rejects(stat(`${file}.lock`), /ENOENT/)
  } finally {
    process.umask(previous)
    await rm(base, { recursive: true, force: true })
  }
})

test('save refuses a store larger than the read cap and keeps the old file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-save-cap-'))
  const file = join(dir, 'targets.json')
  try {
    await saveTargetStore(file, [{ name: 'ok', ssh: 'h', root: '/' }])
    const before = await readFile(file, 'utf8')
    await assert.rejects(
      saveTargetStore(file, [{ name: 'x'.repeat(9 * 1024 * 1024), ssh: 'h', root: '/' }]),
      /exceed/,
    )
    assert.equal(await readFile(file, 'utf8'), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a dangling symlink store parent fails immediately, not as a lock timeout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-dangling-parent-'))
  const link = join(dir, 'link')
  try {
    await symlink(join(dir, 'missing-target'), link)
    const started = Date.now()
    await assert.rejects(
      withStoreLock(join(link, 'targets.json'), async () => 'ok', { timeoutMs: 400, graceMs: 1000, retryMs: 10 }),
      (error) => {
        assert.doesNotMatch(error.message, /timed out/)
        assert.match(error.message, /ENOENT|not a directory/)
        return true
      },
    )
    assert.ok(Date.now() - started < 2000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('add verifies an executable root and creates it umask-safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-manage-root-'))
  const store = join(dir, 'targets.json')
  const ssh = await installLocalSsh()
  const root = join(dir, 'nested', 'project')
  try {
    await writeFile(ssh.log, '')
    const previous = process.umask(0o777)
    try {
      await manageTargets({ action: 'add', name: 't', ssh: 'h', root, create: true, controlPersist: 0 }, store)
    } finally {
      process.umask(previous)
    }
    assert.equal((await stat(root)).mode & 0o777, 0o700)

    // A missing root without create is rejected (covers the test -d check).
    await assert.rejects(
      manageTargets({ action: 'add', name: 'missing', ssh: 'h', root: join(dir, 'missing-root'), controlPersist: 0 }, store),
      /does not exist or is not accessible/,
    )
    // An executable regular file is not a directory.
    const fileRoot = join(dir, 'file-root')
    await writeFile(fileRoot, 'x', { mode: 0o755 })
    await assert.rejects(
      manageTargets({ action: 'add', name: 'file-root', ssh: 'h', root: fileRoot, controlPersist: 0 }, store),
      /not a directory/,
    )
    await assert.rejects(
      manageTargets({ action: 'add', name: 'file-root-create', ssh: 'h', root: fileRoot, create: true, controlPersist: 0 }, store),
      /not a directory/,
    )

    if (process.getuid?.() !== 0) {
      const locked = join(dir, 'locked')
      await mkdir(locked)
      await chmod(locked, 0)
      await assert.rejects(
        manageTargets({ action: 'add', name: 'noexec', ssh: 'h', root: locked, controlPersist: 0 }, store),
        /not searchable/,
      )
      await assert.rejects(
        manageTargets({ action: 'add', name: 'noexec-create', ssh: 'h', root: locked, create: true, controlPersist: 0 }, store),
        /not searchable/,
      )

      // A root path containing a sentinel must not be classified as missing:
      // only standalone stderr marker lines count.
      const readOnlyParent = join(dir, 'read-only-parent')
      await mkdir(readOnlyParent)
      await chmod(readOnlyParent, 0o555)
      try {
        const markerRoot = join(readOnlyParent, '__REMOTE_SSH_ROOT_MISSING__', 'child')
        await assert.rejects(
          manageTargets({ action: 'add', name: 'marker-path', ssh: 'h', root: markerRoot, create: true, controlPersist: 0 }, store),
          (error) => {
            assert.doesNotMatch(error.message, /does not exist or is not accessible/)
            assert.match(error.message, /Cannot create remote root|Permission denied/)
            return true
          },
        )
      } finally {
    await chmod(readOnlyParent, 0o755)
      }
    }
  } finally {
    await ssh.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test('aborting a queued same-process withStoreLock caller rejects promptly without disturbing active or next callers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-queued-abort-'))
  const file = join(dir, 'targets.json')
  await saveTargetStore(file, [])
  try {
    let releaseFirst
    let markEntered
    const firstEntered = new Promise(resolve => { markEntered = resolve })
    const first = withStoreLock(file, async () => {
      markEntered()
      await new Promise(r => { releaseFirst = r })
      return 'first'
    }, { timeoutMs: 5000, graceMs: 1000, retryMs: 10 })
    await firstEntered
    const controller = new AbortController()
    const started = Date.now()
    const queued = withStoreLock(file, async () => {
      throw new Error('aborted caller must not run')
    }, { signal: controller.signal, timeoutMs: 5000, graceMs: 1000, retryMs: 10 })
    const third = withStoreLock(file, async () => 'third', { timeoutMs: 5000, graceMs: 1000, retryMs: 10 })
    controller.abort()
    await assert.rejects(queued, /aborted/)
    assert.ok(Date.now() - started < 500, 'aborted queued caller returned immediately')
    releaseFirst()
    assert.equal(await first, 'first')
    assert.equal(await third, 'third')
    assert.deepEqual(await lockArtifacts(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('saveTargetStore creates missing nested parents with 0700 under a restrictive umask', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-store-save-umask-'))
  const file = join(base, 'a', 'b', 'targets.json')
  const previous = process.umask(0o777)
  try {
    await saveTargetStore(file, [{ name: 'h', ssh: 'h', root: '/' }])
    assert.equal((await stat(join(base, 'a'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(base, 'a', 'b'))).mode & 0o777, 0o700)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  } finally {
    process.umask(previous)
    await rm(base, { recursive: true, force: true })
  }
})

test('a dangling symlink at the recovery gate path is recovered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store-symlink-gate-'))
  const file = join(dir, 'targets.json')
  const lock = `${file}.lock`
  const gate = `${file}.lock.recover`
  const ghost = await deadPid()
  try {
    await seedLock(file, { token: 'ghost.stale', pid: ghost }, { ageMs: 60_000 })
    await symlink(join(dir, 'missing-gate-target'), gate)
    const old = new Date(Date.now() - 60_000)
    await lutimes(gate, old, old)
    const result = await withStoreLock(file, async () => 'ok', { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })
    assert.equal(result, 'ok')
    assert.deepEqual(await lockArtifacts(dir), [])
  } finally {
    await rm(lock, { recursive: true, force: true }).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
