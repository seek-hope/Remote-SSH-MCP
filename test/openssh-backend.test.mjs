import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createServer } from '../src/server.js'
import { remoteFailure } from '../src/registry.js'
import { installLocalSsh, remoteCommand } from './helpers.mjs'

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-openssh-backend-'))
  const ssh = await installLocalSsh()
  const sudoLog = join(dir, 'sudo.log')
  await writeFile(join(ssh.dir, 'sudo'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sudoLog)}
case "$*" in
  *"-n -v")
    if [ "$FAKE_SUDO_OK" = "1" ]; then exit 0; fi
    printf 'sudo: a password is required\\n' >&2
    exit 1
    ;;
  *"-n -H -- "*)
    shift 3
    exec "$@"
    ;;
esac
printf 'unsupported sudo invocation\\n' >&2
exit 1
`, { mode: 0o755 })
  const storeFile = join(dir, 'targets.json')
  await writeFile(storeFile, JSON.stringify([{ name: 'dev', backend: 'openssh', ssh: 'fixture', workdir: dir, allow_root: true }]))
  const env = {
    REMOTE_SSH_CONTROL_DIR: join(dir, 'control'), REMOTE_SSH_JOB_DIR: join(dir, 'jobs'), FAKE_SUDO_OK: '1',
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const server = createServer({ storeFile })
  const client = new Client({ name: 'openssh-backend-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  const call = (name, args) => client.callTool({ name, arguments: args })
  try {
    await run({ dir, ssh, sudoLog, call })
  } finally {
    await client.close()
    await server.close()
    await ssh.cleanup()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('OpenSSH targets preserve proxy settings and expose their backend', () => fixture(async ({ call, ssh }) => {
  const listed = await call('ssh_targets', {})
  assert.equal(listed.structuredContent.targets[0].backend, 'openssh')
  assert.equal(listed.structuredContent.targets[0].ssh, 'fixture')
  const result = await call('ssh_bash', { target: 'dev', command: 'printf ordinary' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  const command = (await ssh.readLog()).find(args => args.includes('-T'))
  assert.ok(command)
  assert.equal(command.includes('ProxyJump=none'), false)
  assert.equal(command.includes('ProxyCommand=none'), false)
}))

test('OpenSSH connection failures never use Tailscale diagnostics', () => fixture(async ({ call }) => {
  process.env.FAKE_SSH_FAIL_MATCH = 'true'
  process.env.FAKE_SSH_FAIL_EXIT = '255'
  process.env.FAKE_SSH_FAIL_STDERR = 'Permission denied (publickey).'
  const result = await call('ssh_bash', { target: 'dev', command: 'id' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'SSH_AUTH_FAILED')
  assert.doesNotMatch(result.structuredContent.error.message, /Tailscale|undefined/)
  delete process.env.FAKE_SSH_FAIL_MATCH
  delete process.env.FAKE_SSH_FAIL_EXIT
  delete process.env.FAKE_SSH_FAIL_STDERR
}))

test('OpenSSH root preflights and runs through sudo -n', () => fixture(async ({ call, sudoLog, ssh }) => {
  const result = await call('ssh_root', { target: 'dev', command: 'printf privileged' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.equal(result.structuredContent.principal, 'root')
  const preflight = (await ssh.readLog()).map(remoteCommand).find(command => command.includes('__REMOTE_SSH_SUDO_AUTH__') && command.includes('sudo -n -H -- python3'))
  assert.ok(preflight)
  assert.match(preflight, /__remote_ssh_status=\$\?; exit "\$__remote_ssh_status"$/)
  const log = await readFile(sudoLog, 'utf8')
  assert.match(log, /-n -v/)
  assert.match(log, /-n -H -- python3/)
  const output = await call('ssh_job', { target: 'dev', principal: 'root', action: 'output', job_id: result.structuredContent.job_id })
  assert.equal(output.structuredContent.output, 'privileged')
}))

test('sudo authentication failure happens before creating a job', () => fixture(async ({ dir, call }) => {
  process.env.FAKE_SUDO_OK = '0'
  process.env.REMOTE_SSH_TERMINAL = 'false'
  const result = await call('ssh_root', { target: 'dev', command: 'id' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'SUDO_AUTH_REQUIRED')
  assert.equal(result.structuredContent.error.retry_safe, true)
  await assert.rejects(stat(join(dir, 'jobs')), { code: 'ENOENT' })
  delete process.env.REMOTE_SSH_TERMINAL
}))

test('non-Linux remotes fail before user command execution', async () => {
  const cause = new Error("FileNotFoundError: [Errno 2] No such file or directory: '/proc/self/stat'")
  cause.code = 'REMOTE_HELPER_FAILED'
  const error = await remoteFailure(cause, { name: 'mac', backend: 'openssh' })
  assert.equal(error.code, 'REMOTE_PLATFORM_UNSUPPORTED')
  assert.equal(error.retrySafe, true)
  assert.match(error.message, /user command was not started/)
})

test('a direct root SSH identity does not invoke sudo', () => fixture(async ({ call, sudoLog }) => {
  process.env.FAKE_SSH_IDENTITY_USER = 'root'
  const result = await call('ssh_root', { target: 'dev', command: 'printf direct' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  await assert.rejects(readFile(sudoLog, 'utf8'), { code: 'ENOENT' })
  delete process.env.FAKE_SSH_IDENTITY_USER
}))

test('a root login is gated by allow_root for every tool, not only ssh_root', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-root-login-'))
  const ssh = await installLocalSsh()
  const storeFile = join(dir, 'targets.json')
  await writeFile(storeFile, JSON.stringify([{ name: 'rootbox', backend: 'openssh', ssh: 'fixture', workdir: dir, allow_root: false }]))
  const previous = process.env.REMOTE_SSH_CONTROL_DIR
  process.env.REMOTE_SSH_CONTROL_DIR = join(dir, 'control')
  process.env.FAKE_SSH_IDENTITY_USER = 'root'
  const server = createServer({ storeFile })
  const client = new Client({ name: 'root-login-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  try {
    for (const [name, args] of [
      ['ssh_bash', { target: 'rootbox', command: 'id' }],
      ['ssh_read', { target: 'rootbox', file_path: 'README.md' }],
      ['ssh_root', { target: 'rootbox', command: 'id' }],
    ]) {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true)
      assert.equal(result.structuredContent.error.code, 'ROOT_DISABLED')
      assert.match(result.structuredContent.error.message, /allow_root/)
    }
    // Status reports the same refusal instead of a healthy target, so an
    // operator diagnosing the target sees why every tool refuses it.
    const status = await client.callTool({ name: 'ssh_targets', arguments: { action: 'status', target: 'rootbox' } })
    const reported = status.structuredContent.targets[0]
    assert.equal(reported.endpoint_error.code, 'ROOT_DISABLED')
    assert.equal(reported.control_master_active, false)
    assert.equal(reported.resolved, undefined)
  } finally {
    await client.close()
    await server.close()
    await ssh.cleanup()
    delete process.env.FAKE_SSH_IDENTITY_USER
    if (previous === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('a root login works when allow_root is omitted, because it defaults to true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-root-default-'))
  const ssh = await installLocalSsh()
  const storeFile = join(dir, 'targets.json')
  await writeFile(storeFile, JSON.stringify([{ name: 'rootbox', backend: 'openssh', ssh: 'fixture', workdir: dir }]))
  const previous = process.env.REMOTE_SSH_CONTROL_DIR
  process.env.REMOTE_SSH_CONTROL_DIR = join(dir, 'control')
  process.env.FAKE_SSH_IDENTITY_USER = 'root'
  const server = createServer({ storeFile })
  const client = new Client({ name: 'root-default-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  try {
    const listed = await client.callTool({ name: 'ssh_targets', arguments: {} })
    assert.equal(listed.structuredContent.targets[0].allow_root, true)
    const bash = await client.callTool({ name: 'ssh_bash', arguments: { target: 'rootbox', command: 'id -un' } })
    assert.notEqual(bash.isError, true, bash.content?.[0]?.text)
    assert.equal(bash.structuredContent.root_mode, 'direct')
    const output = await client.callTool({ name: 'ssh_job', arguments: { target: 'rootbox', principal: 'root', action: 'output', job_id: bash.structuredContent.job_id } })
    assert.equal(output.structuredContent.output, bash.structuredContent.output)
  } finally {
    await client.close()
    await server.close()
    await ssh.cleanup()
    delete process.env.FAKE_SSH_IDENTITY_USER
    if (previous === undefined) delete process.env.REMOTE_SSH_CONTROL_DIR
    else process.env.REMOTE_SSH_CONTROL_DIR = previous
    await rm(dir, { recursive: true, force: true })
  }
})
