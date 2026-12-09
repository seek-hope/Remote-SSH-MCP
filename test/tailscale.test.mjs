import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createServer } from '../src/server.js'
import { discoverTargets, inspectTargets } from '../src/registry.js'
import { installLocalSsh } from './helpers.mjs'

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-v3-tailscale-'))
  const ssh = await installLocalSsh()
  const statusFile = join(dir, 'status.json')
  const status = {
    BackendState: 'Running',
    Self: { DNSName: 'local.example.ts.net.', HostName: 'local', Online: true, OS: 'linux', TailscaleIPs: ['100.64.0.1'] },
    Peer: {
      dev: { DNSName: 'dev.example.ts.net.', HostName: 'dev', Online: true, OS: 'linux', TailscaleIPs: ['100.64.0.2'], Tags: ['tag:dev'] },
    },
  }
  await writeFile(statusFile, JSON.stringify(status))
  const tailscale = join(ssh.dir, 'tailscale')
  await writeFile(tailscale, `#!${process.execPath}
const fs = require('node:fs')
if (process.env.FAKE_TAILSCALE_FAIL) { fs.writeSync(2, 'tailscaled is not running'); process.exit(1) }
fs.writeSync(1, fs.readFileSync(process.env.FAKE_TAILSCALE_FILE, 'utf8'))
`, { mode: 0o755 })
  await chmod(tailscale, 0o755)
  const storeFile = join(dir, 'targets.json')
  await writeFile(storeFile, JSON.stringify([{ name: 'dev', backend: 'tailscale', node: 'dev.example.ts.net', user: 'developer', workdir: dir, allow_root: true }]))
  const env = {
    FAKE_TAILSCALE_FILE: statusFile,
    REMOTE_SSH_CONTROL_DIR: join(dir, 'control'),
    REMOTE_SSH_JOB_DIR: join(dir, 'jobs'),
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const server = createServer({ storeFile })
  const client = new Client({ name: 'tailscale-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  const call = (name, args) => client.callTool({ name, arguments: args })
  try {
    await run({ dir, statusFile, storeFile, status, call, ssh })
  } finally {
    await client.close()
    await server.close()
    await ssh.cleanup()
    for (const [key, before] of Object.entries(previous)) {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('discovers Tailscale nodes without adding targets implicitly', () => fixture(async ({ call }) => {
  const result = await call('ssh_targets', { action: 'discover' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.equal(result.structuredContent.backend_state, 'Running')
  assert.equal(result.structuredContent.nodes.length, 2)
  assert.equal(result.structuredContent.configured_targets.length, 1)
  assert.equal(result.structuredContent.nodes.find(node => node.host_name === 'dev').tags[0], 'tag:dev')
}))

test('status reports ControlMaster and Tailscale state independently', () => fixture(async ({ call }) => {
  const result = await call('ssh_targets', { action: 'status', target: 'dev' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  const target = result.structuredContent.targets[0]
  assert.equal(target.control_master_active, false)
  assert.equal(target.tailscale.available, true)
  assert.equal(target.tailscale.node.online, true)
}))

test('status uses the same canonical endpoint as command execution', () => fixture(async ({ call, storeFile, ssh }) => {
  const targets = JSON.parse(await readFile(storeFile, 'utf8'))
  targets[0].node = 'dev'
  await writeFile(storeFile, JSON.stringify(targets))
  const result = await call('ssh_targets', { action: 'status', target: 'dev' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  const check = (await ssh.readLog()).find(args => args.includes('-O') && args.includes('check'))
  assert.ok(check)
  assert.ok(check.includes('HostName=dev.example.ts.net'))
  assert.ok(check.includes('ProxyJump=none'), 'the -O check resolves the same socket as commands')
  assert.equal(check[check.indexOf('-p') + 1], '22')
}))

test('a verified target pins the canonical Tailscale DNS name and port 22', () => fixture(async ({ call, ssh }) => {
  const result = await call('ssh_bash', { target: 'dev', command: 'true' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  const command = (await ssh.readLog()).find(args => args.includes('developer@dev.example.ts.net') && args.includes('-T'))
  assert.ok(command)
  assert.ok(command.includes('HostName=dev.example.ts.net'))
  assert.ok(command.includes('ProxyJump=none'))
  assert.ok(command.includes('ProxyCommand=none'))
  assert.equal(command[command.indexOf('-p') + 1], '22')
}))

test('a non-tailnet destination is rejected before any SSH process starts', () => fixture(async ({ call, statusFile, status, ssh }) => {
  status.Peer.dev.DNSName = 'other.example.ts.net.'
  status.Peer.dev.HostName = 'other'
  status.Peer.dev.TailscaleIPs = ['100.64.0.99']
  await writeFile(statusFile, JSON.stringify(status))
  const result = await call('ssh_read', { target: 'dev', file_path: '/etc/passwd' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'TAILSCALE_NODE_NOT_FOUND')
  assert.equal((await ssh.readLog()).length, 0)
}))

test('an offline destination produces a targeted recovery error before SSH starts', () => fixture(async ({ call, statusFile, status, ssh }) => {
  status.Peer.dev.Online = false
  await writeFile(statusFile, JSON.stringify(status))
  process.env.FAKE_SSH_FAIL_MATCH = 'true'
  process.env.FAKE_SSH_FAIL_EXIT = '255'
  process.env.FAKE_SSH_FAIL_STDERR = 'Connection timed out'
  const result = await call('ssh_read', { target: 'dev', file_path: 'README.md' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'TAILSCALE_NODE_OFFLINE')
  assert.equal(result.structuredContent.error.retry_safe, true)
  assert.equal((await ssh.readLog()).length, 0)
  delete process.env.FAKE_SSH_FAIL_MATCH
  delete process.env.FAKE_SSH_FAIL_EXIT
  delete process.env.FAKE_SSH_FAIL_STDERR
}))

test('root authorization URLs are surfaced before command execution', () => fixture(async ({ call }) => {
  process.env.FAKE_SSH_FAIL_MATCH = 'python3 -I'
  process.env.FAKE_SSH_FAIL_EXIT = '255'
  process.env.FAKE_SSH_FAIL_STDERR = 'Tailscale SSH check required: https://login.tailscale.com/a/test-token.\n'
  const result = await call('ssh_root', { target: 'dev', command: 'apt-get update' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'AUTH_REQUIRED')
  assert.equal(result.structuredContent.error.retry_safe, true)
  assert.equal(result.structuredContent.error.details.authorization_url, 'https://login.tailscale.com/a/test-token')
  delete process.env.FAKE_SSH_FAIL_MATCH
  delete process.env.FAKE_SSH_FAIL_EXIT
  delete process.env.FAKE_SSH_FAIL_STDERR
}))

test('a streaming authorization URL returns immediately while the SSH pipe remains open', () => fixture(async ({ call }) => {
  process.env.FAKE_SSH_FAIL_MATCH = 'python3 -I'
  process.env.FAKE_SSH_FAIL_EXIT = '255'
  process.env.FAKE_SSH_FAIL_STDERR = 'Authorize at https://login.tailscale.com/a/streaming-token\n'
  process.env.FAKE_SSH_HOLD_STDERR = '1'
  const started = Date.now()
  const result = await call('ssh_root', { target: 'dev', command: 'id' })
  assert.ok(Date.now() - started < 1500, 'must not wait for the held SSH pipe or command timeout')
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'AUTH_REQUIRED')
  assert.equal(result.structuredContent.error.details.authorization_url, 'https://login.tailscale.com/a/streaming-token')
  delete process.env.FAKE_SSH_FAIL_MATCH
  delete process.env.FAKE_SSH_FAIL_EXIT
  delete process.env.FAKE_SSH_FAIL_STDERR
  delete process.env.FAKE_SSH_HOLD_STDERR
}))

test('Tailscale policy denial is distinct from a remote command failure', () => fixture(async ({ call }) => {
  process.env.FAKE_SSH_FAIL_MATCH = 'python3 -I'
  process.env.FAKE_SSH_FAIL_EXIT = '255'
  process.env.FAKE_SSH_FAIL_STDERR = 'Permission denied (tailscale).'
  const result = await call('ssh_root', { target: 'dev', command: 'id' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'ACL_DENIED')
  assert.equal(result.structuredContent.error.retry_safe, true)
  delete process.env.FAKE_SSH_FAIL_MATCH
  delete process.env.FAKE_SSH_FAIL_EXIT
  delete process.env.FAKE_SSH_FAIL_STDERR
}))

test('discovery and status preserve cancellation', () => fixture(async ({ storeFile }) => {
  for (const [name, operation] of [
    ['discover', signal => discoverTargets(storeFile, signal)],
    ['status', signal => inspectTargets(storeFile, undefined, signal)],
  ]) {
    const controller = new AbortController()
    controller.abort()
    const error = await operation(controller.signal).then(() => undefined, error => error)
    assert.equal(error?.code, 'ABORTED', name)
  }
}))

test('status aborts while waiting for an SSH control check', () => fixture(async ({ storeFile }) => {
  process.env.FAKE_SSH_O_DELAY_MS = '200'
  const controller = new AbortController()
  const pending = inspectTargets(storeFile, undefined, controller.signal)
  setTimeout(() => controller.abort(), 30)
  const error = await pending.then(() => undefined, error => error)
  assert.equal(error?.code, 'ABORTED')
  delete process.env.FAKE_SSH_O_DELAY_MS
}))

test('discovery reports an unavailable local Tailscale daemon', () => fixture(async ({ call }) => {
  process.env.FAKE_TAILSCALE_FAIL = '1'
  const result = await call('ssh_targets', { action: 'discover' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'TAILSCALE_UNAVAILABLE')
  assert.equal(result.structuredContent.error.retry_safe, true)
  delete process.env.FAKE_TAILSCALE_FAIL
}))

test('a short node name resolves to its MagicDNS label, never a same-named OS host', () => fixture(async ({ call, statusFile, status, storeFile, ssh }) => {
  status.Peer.one = { DNSName: 'ubuntu-1.example.ts.net.', HostName: 'ubuntu', Online: true, OS: 'linux', TailscaleIPs: ['100.64.0.10'] }
  status.Peer.two = { DNSName: 'ubuntu.example.ts.net.', HostName: 'ubuntu', Online: true, OS: 'linux', TailscaleIPs: ['100.64.0.11'] }
  await writeFile(statusFile, JSON.stringify(status))
  const targets = JSON.parse(await readFile(storeFile, 'utf8'))
  targets[0].node = 'ubuntu'
  await writeFile(storeFile, JSON.stringify(targets))
  const result = await call('ssh_bash', { target: 'dev', command: 'true' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.equal(result.structuredContent.target, 'dev')
  const command = (await ssh.readLog()).find(args => args.includes('developer@ubuntu.example.ts.net'))
  assert.ok(command, 'the exact MagicDNS label wins over the shared OS hostname')
}))

test('an ambiguous node name is an error instead of a silent choice', () => fixture(async ({ call, statusFile, status, storeFile }) => {
  status.Peer.one = { DNSName: 'ubuntu-1.example.ts.net.', HostName: 'shared', Online: true, OS: 'linux', TailscaleIPs: ['100.64.0.10'] }
  status.Peer.two = { DNSName: 'ubuntu-2.example.ts.net.', HostName: 'shared', Online: true, OS: 'linux', TailscaleIPs: ['100.64.0.11'] }
  await writeFile(statusFile, JSON.stringify(status))
  const targets = JSON.parse(await readFile(storeFile, 'utf8'))
  targets[0].node = 'shared'
  await writeFile(storeFile, JSON.stringify(targets))
  const result = await call('ssh_bash', { target: 'dev', command: 'true' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'TAILSCALE_NODE_AMBIGUOUS')
  assert.match(result.structuredContent.error.message, /ubuntu-1\.example\.ts\.net, ubuntu-2\.example\.ts\.net/)
}))
