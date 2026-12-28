import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, writeFile, mkdir, stat, utimes, symlink } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { shq } from '../src/ssh.js'
import { makeCommandFixture, remoteJob } from './factories.mjs'
import { installLocalSsh } from './helpers.mjs'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../src/jobs.py', import.meta.url))
const linux = { skip: process.platform !== 'linux' }
async function until(check) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(25)
  }
  throw new Error('job did not reach expected state')
}
async function identity(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8')
    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
    return { pid, state: fields[0], pgid: Number(fields[2]), stamp: fields[19] }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return undefined
    throw error
  }
}
async function alive(record) {
  const current = await identity(record.pid)
  return current && current.state !== 'Z' && current.stamp === record.stamp
}

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-lifecycle-'))
  const job_id = randomUUID()
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const stateFile = join(env.REMOTE_SSH_JOB_DIR, job_id, 'state.json')
  const ready = join(dir, 'child.json')
  const term = join(dir, 'term')
  let worker, child
  const invoke = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify({ job_id, ...request }))
    return JSON.parse((await proc).stdout)
  }
  const start = async (wait = true) => {
    const code = `import os,signal,time,json; from pathlib import Path; signal.signal(signal.SIGTERM,lambda *_: Path(${JSON.stringify(term)}).touch()); Path(${JSON.stringify(ready)}).write_text(json.dumps({'pid':os.getpid(),'pgid':os.getpgrp()})); time.sleep(30)`
    await invoke({ action: 'start', command: `python3 -c ${shq(code)} &${wait ? ' wait' : ''}`, workdir: dir })
    worker = JSON.parse(await readFile(stateFile, 'utf8'))
    await until(async () => {
      const value = await readFile(ready, 'utf8').then(JSON.parse).catch(() => undefined)
      if (!value) return false
      child = await identity(value.pid)
      return !!child
    })
    assert.equal(child.pgid, worker.pid, 'child has not escaped the job process group')
    return { worker, child }
  }
  try {
    await run({ dir, job_id, env, invoke, start, term })
  } finally {
    // Never leave the deliberately stubborn test process behind, even on an
    // assertion failure. Start stamps protect against signalling a reused PID.
    if (worker && await alive(worker)) {
      try { process.kill(-worker.pid, 'SIGKILL') } catch {}
    }
    if (child && await alive(child)) {
      try { process.kill(child.pid, 'SIGKILL') } catch {}
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('an unknown job id reports a clear error for output and kill', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-missing-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  try {
    for (const action of ['output', 'kill']) {
      const proc = exec('python3', [script], { env, timeout: 10000 })
      proc.child.stdin.end(JSON.stringify({ job_id: randomUUID(), action }))
      await assert.rejects(proc, /No job found with this ID on this remote host/)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('job records reject symlinks, non-directories and FIFO logs without blocking', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-path-safety-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const call = async (job_id, action = 'output') => {
    const proc = exec('python3', [script], { env, timeout: 3000 })
    proc.child.stdin.end(JSON.stringify({ job_id, action }))
    return proc
  }
  const root = join(dir, 'jobs')
  const jobId = randomUUID()
  try {
    await mkdir(root, { recursive: true })
    const outside = join(dir, 'outside')
    await writeFile(outside, 'outside')
    await symlink(outside, join(root, jobId))
    for (const action of ['output', 'kill', 'start']) {
      const request = action === 'start' ? { job_id: jobId, action, workdir: dir, command: 'true' } : { job_id: jobId, action }
      const proc = exec('python3', [script], { env, timeout: 3000 })
      proc.child.stdin.end(JSON.stringify(request))
      await assert.rejects(proc, /Refusing a symlink job directory/)
    }
    await rm(join(root, jobId))
    await writeFile(join(root, jobId), 'not a directory')
    await assert.rejects(call(jobId), /Refusing a non-directory job record/)
    await rm(join(root, jobId))
    await mkdir(join(root, jobId))
    await writeFile(join(root, jobId, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    await symlink(outside, join(root, jobId, 'out'))
    await assert.rejects(call(jobId), /symbolic link|Too many levels/)
    await rm(join(root, jobId, 'out'))
    await exec('mkfifo', [join(root, jobId, 'out')])
    await assert.rejects(call(jobId), /Refusing a non-regular job log/)
    assert.equal(await readFile(outside, 'utf8'), 'outside')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a job without stdin reads /dev/null', linux, async () => fixture(async ({ invoke, dir }) => {
  assert.equal((await invoke({ action: 'start', workdir: dir, command: 'readlink /proc/self/fd/0' })).status, 'started')
  let out
  await until(async () => {
    out = await invoke({ action: 'output', limit: 65536 })
    return out.status !== 'running'
  })
  assert.equal(out.status, 'completed')
  assert.equal(out.output.trim(), '/dev/null')
}))

test('bash kill escalates for a same-group TERM-resistant descendant after its shell exits', linux, async () => fixture(async ({ invoke, start }) => {
  const { worker, child } = await start()
  const result = await invoke({ action: 'kill' })
  assert.equal(result.status, 'killed')
  await until(async () => !await alive(child))
  assert.equal(!!await alive(worker), false)
  assert.equal((await invoke({ action: 'output', cleanup: true })).cleaned_up, true)
}))

test('a shell exiting before its background child does not permit premature cleanup', linux, async () => fixture(async ({ invoke, start }) => {
  const { child } = await start(false)
  assert.equal((await invoke({ action: 'output' })).status, 'running')
  await assert.rejects(invoke({ action: 'output', cleanup: true }), /Cleanup requires a finished job/)
  assert.equal((await invoke({ action: 'kill' })).status, 'killed')
  await until(async () => !await alive(child))
}))

test('a worker killed after its child starts leaves a lost job that can be cleaned up', linux, async () => fixture(async ({ invoke, start }) => {
  const { worker, child } = await start()
  process.kill(worker.pid, 'SIGKILL')
  await until(async () => (await invoke({ action: 'output' })).status === 'lost')
  const result = await invoke({ action: 'output' })
  assert.equal(result.status, 'lost')
  assert.equal(result.worker_missing, true)
  assert.match(result.warning, /descendants may still be running/)
  // The worker owned the log, so it can no longer grow. Refusing cleanup
  // forever would let one lost job consume the global output budget.
  const cleaned = await invoke({ action: 'output', cleanup: true })
  assert.equal(cleaned.cleaned_up, true)
  assert.match(cleaned.warning, /worker is missing/)
  assert.equal(await alive(child), true, 'the surviving child is not silently forgotten')
}))

test('a worker killed after a kill request is lost but can be cleaned up', linux, async () => fixture(async ({ invoke, start, job_id, env }) => {
  const { worker, child } = await start()
  // A bash kill writes this marker before signalling; the worker then dies
  // without proving its members stopped.
  await writeFile(join(env.REMOTE_SSH_JOB_DIR, job_id, 'killed'), '')
  process.kill(worker.pid, 'SIGKILL')
  await until(async () => (await invoke({ action: 'output' })).status === 'lost')
  const result = await invoke({ action: 'output' })
  assert.equal(result.status, 'lost')
  assert.equal(result.worker_missing, true)
  const cleaned = await invoke({ action: 'output', cleanup: true })
  assert.equal(cleaned.cleaned_up, true)
  assert.equal(await alive(child), true, 'the surviving child is not silently forgotten')
}))

test('TERM/KILL escalation survives losing the bash kill request process', linux, async () => fixture(async ({ job_id, env, start, term }) => {
  const { worker, child } = await start()
  const request = spawn('python3', [script], { env, stdio: ['pipe', 'ignore', 'ignore'] })
  const closed = new Promise(resolve => request.once('close', resolve))
  request.stdin.end(JSON.stringify({ job_id, action: 'kill' }))
  try {
    await until(() => readFile(term).then(() => true, () => false))
    request.kill('SIGKILL')
    await closed
    await until(async () => !await alive(worker) && !await alive(child))
  } finally {
    request.kill('SIGKILL')
    await closed
  }
}))

test('terminal logs consume incomplete UTF-8 at EOF so cleanup can finish', linux, async () => fixture(async ({ env, invoke }) => {
  for (const status of ['lost', 'completed']) {
    const job_id = randomUUID()
    const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    await writeFile(join(job, 'out'), Buffer.from([97, 98, 99, 0xe4]))
    if (status === 'completed') {
      await writeFile(join(job, 'done'), '')
      await writeFile(join(job, 'exit'), '0')
    }
    const page = await invoke({ action: 'output', job_id, limit: 4 })
    assert.equal(page.status, status)
    assert.equal(page.output, 'abc\uFFFD')
    assert.equal(page.has_more, false)
    assert.equal(page.read_offset, 4)
    assert.equal((await invoke({ action: 'output', job_id, offset: 4, cleanup: true })).cleaned_up, true)
  }
}))

test('job output keeps a UTF-8 character split at a page boundary', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-utf8-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  try {
    await mkdir(job, { recursive: true })
    const prefix = 'a'.repeat(65535)
    await writeFile(join(job, 'out'), prefix + '中' + 'tail')
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    await writeFile(join(job, 'exit'), '0')
    await writeFile(join(job, 'done'), '')
    const first = await call({ action: 'output', job_id, limit: 65536 })
    assert.equal(first.output, prefix)
    assert.equal(first.next_offset, 65535)
    assert.equal(first.has_more, true)
    const second = await call({ action: 'output', job_id, offset: first.next_offset, limit: 65536 })
    assert.ok(second.output.startsWith('中'))
    assert.equal(second.next_offset, 65535 + 3 + 4)
    assert.equal(second.has_more, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a background command larger than the argv limit runs from a script file', linux, async () => fixture(async ({ dir, invoke, job_id }) => {
  const command = '#'.repeat(140_000) + '\nprintf ok'
  assert.equal((await invoke({ action: 'start', job_id, workdir: dir, command })).status, 'started')
  let result
  for (let i = 0; i < 200; i++) {
    result = await invoke({ action: 'output', job_id, limit: 100 })
    if (result.status !== 'running') break
    await delay(25)
  }
  assert.equal(result.status, 'completed')
  assert.equal(result.exit_code, 0)
  assert.match(result.output, /ok/)
}))

test('job output preserves a UTF-8 character split at a running job current EOF', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-utf8-live-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  const raw = await readFile('/proc/self/stat', 'utf8')
  const stamp = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  try {
    await mkdir(job, { recursive: true })
    const prefix = 'a'.repeat(65534)
    await writeFile(join(job, 'out'), Buffer.concat([Buffer.from(prefix), Buffer.from([0xe4])]))
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: process.pid, stamp, version: 4 }))
    const first = await call({ action: 'output', job_id, limit: 65536 })
    assert.equal(first.status, 'running')
    assert.equal(first.output, prefix)
    assert.equal(first.next_offset, 65534)
    assert.equal(first.has_more, true)
    await writeFile(join(job, 'out'), Buffer.concat([Buffer.from(prefix), Buffer.from('中tail')]))
    const second = await call({ action: 'output', job_id, offset: first.next_offset, limit: 65536 })
    assert.ok(second.output.startsWith('中tail'))
    assert.equal(second.next_offset, 65534 + 3 + 4)
    assert.equal(second.has_more, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an older job record is lost, refuses cleanup while running, and can be cleaned once final', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-older-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  try {
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'out'), 'old')
    const { pid, stamp } = await identity(process.pid)
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid, stamp, version: 2 }))
    await assert.rejects(call({ action: 'output', job_id, cleanup: true }), /requires a finished job/i)
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 2 }))
    await writeFile(join(job, 'exit'), '0')
    const out = await call({ action: 'output', job_id })
    assert.equal(out.status, 'lost')
    assert.equal(out.worker_missing, true)
    const cleaned = await call({ action: 'output', job_id, cleanup: true })
    assert.equal(cleaned.cleaned_up, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an abandoned reservation-only record is reclaimed instead of blocking the budget', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-reservation-'))
  const env = {
    ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs'),
    REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES: '65536', REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES: '65536',
  }
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  const root = env.REMOTE_SSH_JOB_DIR
  const abandoned = join(root, randomUUID())
  try {
    // A helper that died between reserving budget and spawning its worker.
    await mkdir(abandoned, { recursive: true })
    await writeFile(join(abandoned, 'reservation.json'), JSON.stringify({ bytes: 65536 }))
    const past = new Date(Date.now() - 120_000)
    await utimes(abandoned, past, past)
    const started = await call({ action: 'start', job_id: randomUUID(), workdir: dir, command: 'true', wait_ms: 2000 })
    assert.equal(started.status, 'completed')
    assert.equal(started.reclaimed_jobs, 1)
    assert.equal(started.reclaimed_bytes, 65536)
    await assert.rejects(stat(abandoned), { code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cleanup removes a reservation-only record after its grace period but not before', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-reservation-cleanup-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  const root = env.REMOTE_SSH_JOB_DIR
  const fails = async job_id => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify({ job_id, action: 'output', cleanup: true }))
    await assert.rejects(proc, /JOB_STATE_UNAVAILABLE/)
  }
  try {
    const fresh = randomUUID()
    await mkdir(join(root, fresh), { recursive: true })
    await writeFile(join(root, fresh, 'reservation.json'), JSON.stringify({ bytes: 1024 }))
    await fails(fresh)
    assert.equal((await stat(join(root, fresh))).isDirectory(), true)

    const old = randomUUID()
    await mkdir(join(root, old), { recursive: true })
    await writeFile(join(root, old, 'reservation.json'), JSON.stringify({ bytes: 1024 }))
    const past = new Date(Date.now() - 120_000)
    await utimes(join(root, old), past, past)
    const cleaned = await call({ action: 'output', job_id: old, cleanup: true })
    assert.equal(cleaned.cleaned_up, true)
    assert.equal(cleaned.status, 'lost')
    await assert.rejects(stat(join(root, old)), { code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bash output requires a limit that can advance over a multi-byte character', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-limit-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  try {
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'out'), '😀x')
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    await writeFile(join(job, 'exit'), '0')
    await writeFile(join(job, 'done'), '')
    for (const limit of [1, 2, 3]) {
      await assert.rejects(call({ action: 'output', job_id, limit }), /limit must be between 4 and 65536/)
    }
    const first = await call({ action: 'output', job_id, limit: 4 })
    assert.equal(first.output, '😀')
    assert.equal(first.next_offset, 4)
    assert.equal(first.has_more, true)
    const rest = await call({ action: 'output', job_id, offset: first.next_offset, limit: 4 })
    assert.equal(rest.output, 'x')
    assert.equal(rest.has_more, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an uppercase UUID addresses the same job', linux, async () => fixture(async ({ invoke, job_id, dir }) => {
  assert.equal((await invoke({ action: 'start', job_id, workdir: dir, command: 'echo ok' })).status, 'started')
  let out
  for (let i = 0; i < 100; i++) {
    out = await invoke({ action: 'output', job_id: job_id.toUpperCase(), limit: 65536 })
    if (out.status !== 'running') break
    await delay(25)
  }
  assert.equal(out.status, 'completed')
  assert.match(out.output, /ok/)
}))

test('a lost job with only a partial UTF-8 character reaches EOF and can be cleaned up', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-partial-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  try {
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'out'), Buffer.from('😀').subarray(0, 3))
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    await writeFile(join(job, 'exit'), '0')
    const out = await call({ action: 'output', job_id, limit: 4 })
    assert.equal(out.status, 'lost')
    assert.equal(out.output, '\uFFFD')
    assert.equal(out.next_offset, 3)
    assert.equal(out.read_offset, 3)
    assert.equal(out.has_more, false)
    const cleanup = await call({ action: 'output', job_id, offset: out.read_offset, cleanup: true })
    assert.equal(cleanup.cleaned_up, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a current job with an exit file but no done marker is lost but can be cleaned up', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-nodone-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  try {
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'out'), 'x')
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    await writeFile(join(job, 'exit'), '0')
    const out = await call({ action: 'output', job_id })
    assert.equal(out.status, 'lost')
    assert.equal(out.worker_missing, true)
    const cleaned = await call({ action: 'output', job_id, cleanup: true })
    assert.equal(cleaned.cleaned_up, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a set -m descendant in the same session keeps the job running and is killed', linux, async () => fixture(async ({ invoke, job_id, dir }) => {
  assert.equal((await invoke({ action: 'start', job_id, workdir: dir, command: 'set -m; sleep 60 &' })).status, 'started')
  let status
  for (let i = 0; i < 50; i++) {
    const out = await invoke({ action: 'output', job_id, limit: 8 })
    status = out.status
    if (status !== 'running') break
    await delay(20)
  }
  assert.equal(status, 'running')
  assert.equal((await invoke({ action: 'kill', job_id })).status, 'killed')
  await until(async () => (await invoke({ action: 'output', job_id, limit: 8 })).status === 'killed')
  await invoke({ action: 'output', job_id, cleanup: true })
}))

test('an undecodable /proc comm does not break job bookkeeping', linux, async () => {
  const bad = spawn('python3', ['-c', 'import ctypes,time; ctypes.CDLL(None).prctl(15, b"bad\\xffcomm", 0, 0, 0); time.sleep(5)'])
  bad.unref()
  try {
    // Guard against a vacuous test: the helper must really expose a comm that
    // strict UTF-8 decoding rejects, or members()/alive() never see it.
    let undecodable = false
    for (let i = 0; i < 100 && !undecodable && bad.exitCode === null; i++) {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(`/proc/${bad.pid}/stat`))
        await delay(10)
      } catch (error) {
        // Only an actual UTF-8 decode failure counts; a missing/unreadable
        // proc file must not satisfy the guard.
        if (!(error instanceof TypeError)) throw error
        undecodable = true
      }
    }
    assert.equal(undecodable, true, 'the helper must expose an undecodable comm')
    assert.equal(bad.exitCode, null, 'the helper is still alive')
    await fixture(async ({ invoke, job_id, dir }) => {
      assert.equal((await invoke({ action: 'start', job_id, workdir: dir, command: 'sleep 0.2; echo ok' })).status, 'started')
      let out
      for (let i = 0; i < 100; i++) {
        out = await invoke({ action: 'output', job_id, limit: 65536 })
        if (out.status !== 'running') break
        await delay(25)
      }
      assert.equal(out.status, 'completed')
      assert.equal(out.exit_code, 0)
      assert.match(out.output, /ok/)
    })
  } finally {
    bad.kill('SIGKILL')
  }
})

test('a background command keeps the account umask', { skip: process.platform !== 'linux' }, async () => {
  const previous = process.umask(0o022)
  try {
    await fixture(async ({ invoke, job_id, dir }) => {
      assert.equal((await invoke({ action: 'start', job_id, workdir: dir, command: 'touch created' })).status, 'started')
      let out
      for (let i = 0; i < 100; i++) {
        out = await invoke({ action: 'output', job_id, limit: 65536 })
        if (out.status !== 'running') break
        await delay(25)
      }
      assert.equal(out.status, 'completed')
      assert.equal((await stat(join(dir, 'created'))).mode & 0o777, 0o644)
    })
  } finally {
    process.umask(previous)
  }
})

test('an extreme account umask still leaves a usable job record', { skip: process.platform !== 'linux' }, async () => {
  await fixture(async ({ invoke, job_id, dir }) => {
    const previous = process.umask(0o777)
    try {
      assert.equal((await invoke({ action: 'start', job_id, workdir: dir, command: 'touch created' })).status, 'started')
    } finally {
      process.umask(previous)
    }
    let out
    for (let i = 0; i < 100; i++) {
      out = await invoke({ action: 'output', job_id, limit: 65536 })
      if (out.status !== 'running') break
      await delay(25)
    }
    assert.equal(out.status, 'completed')
    assert.equal(out.exit_code, 0)
    const jobDir = join(dir, 'jobs', job_id)
    assert.equal((await stat(join(jobDir, 'state.json'))).mode & 0o777, 0o600)
    assert.equal((await stat(join(jobDir, 'command.sh'))).mode & 0o777, 0o600)
    assert.equal((await stat(join(dir, 'created'))).mode & 0o777, 0)
  })
})

test('a background command sources BASH_ENV exactly once', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-bashenv-'))
  const marker = join(dir, 'sourced')
  const script = join(dir, 'env.sh')
  await writeFile(script, `printf x >> ${JSON.stringify(marker)}\n`)
  const previous = process.env.BASH_ENV
  process.env.BASH_ENV = script
  try {
    await fixture(async ({ invoke, job_id, dir: workdir }) => {
      assert.equal((await invoke({ action: 'start', job_id, workdir, command: 'true' })).status, 'started')
      let out
      for (let i = 0; i < 100; i++) {
        out = await invoke({ action: 'output', job_id, limit: 65536 })
        if (out.status !== 'running') break
        await delay(25)
      }
      assert.equal(out.status, 'completed')
      assert.equal(await readFile(marker, 'utf8'), 'x')
    })
  } finally {
    if (previous === undefined) delete process.env.BASH_ENV
    else process.env.BASH_ENV = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('the background tool does not leak PYTHONUTF8 into the command', { skip: process.platform !== 'linux' }, async () => {
  const previous = process.env.PYTHONUTF8
  delete process.env.PYTHONUTF8
  const ssh = await installLocalSsh()
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-env-tool-'))
  const previousJobs = process.env.REMOTE_SSH_JOB_DIR
  process.env.REMOTE_SSH_JOB_DIR = join(dir, 'jobs')
  const target = { ssh: 'h', name: 'h', root: dir, controlPersist: 0 }
  try {
    const bash = makeCommandFixture(target)
    const command = 'python3 -c "import os; print(os.environ.get(\'PYTHONUTF8\', \'unset\'))"'
    const foreground = await bash.execute({ command }, {})
    assert.match(foreground, /^unset\n/)
    const started = JSON.parse(await bash.execute({ command, action: 'start' }, {}))
    let out
    for (let i = 0; i < 100; i++) {
      out = await remoteJob(target, { action: 'output', job_id: started.job_id, limit: 65536 }, new AbortController().signal)
      if (out.status !== 'running') break
      await delay(25)
    }
    assert.equal(out.status, 'completed')
    assert.equal(out.output.trim(), 'unset')
  } finally {
    if (previous === undefined) delete process.env.PYTHONUTF8
    else process.env.PYTHONUTF8 = previous
    if (previousJobs === undefined) delete process.env.REMOTE_SSH_JOB_DIR
    else process.env.REMOTE_SSH_JOB_DIR = previousJobs
    await ssh.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test('output at the limit completes; one extra byte stops the producer without growing the log', linux, async () => {
  for (const [body, expected] of [['exact', 'completed'], ['overflow', 'killed']]) {
    const dir = await mkdtemp(join(tmpdir(), 'remote-job-quota-'))
    const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs'), REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES: '65536' }
    const job_id = randomUUID()
    const call = async (action, extra = {}) => {
      const proc = exec('python3', [script], { env, timeout: 15000 })
      proc.child.stdin.end(JSON.stringify({ action, job_id, ...extra }))
      return JSON.parse((await proc).stdout)
    }
    try {
      const command = body === 'exact'
        ? 'head -c 65536 /dev/zero | tr "\\0" A'
        : 'trap "" TERM; head -c 65537 /dev/zero | tr "\\0" A; sleep 30'
      await call('start', { command, workdir: dir })
      let result
      for (let i = 0; i < 100; i++) {
        result = await call('output', { limit: 65536 })
        if (result.status !== 'running') break
        await delay(50)
      }
      assert.equal(result.status, expected)
      assert.equal((await stat(join(env.REMOTE_SSH_JOB_DIR, job_id, 'out'))).size, 65536)
      assert.equal(result.output.length, 65536)
      assert.equal(result.has_more, false)
      if (body === 'overflow') assert.equal(result.stop_reason, 'output_limit_exceeded')
      await until(async () => {
        const latest = await call('output', { limit: 4, offset: 65536 })
        return latest.status !== 'running' && latest.status !== 'lost'
      })
      assert.equal((await call('output', { offset: 65536, cleanup: true })).cleaned_up, true)
    } finally {
      await call('kill').catch(() => {})
      await rm(dir, { recursive: true, force: true })
    }
  }
})

async function withHeldLock(path, run) {
  const holder = spawn('python3', ['-c', [
    'import fcntl, sys',
    'with open(sys.argv[1], "a+") as handle:',
    '    fcntl.flock(handle, fcntl.LOCK_EX)',
    '    print("locked", flush=True)',
    '    sys.stdin.read()',
  ].join('\n'), path], { timeout: 8000 })
  const closed = new Promise(resolve => holder.once('close', resolve))
  try {
    assert.equal(await Promise.race([closed, new Promise(resolve => holder.stdout.once('data', () => resolve('locked')))]), 'locked')
    await run()
  } finally {
    holder.stdin.end()
    await closed
  }
}

test('an expired admission deadline refuses launch and a short wait budget keeps the job', linux, async () => fixture(async ({ dir, invoke }) => {
  const start = { action: 'start', command: 'sleep 0.5; printf ok', workdir: dir, wait_ms: 50000 }
  await assert.rejects(invoke({ ...start, budget_ms: 0 }), /JOB_ADMISSION_TIMEOUT.*"committed": false/)
  const running = await invoke({ ...start, budget_ms: 2500 })
  assert.equal(running.status, 'running')
  assert.equal((await invoke({ action: 'wait', wait_ms: 2000 })).output, 'ok')
}))

test('slow admission leaves a separate worker window capped by the RPC budget', linux, async () => fixture(async ({ dir, env }) => {
  const simulate = `
import runpy, subprocess, sys, time
helper = runpy.run_path(sys.argv[1])
clock = time.monotonic
spawn = subprocess.Popen
def began():
    time.monotonic = clock
    return clock() - 11
def check(argv, **options):
    remaining = float(argv[-1]) - clock()
    assert float(sys.argv[2]) < remaining <= float(sys.argv[3]), remaining
    return spawn(argv, **options)
time.monotonic = began
subprocess.Popen = check
assert helper['main']()['output'] == 'ok'
`
  for (const [budget_ms, min, max] of [[55000, 9, 10], [16000, 4, 5]]) {
    const proc = exec('python3', ['-c', simulate, script, String(min), String(max)], { env, timeout: 5000 })
    proc.child.stdin.end(JSON.stringify({ job_id: randomUUID(), action: 'start', command: 'printf ok', workdir: dir, wait_ms: 1500, budget_ms }))
    await proc
  }
}))

test('failed pre-launch worker releases its reservation without invalidating the budget', linux, async () => fixture(async ({ dir, env, job_id, invoke }) => {
  const root = env.REMOTE_SSH_JOB_DIR
  const proc = exec('python3', ['-c', "import runpy, sys; sys.executable = '/bin/false'; runpy.run_path(sys.argv[1], run_name='__main__')", script], { env, timeout: 5000 })
  proc.child.stdin.end(JSON.stringify({ job_id, action: 'start', command: 'touch unexpected', workdir: dir }))
  await assert.rejects(proc, /JOB_START_FAILED.*"committed": false/)
  await assert.rejects(stat(join(dir, 'unexpected')), { code: 'ENOENT' })
  await assert.rejects(stat(join(root, job_id)), { code: 'ENOENT' })
  const budget = join(root, '.budget')
  const cache = JSON.parse(await readFile(budget))
  assert.deepEqual(cache.pending, [])
  assert.equal(cache.generation, Number((await stat(root, { bigint: true })).mtimeNs))
  assert.equal((await invoke({ action: 'start', command: 'printf ok', workdir: dir, wait_ms: 1500 })).output, 'ok')
  assert.equal(JSON.parse(await readFile(budget)).expires, cache.expires)
}))

test('a stalled admission fails within the lock budget without launching later', linux, async () => fixture(async ({ dir, env, invoke, job_id }) => {
  await mkdir(env.REMOTE_SSH_JOB_DIR)
  const start = { action: 'start', command: 'touch late', workdir: dir, wait_ms: 50000 }
  await withHeldLock(join(env.REMOTE_SSH_JOB_DIR, '.budget'), async () => {
    const began = Date.now()
    await assert.rejects(invoke(start), /JOB_LOCK_TIMEOUT.*job budget.*"committed": false/)
    assert.ok(Date.now() - began < 4000)
  })
  await assert.rejects(stat(join(env.REMOTE_SSH_JOB_DIR, job_id)), { code: 'ENOENT' })
  await assert.rejects(stat(join(dir, 'late')), { code: 'ENOENT' })
  assert.equal((await invoke({ ...start, command: 'printf ok' })).output, 'ok')
}))

test('a blocked cursor leaves the budget available to unrelated starts', linux, async () => fixture(async ({ dir, env, invoke, job_id }) => {
  const start = { action: 'start', command: 'printf ok', workdir: dir, wait_ms: 1000 }
  await invoke(start)
  await withHeldLock(join(env.REMOTE_SSH_JOB_DIR, job_id, 'read_state'), async () => {
    const reader = exec('python3', [script], { env, timeout: 5000 })
    const locked = new Promise(resolve => reader.child.stderr.on('data', data => {
      if (String(data).includes('__REMOTE_SSH_PHASE__read_lock')) resolve()
    }))
    reader.child.stdin.end(JSON.stringify({ job_id, action: 'output', trace: true }))
    const failed = assert.rejects(reader, /JOB_LOCK_TIMEOUT.*read-state/)
    await Promise.race([locked, failed])
    const other = await invoke({ ...start, job_id: randomUUID() })
    assert.equal(other.output, 'ok')
    assert.equal(reader.child.exitCode, null, 'new job finished before the reader timed out')
    await failed
  })
  assert.equal((await invoke({ action: 'output' })).output, 'ok')
}))

test('a disconnected response pipe cancels a queued start before admission', linux, async () => fixture(async ({ dir, env, job_id }) => {
  await mkdir(env.REMOTE_SSH_JOB_DIR)
  const queued = spawn('python3', [script], { env, timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = new Promise(resolve => queued.once('close', resolve))
  let diagnostic = ''
  await withHeldLock(join(env.REMOTE_SSH_JOB_DIR, '.budget'), async () => {
    const blocked = new Promise(resolve => queued.stderr.on('data', chunk => {
      diagnostic += chunk
      if (diagnostic.includes('__REMOTE_SSH_PHASE__budget_lock')) resolve()
    }))
    queued.stdin.end(JSON.stringify({ action: 'start', command: 'touch late', job_id, workdir: dir, trace: true }))
    await Promise.race([blocked, closed])
    queued.stdout.destroy()
  })
  assert.equal(await closed, 1)
  assert.match(diagnostic, /JOB_CANCELLED.*"committed": false/)
  await assert.rejects(stat(join(dir, 'late')), { code: 'ENOENT' })
}))

test('cached frozen logs, new reservations and cache rebuilds all enforce the quota', linux, async () => fixture(async ({ dir, env, job_id, invoke }) => {
  env.REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES = '8'
  env.REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES = '16'
  const start = { action: 'start', workdir: dir, command: 'printf 12345678', wait_ms: 1500 }
  await invoke(start)
  await invoke({ ...start, job_id: randomUUID() })
  const cache = join(env.REMOTE_SSH_JOB_DIR, '.budget')
  assert.equal(JSON.parse(await readFile(cache)).bytes, 8)
  await assert.rejects(invoke({ ...start, job_id: randomUUID() }), /JOB_BUDGET_EXHAUSTED/)
  await writeFile(cache, '{')
  await assert.rejects(invoke({ ...start, job_id: randomUUID() }), /JOB_BUDGET_EXHAUSTED/)
  await invoke({ action: 'output', cleanup: true, offset: 8, job_id })
  assert.equal((await invoke({ ...start, job_id: randomUUID() })).exit_code, 0)
}))

test('cold scans count every batch and cleanup preserves the remaining budget cache', linux, async () => fixture(async ({ dir, env, job_id, invoke }) => {
  const root = env.REMOTE_SSH_JOB_DIR
  const history = Array.from({ length: 70 }, () => randomUUID())
  await mkdir(root)
  for (const id of history) {
    const record = join(root, id)
    await mkdir(record)
    await writeFile(join(record, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    await writeFile(join(record, 'out'), 'abcd')
    await writeFile(join(record, 'done'), '')
    await writeFile(join(record, 'exit'), '0')
  }
  env.REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES = '4'
  env.REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES = '284'
  const start = { action: 'start', workdir: dir, command: 'printf 1234', wait_ms: 1500 }
  await invoke(start)
  const checkCache = async (bytes, pending) => {
    const cache = JSON.parse(await readFile(join(root, '.budget')))
    assert.equal(cache.generation, Number((await stat(root, { bigint: true })).mtimeNs))
    assert.equal(cache.bytes, bytes)
    assert.deepEqual(cache.pending, pending)
  }
  await checkCache(280, [job_id])
  await assert.rejects(invoke({ ...start, job_id: randomUUID() }), /JOB_BUDGET_EXHAUSTED/)
  await invoke({ action: 'output', cleanup: true, offset: 0, job_id: history[0] })
  await checkCache(276, [job_id])
  await invoke({ action: 'output', cleanup: true, offset: 4 })
  await checkCache(276, [])
  assert.equal((await invoke({ ...start, job_id: randomUUID() })).exit_code, 0)
}))

test('total output reservations reject concurrent over-budget starts and release on cleanup', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-total-quota-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs'), REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES: '65536', REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES: '65536' }
  const job_id = randomUUID()
  const call = async (id, action, extra = {}, reject = false) => {
    const proc = exec('python3', [script], { env, timeout: 15000, reject })
    proc.child.stdin.end(JSON.stringify({ action, job_id: id, ...extra }))
    const result = await proc
    return result.stdout ? JSON.parse(result.stdout) : result
  }
  try {
    await call(job_id, 'start', { command: 'sleep 30', workdir: dir })
    await assert.rejects(call(randomUUID(), 'start', { command: 'true', workdir: dir }, true), /budget exhausted/)
    assert.equal((await call(job_id, 'kill')).status, 'killed')
    await call(job_id, 'output', { cleanup: true })
    const next = randomUUID()
    await call(next, 'start', { command: 'true', workdir: dir })
    for (let i = 0; i < 100; i++) {
      const result = await call(next, 'output')
      if (result.status !== 'running') break
      await delay(25)
    }
    await call(next, 'output', { cleanup: true })
  } finally {
    await call(job_id, 'kill', {}, true).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('large stdin does not block startup when the command never reads it', linux, async () => fixture(async ({ invoke, job_id, dir }) => {
  const started = Date.now()
  const result = await invoke({
    action: 'start', job_id, workdir: dir,
    command: 'sleep 30',
    stdin: 'x'.repeat(1024 * 1024),
  })
  assert.equal(result.status, 'started')
  assert.ok(Date.now() - started < 3000, 'startup waited for a pipe consumer that does not exist')
  assert.equal((await invoke({ action: 'kill', job_id })).status, 'killed')
}))

test('age retention removes only old finished jobs', linux, async () => fixture(async ({ dir, env, invoke }) => {
  const root = env.REMOTE_SSH_JOB_DIR
  const now = Date.now()
  const oldAt = new Date(now - 31 * 86400 * 1000)
  const statRaw = await readFile('/proc/self/stat', 'utf8')
  const stamp = statRaw.slice(statRaw.lastIndexOf(')') + 2).split(' ')[19]
  const make = async (id, state, { done = false, exit = false } = {}) => {
    const job = join(root, id)
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'state.json'), JSON.stringify(state))
    await writeFile(join(job, 'out'), 'old output')
    if (done) await writeFile(join(job, 'done'), '')
    if (exit) await writeFile(join(job, 'exit'), '0')
    const marker = done ? join(job, 'done') : join(job, 'exit')
    if (done || exit) await utimes(marker, oldAt, oldAt)
    return job
  }
  const finished = await make(randomUUID(), { pid: 999999, stamp: '0', version: 4 }, { done: true, exit: true })
  const running = await make(randomUUID(), { pid: process.pid, stamp, version: 4 })
  const lost = await make(randomUUID(), { pid: 999999, stamp: '0', version: 4 })
  const result = await invoke({ action: 'start', command: 'true', workdir: dir })
  assert.equal(result.reclaimed_jobs, 1)
  assert.equal(result.reclaimed_bytes, Buffer.byteLength('old output'))
  await assert.rejects(stat(finished), { code: 'ENOENT' })
  assert.equal((await stat(running)).isDirectory(), true, 'a live job is never reaped')
  assert.equal((await stat(lost)).isDirectory(), true, 'a lost job requires inspection and is never auto-reaped')
}))

test('REMOTE_SSH_JOB_RETENTION_DAYS=0 disables age reaping', linux, async () => fixture(async ({ dir, env, invoke }) => {
  const job = join(env.REMOTE_SSH_JOB_DIR, randomUUID())
  await mkdir(job, { recursive: true })
  await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
  await writeFile(join(job, 'out'), 'retained')
  await writeFile(join(job, 'exit'), '0')
  await writeFile(join(job, 'done'), '')
  const oldAt = new Date(Date.now() - 31 * 86400 * 1000)
  await utimes(join(job, 'done'), oldAt, oldAt)
  env.REMOTE_SSH_JOB_RETENTION_DAYS = '0'
  const result = await invoke({ action: 'start', command: 'true', workdir: dir })
  assert.equal(result.reclaimed_jobs, undefined)
  assert.equal((await stat(job)).isDirectory(), true)
}))

test('cleanup rejects skipped and beyond-EOF reads until the log is consumed contiguously', linux, async () => fixture(async ({ invoke, job_id, dir, env }) => {
  const started = await invoke({ action: 'start', command: 'printf unread-output', workdir: dir, result_limit: 4, wait_ms: 1000 })
  const record = join(env.REMOTE_SSH_JOB_DIR, job_id)
  await until(async () => (await stat(join(record, 'done')).then(() => true, () => false)))
  await assert.rejects(invoke({ action: 'output', offset: 999999, cleanup: true }), /offset exceeds/i)
  assert.ok((await stat(record)).isDirectory())
  await assert.rejects(invoke({ action: 'output', offset: 8, limit: 65536, cleanup: true }), /without gaps/i)
  assert.ok((await stat(record)).isDirectory())
  const read = await invoke({ action: 'output', offset: started.next_offset, limit: 65536 })
  assert.equal(read.output, 'unread-output'.slice(started.next_offset))
  const cleaned = await invoke({ action: 'output', offset: read.next_offset, cleanup: true })
  assert.equal(cleaned.cleaned_up, true)
}))

test('failed cleanup is read-only and cannot hide later unread output', linux, async () => fixture(async ({ invoke, job_id, dir, env }) => {
  const started = await invoke({ action: 'start', command: 'printf abcdef; sleep 30', workdir: dir, result_limit: 4, wait_ms: 1000 })
  const record = join(env.REMOTE_SSH_JOB_DIR, job_id)
  await until(async () => (await stat(join(record, 'out')).then(info => info.size === 6, () => false)))
  await assert.rejects(invoke({ action: 'output', offset: started.next_offset, cleanup: true }), /finished job/i)
  assert.equal(await readFile(join(record, 'read_state'), 'utf8'), '4')
  await invoke({ action: 'kill' })
  await assert.rejects(invoke({ action: 'output', offset: 6, limit: 65536, cleanup: true }), /without gaps/i)
  assert.equal(await readFile(join(record, 'read_state'), 'utf8'), '4')
  await invoke({ action: 'output', offset: 4, limit: 65536 })
  assert.equal((await invoke({ action: 'output', offset: 6, cleanup: true })).cleaned_up, true)
}))

test('cleanup with unread pages does not advance the high-water mark', linux, async () => fixture(async ({ invoke, job_id, dir, env }) => {
  await invoke({ action: 'start', command: 'printf 0123456789abcdef', workdir: dir, result_limit: 4, wait_ms: 1000 })
  const record = join(env.REMOTE_SSH_JOB_DIR, job_id)
  await until(async () => (await stat(join(record, 'done')).then(() => true, () => false)))
  await assert.rejects(invoke({ action: 'output', offset: 4, limit: 4, cleanup: true }), /unread output/i)
  assert.equal(await readFile(join(record, 'read_state'), 'utf8'), '4')
}))

test('foreground waiting returns first output for until=output and completion otherwise', linux, async () => fixture(async ({ invoke, job_id, dir }) => {
  const long = await invoke({
    action: 'start', job_id, workdir: dir,
    command: 'printf x; sleep 30',
    wait_ms: 300, result_limit: 4096,
  })
  assert.equal(long.status, 'running', 'a running job keeps its running status after the budget')
  assert.equal(long.output, 'x')

  // until=output returns on the first new byte; default until=exit keeps waiting.
  let started = Date.now()
  const early = await invoke({ action: 'wait', job_id, offset: 1, until: 'output', wait_ms: 200 })
  assert.ok(Date.now() - started >= 150, 'until=output waits for the requested condition')
  assert.equal(early.output, '')

  started = Date.now()
  const exit = await invoke({ action: 'wait', job_id, offset: 1, until: 'exit', wait_ms: 300 })
  assert.ok(Date.now() - started >= 250, 'until=exit does not return on a quiet running job')
  assert.equal(exit.status, 'running')

  const killed = await invoke({ action: 'kill', job_id })
  assert.equal(killed.status, 'killed')
  assert.equal(killed.output.length, 1)
  assert.equal(killed.has_more, false)
}))
test('a foreground run waits for completion and reports the exit code in one call', linux, async () => fixture(async ({ invoke, job_id, dir }) => {
  const started = Date.now()
  const result = await invoke({
    action: 'start', job_id, workdir: dir,
    command: 'printf one; sleep 0.2; printf two',
    wait_ms: 5000, result_limit: 4096,
  })
  assert.ok(Date.now() - started >= 200)
  assert.equal(result.status, 'completed')
  assert.equal(result.exit_code, 0)
  assert.equal(result.output, 'onetwo')
}))

test('foreground waiting returns after its budget but retains a killable job and stdin', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-wait-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const call = async (action, extra = {}) => {
    const proc = exec('python3', [script], { env, timeout: 15000 })
    proc.child.stdin.end(JSON.stringify({ action, job_id, ...extra }))
    return JSON.parse((await proc).stdout)
  }
  try {
    const before = Date.now()
    await call('start', { command: 'cat; sleep 30', stdin: 'payload', wait_ms: 50, workdir: dir })
    assert.ok(Date.now() - before < 5000)
    const out = await call('output')
    assert.equal(out.status, 'running')
    const logged = await until(async () => (await call('output')).output === 'payload')
    assert.equal((await call('kill')).status, 'killed')
    await call('output', { cleanup: true })
  } finally {
    await call('kill').catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('the background helper ignores PYTHONPATH module shadowing', { skip: process.platform !== 'linux' }, async () => {
  const ssh = await installLocalSsh()
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-shadow-'))
  const shadow = join(dir, 'shadow')
  await mkdir(shadow)
  await writeFile(join(shadow, 'json.py'), 'raise RuntimeError("shadowed stdlib json")\n')
  const previous = process.env.PYTHONPATH
  process.env.PYTHONPATH = shadow
  const previousJobs = process.env.REMOTE_SSH_JOB_DIR
  process.env.REMOTE_SSH_JOB_DIR = join(dir, 'jobs')
  const target = { ssh: 'h', name: 'h', root: dir, controlPersist: 0 }
  try {
    const bash = makeCommandFixture(target)
    const started = JSON.parse(await bash.execute({ command: 'true', action: 'start' }, {}))
    assert.ok(started.job_id)
    let out
    for (let i = 0; i < 100; i++) {
      out = await remoteJob(target, { action: 'output', job_id: started.job_id, limit: 65536 }, new AbortController().signal)
      if (out.status !== 'running') break
      await delay(25)
    }
    assert.equal(out.status, 'completed')
    assert.equal(out.exit_code, 0)
  } finally {
    if (previous === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = previous
    if (previousJobs === undefined) delete process.env.REMOTE_SSH_JOB_DIR
    else process.env.REMOTE_SSH_JOB_DIR = previousJobs
    await ssh.cleanup()
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid wait_ms or result_limit is rejected before creating a job directory or running command', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-validate-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const marker = join(dir, 'ran')
  try {
    for (const bad of [{ wait_ms: -1 }, { wait_ms: 600001 }, { result_limit: 3 }, { result_limit: 65537 }]) {
      const id = randomUUID()
      const proc = exec('python3', [script], { env, timeout: 5000 })
      proc.child.stdin.end(JSON.stringify({ action: 'start', job_id: id, workdir: dir, command: `touch ${shq(marker)}`, ...bad }))
      await assert.rejects(proc, /Invalid/)
      await assert.rejects(stat(join(env.REMOTE_SSH_JOB_DIR, id)), { code: 'ENOENT' })
    }
    await assert.rejects(stat(marker), { code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid workdir surfaces OS error detail and cleans up the job directory', linux, async () => fixture(async ({ dir, env, invoke, job_id }) => {
  const missing = join(dir, 'does-not-exist')
  await assert.rejects(
    invoke({ action: 'start', job_id, workdir: missing, command: 'true' }),
    /WORKDIR_INVALID.*does-not-exist/,
  )
  await assert.rejects(stat(join(env.REMOTE_SSH_JOB_DIR, job_id)), { code: 'ENOENT' })
}))

test('duplicate job_id is reported even when total output budget is exhausted and reservation.json prevents overcommit', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-reserve-'))
  const env = {
    ...process.env,
    REMOTE_SSH_JOB_DIR: join(dir, 'jobs'),
    REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES: '65536',
    REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES: '65536',
  }
  const existingId = randomUUID()
  const call = async request => {
    const proc = exec('python3', [script], { env, timeout: 10000 })
    proc.child.stdin.end(JSON.stringify(request))
    return JSON.parse((await proc).stdout)
  }
  try {
    // Pending reservation (before state.json is written) still counts against total budget.
    await mkdir(join(env.REMOTE_SSH_JOB_DIR, existingId), { recursive: true })
    await writeFile(join(env.REMOTE_SSH_JOB_DIR, existingId, 'reservation.json'), JSON.stringify({ bytes: 65536 }))
    await assert.rejects(
      call({ action: 'start', job_id: randomUUID(), workdir: dir, command: 'true' }),
      /budget exhausted/,
    )
    // Duplicate job_id must still be diagnosed as existing rather than budget exhausted.
    await assert.rejects(
      call({ action: 'start', job_id: existingId, workdir: dir, command: 'true' }),
      /"code": "JOB_EXISTS"/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('kill on an already-done job whose worker is still exiting keeps completed status', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-done-kill-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  const raw = await readFile('/proc/self/stat', 'utf8')
  const stamp = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19]
  try {
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: process.pid, stamp, version: 4 }))
    await writeFile(join(job, 'exit'), '0')
    await writeFile(join(job, 'done'), '')
    await writeFile(join(job, 'out'), 'ok')
    const proc = exec('python3', [script], { env, timeout: 5000 })
    proc.child.stdin.end(JSON.stringify({ action: 'kill', job_id }))
    const res = JSON.parse((await proc).stdout)
    assert.equal(res.status, 'completed')
    await assert.rejects(stat(join(job, 'killed')), { code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('output on a lost job with no out file still reports worker_missing and warning', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-lost-noout-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const job_id = randomUUID()
  const job = join(env.REMOTE_SSH_JOB_DIR, job_id)
  try {
    await mkdir(job, { recursive: true })
    await writeFile(join(job, 'state.json'), JSON.stringify({ pid: 999999, stamp: '0', version: 4 }))
    const proc = exec('python3', [script], { env, timeout: 5000 })
    proc.child.stdin.end(JSON.stringify({ action: 'output', job_id }))
    const res = JSON.parse((await proc).stdout)
    assert.equal(res.status, 'lost')
    assert.equal(res.worker_missing, true)
    assert.match(res.warning, /descendants may still be running/)
    assert.equal(res.output, '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('output exceeding the limit after kill was requested still records output_limit_exceeded', linux, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-job-kill-overflow-'))
  const env = { ...process.env, REMOTE_SSH_JOB_DIR: join(dir, 'jobs'), REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES: '65536' }
  const job_id = randomUUID()
  const ready = join(dir, 'ready')
  const call = async (action, extra = {}) => {
    const proc = exec('python3', [script], { env, timeout: 15000 })
    proc.child.stdin.end(JSON.stringify({ action, job_id, ...extra }))
    return JSON.parse((await proc).stdout)
  }
  try {
    const command = `trap 'head -c 70000 /dev/zero | tr "\\0" B; sleep 30' TERM; touch ${shq(ready)}; sleep 30`
    await call('start', { command, workdir: dir })
    await until(() => stat(ready).then(() => true, () => false))
    const killed = await call('kill')
    assert.equal(killed.status, 'killed')
    assert.equal(killed.output_limit_exceeded, true)
    assert.equal(killed.stop_reason, 'output_limit_exceeded')
    assert.equal((await stat(join(env.REMOTE_SSH_JOB_DIR, job_id, 'out'))).size, 65536)
  } finally {
    await call('kill').catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('a foreground timeout gives the byte cursor even at the current end of output', linux, async () => fixture(async ({ dir, env, job_id, invoke }) => {
  const ssh = await installLocalSsh()
  const previous = process.env.REMOTE_SSH_JOB_DIR
  process.env.REMOTE_SSH_JOB_DIR = env.REMOTE_SSH_JOB_DIR
  try {
    const bash = makeCommandFixture({ ssh: 'h', name: 'h', root: dir, controlPersist: 0 })
    const result = await bash.execute({ job_id, timeout_ms: 250, command: 'printf 中; for ((i=0;i<300;i++)); do test -e finish && break; sleep 0.1; done; printf tail' }, {})
    assert.match(result, /^中\n/)
    assert.match(result, /status: running/)
    assert.match(result, /offset=3\b/)
    await writeFile(join(dir, 'finish'), '')
    await until(async () => (await invoke({ action: 'output' })).status === 'completed')
    assert.equal((await invoke({ action: 'output', offset: 3, cleanup: true })).output, 'tail')
  } finally {
    await writeFile(join(dir, 'finish'), '')
    await invoke({ action: 'kill' }).catch(() => {})
    if (previous === undefined) delete process.env.REMOTE_SSH_JOB_DIR
    else process.env.REMOTE_SSH_JOB_DIR = previous
    await ssh.cleanup()
  }
}))

test('a detached descendant holding the output pipe lets the job finish, and kill reaches it', linux, async () => fixture(async ({ invoke, job_id, dir, env }) => {
  // The shell exits at once; the setsid child leaves the job session and keeps
  // the stdout pipe, so only the detach grace can end the job.
  const started = await invoke({ action: 'start', job_id, workdir: dir, command: 'setsid sleep 30 & echo started', wait_ms: 4000, result_limit: 4096 })
  assert.equal(started.status, 'completed')
  assert.equal(started.exit_code, 0)
  assert.equal(started.output, 'started\n')
  assert.equal(started.output_detached, true)
  assert.match(started.warning, /detached descendant/)
  // Freezing the log must not consume the reservation for the whole run.
  const next = randomUUID()
  const second = await invoke({ action: 'start', job_id: next, workdir: dir, command: 'true', wait_ms: 3000 })
  assert.equal(second.status, 'completed')
  const cleaned = await invoke({ action: 'output', job_id, offset: started.next_offset, cleanup: true })
  assert.equal(cleaned.cleaned_up, true)
}))

test('kill terminates a descendant that left the job session', linux, async () => fixture(async ({ invoke, job_id, dir }) => {
  const started = await invoke({
    action: 'start', job_id, workdir: dir, wait_ms: 300, result_limit: 4096,
    command: 'setsid sleep 30 & echo $!; for ((i=0;i<40;i++)); do sleep 0.1; done',
  })
  assert.equal(started.status, 'running')
  const escapee = Number(started.output.trim())
  assert.ok(Number.isInteger(escapee))
  const killed = await invoke({ action: 'kill', job_id })
  assert.equal(killed.status, 'killed')
  assert.equal(killed.exit_code, -15)
  await until(async () => {
    const info = await identity(escapee)
    return !info || info.state === 'Z'
  })
}))
