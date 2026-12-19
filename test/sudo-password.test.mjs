import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createServer } from '../src/server.js'
import { installLocalSsh, installFakeTerminal } from './helpers.mjs'
import { clearAllSudoPasswords, sudoCacheSize, sudoCacheTtlMs } from '../src/sudocache.js'

const SECRET = 'p a$$\'"\\secret'

async function fixture(run, { terminalPassword = SECRET, cacheMs = '7200000', terminalDelay = 0, noTicket = false, vanishingTicket = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-sudo-password-'))
  const ssh = await installLocalSsh()
  const terminal = await installFakeTerminal({ password: terminalPassword, delayMs: terminalDelay })
  const ticket = join(dir, 'ticket')
  const vanished = join(dir, 'vanished')
  const validations = join(dir, 'validations.log')
  await writeFile(join(ssh.dir, 'sudo'), `#!/usr/bin/env bash
case "$*" in
  *"-n -v")
    if [ "$FAKE_SUDO_OK" = "1" ] || [ -f ${JSON.stringify(ticket)} ]; then exit 0; fi
    printf 'sudo: interactive authentication is required\\n' >&2
    exit 1
    ;;
  *"-S "*"-v")
    IFS= read -r pw
    printf 'attempt\\n' >> ${JSON.stringify(validations)}
    if [ "$pw" = "$FAKE_SUDO_PASSWORD" ]; then
      [ "$FAKE_SUDO_NO_TICKET" = "1" ] || : > ${JSON.stringify(ticket)}
      exit 0
    fi
    printf 'sudo: Sorry, try again.\\n' >&2
    exit 1
    ;;
  *"-n -H -- "*)
    if [ "$FAKE_SUDO_VANISH" = "1" ] && [ ! -f ${JSON.stringify(vanished)} ]; then
      : > ${JSON.stringify(vanished)}
      rm -f ${JSON.stringify(ticket)}
      printf 'sudo: a password is required\\n' >&2
      exit 1
    fi
    if [ "$FAKE_SUDO_OK" = "1" ] || [ -f ${JSON.stringify(ticket)} ]; then
      printf 'sudo notice without a trailing newline' >&2
      shift 3
      exec "$@"
    fi
    printf 'sudo: a password is required\\n' >&2
    exit 1
    ;;
esac
printf 'unsupported sudo invocation\\n' >&2
exit 1
`, { mode: 0o755 })
  const storeFile = join(dir, 'targets.json')
  await writeFile(storeFile, JSON.stringify([{ name: 'dev', backend: 'openssh', ssh: 'fixture', workdir: dir, allow_root: true }]))
  const env = {
    REMOTE_SSH_CONTROL_DIR: join(dir, 'control'), REMOTE_SSH_JOB_DIR: join(dir, 'jobs'),
    REMOTE_SSH_SUDO_CACHE_MS: cacheMs, FAKE_SUDO_OK: '0', FAKE_SUDO_PASSWORD: SECRET,
    FAKE_SUDO_NO_TICKET: noTicket ? '1' : '0',
    FAKE_SUDO_VANISH: vanishingTicket ? '1' : '0',
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  clearAllSudoPasswords()
  const server = createServer({ storeFile })
  const client = new Client({ name: 'sudo-password-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  const call = (name, args) => client.callTool({ name, arguments: args })
  try {
    await run({ dir, ssh, terminal, ticket, validations, call })
  } finally {
    await client.close()
    await server.close()
    clearAllSudoPasswords()
    await terminal.cleanup()
    await ssh.cleanup()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('one password authorizes ssh_root and subsequent calls for two hours', () => fixture(async ({ call, ssh, terminal, ticket }) => {
  assert.equal(sudoCacheTtlMs(), 2 * 60 * 60 * 1000)
  const first = await call('ssh_root', { target: 'dev', command: 'printf first' })
  assert.notEqual(first.isError, true, first.content?.[0]?.text)
  // Prove the cached password, not the remote ticket, authorizes the next call.
  await rm(ticket, { force: true })
  const second = await call('ssh_root', { target: 'dev', command: 'printf second' })
  assert.notEqual(second.isError, true, second.content?.[0]?.text)
  assert.equal((await terminal.readLog()).length, 1)
  assert.equal(sudoCacheSize(), 1)
  const transport = JSON.stringify(await ssh.readLog())
  assert.equal(transport.includes(SECRET), false)
  assert.equal(JSON.stringify([first, second]).includes(SECRET), false)
}))

test('sudo tickets, cached passwords and root job calls renew the idle timeout', t => fixture(async ({ call, terminal, ticket }) => {
  const minute = 60_000
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const root = async () => {
    const result = await call('ssh_root', { target: 'dev', command: 'true' })
    assert.equal(result.structuredContent.exit_code, 0)
    return result.structuredContent.job_id
  }
  const job_id = await root()
  now += 110 * minute
  await root()
  now += 110 * minute
  await rm(ticket)
  await root()
  now += 110 * minute
  await rm(ticket)
  const job = await call('ssh_job', { target: 'dev', principal: 'root', action: 'output', job_id })
  assert.equal(job.structuredContent.exit_code, 0)
  now += 110 * minute
  await rm(ticket)
  await root()
  assert.equal((await terminal.readLog()).length, 1)
  now += 110 * minute
  await call('ssh_bash', { target: 'dev', command: 'true' })
  now += 10 * minute
  await rm(ticket)
  await root()
  assert.equal((await terminal.readLog()).length, 2)
}))

test('expiry and a lost ticket require a fresh prompt', () => fixture(async ({ call, terminal, ticket }) => {
  const first = await call('ssh_root', { target: 'dev', command: 'true' })
  assert.notEqual(first.isError, true, first.content?.[0]?.text)
  await delay(250)
  await rm(ticket, { force: true })
  const second = await call('ssh_root', { target: 'dev', command: 'true' })
  assert.notEqual(second.isError, true, second.content?.[0]?.text)
  assert.equal((await terminal.readLog()).length, 2)
}, { cacheMs: '200' }))

test('a cached password rejected after rotation prompts once and then succeeds', () => fixture(async ({ call, terminal, ticket, validations }) => {
  const first = await call('ssh_root', { target: 'dev', command: 'printf first' })
  assert.notEqual(first.isError, true, first.content?.[0]?.text)
  assert.equal(sudoCacheSize(), 1)
  // Rotate the remote password and expand the ticket: the cached credential is
  // now wrong, so the first call after rotation must recover without a second
  // user retry.
  await rm(ticket, { force: true })
  process.env.FAKE_SUDO_PASSWORD = 'rotated'
  process.env.FAKE_TERMINAL_PASSWORD = 'rotated'
  const second = await call('ssh_root', { target: 'dev', command: 'printf second' })
  assert.notEqual(second.isError, true, second.content?.[0]?.text)
  assert.equal(second.structuredContent.output.trim(), 'second')
  assert.equal((await terminal.readLog()).length, 2, 'the rotated password prompted once')
  assert.equal(sudoCacheSize(), 1)
  // One validation for the first call, one failed cached attempt, one
  // validation for the replacement prompt.
  assert.equal((await readFile(validations, 'utf8')).trim().split('\n').length, 3)
  assert.equal(JSON.stringify(second).includes('rotated'), false)
}))

test('a credential that vanishes between the ticket check and the command is retried, not misreported', () => fixture(async ({ call }) => {
  // The wrapper sees a valid ticket, then sudo is reset by a concurrent
  // process: the command never started, so this is an auth retry, not a lost
  // transport and not a job that may exist.
  const result = await call('ssh_root', { target: 'dev', command: 'printf ok' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.equal(result.structuredContent.output.trim(), 'ok')
  assert.equal(result.structuredContent.status, 'completed')
}, { vanishingTicket: true }))

test('a wrong password is dropped and never starts a job', () => fixture(async ({ call, terminal, dir, validations }) => {
  const failed = await call('ssh_root', { target: 'dev', command: 'id' })
  assert.equal(failed.isError, true)
  assert.equal(failed.structuredContent.error.code, 'SUDO_AUTH_REQUIRED')
  assert.equal(sudoCacheSize(), 0)
  await assert.rejects(stat(join(dir, 'jobs')), { code: 'ENOENT' })
  assert.equal(JSON.stringify(failed).includes('wrong-password'), false)
  assert.equal((await readFile(validations, 'utf8')).trim().split('\n').length, 1, 'the password is verified once')
}, { terminalPassword: 'wrong-password' }))

test('a host that cannot retain a sudo ticket gets a clear diagnosis', () => fixture(async ({ call, dir, validations }) => {
  // The password is valid, but sudo keeps no reusable credential: the
  // post-validation ticket check must fail before a job consumes the password.
  const failed = await call('ssh_root', { target: 'dev', command: 'id' })
  assert.equal(failed.isError, true)
  assert.equal(failed.structuredContent.error.code, 'SUDO_TICKET_UNAVAILABLE')
  assert.equal(failed.structuredContent.error.retry_safe, true)
  await assert.rejects(stat(join(dir, 'jobs')), { code: 'ENOENT' })
  // One verification before caching, one in the job path (which cannot rely
  // on a ticket here); both use the correct password.
  assert.equal((await readFile(validations, 'utf8')).trim().split('\n').length, 2)
}, { noTicket: true }))

test('concurrent misses share one terminal and then use the cache', () => fixture(async ({ call, terminal, validations }) => {
  const [first, second] = await Promise.all([
    call('ssh_root', { target: 'dev', command: 'printf one' }),
    call('ssh_root', { target: 'dev', command: 'printf two' }),
  ])
  assert.notEqual(first.isError, true, first.content?.[0]?.text)
  assert.notEqual(second.isError, true, second.content?.[0]?.text)
  assert.equal((await terminal.readLog()).length, 1)
  assert.equal((await readFile(validations, 'utf8')).trim().split('\n').length, 1, 'one validation for all callers')
  assert.equal(sudoCacheSize(), 1)
}, { terminalDelay: 75 }))
