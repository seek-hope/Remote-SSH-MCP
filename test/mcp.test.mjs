import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, chmod, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createServer } from '../src/server.js'
import { parseTargets } from '../src/target.js'
import { readTargetStoreStrict } from '../src/store.js'
import { ensureControlMaster, shq } from '../src/ssh.js'
import { remoteCommand } from './helpers.mjs'

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url))
const fakeSsh = `#!/usr/bin/env node
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const argv = process.argv.slice(2)
fs.appendFileSync(process.env.REMOTE_TEST_LOG, JSON.stringify({ argv, pid: process.pid }) + '\\n')
if (argv.includes('-G')) { console.log('controlpath ' + process.env.REMOTE_SSH_CONTROL_DIR + '/fake'); process.exit(0) }
if (argv.includes('-O')) {
  if (argv.includes('exit')) fs.rmSync(process.env.REMOTE_TEST_MASTER, { force: true })
  process.exit(fs.existsSync(process.env.REMOTE_TEST_MASTER) || argv.includes('exit') ? 0 : 255)
}
if (argv.includes('-f')) {
  fs.writeFileSync(process.env.REMOTE_TEST_MASTER, '')
  process.exit(0)
}
if (process.env.REMOTE_TEST_AUTH && !fs.existsSync(process.env.REMOTE_TEST_MASTER)) {
  fs.writeSync(2, 'Permission denied (publickey,password).')
  process.exit(255)
}
const command = argv.at(-1)
const child = spawn('bash', ['-c', command], { stdio: 'inherit', env: process.env })
child.on('error', error => { throw error })
child.on('close', code => process.exit(code ?? 1))
`

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-mcp-'))
  const log = join(dir, 'ssh.log')
  const file = join(dir, 'config', 'targets.json')
  await writeFile(join(dir, 'ssh'), fakeSsh)
  await chmod(join(dir, 'ssh'), 0o755)
  const env = {
    PATH: `${dir}:${process.env.PATH}`, REMOTE_SSH_CONTROL_DIR: join(dir, 'control'),
    REMOTE_TEST_LOG: log, REMOTE_TEST_MASTER: join(dir, 'master'), REMOTE_SSH_JOB_DIR: join(dir, 'jobs'),
    REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES: '67108864',
  }
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const client = new Client({ name: 'test', version: '1.0.0' })
  const server = createServer({ storeFile: file })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const call = (name, args, options) => client.callTool({ name, arguments: args }, options)
  const json = async (name, args) => {
    const result = await call(name, args)
    assert.notEqual(result.isError, true, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  try {
    await run({ dir, file, log, env, client, call, json })
  } finally {
    await client.close()
    await server.close()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
}

test('the SDK aborts zero and empty-string request ids', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-cancel-'))
  const server = createServer({ storeFile: join(dir, 'targets.json') })
  try {
    const protocol = server.server
    const aborted = []
    protocol._requestHandlerAbortControllers = new Map([
      [0, { abort: () => aborted.push(0) }],
      ['', { abort: () => aborted.push('') }],
    ])
    await protocol._oncancel({ params: { requestId: 0 } })
    await protocol._oncancel({ params: { requestId: '' } })
    assert.deepEqual(aborted, [0, ''])
  } finally {
    await server.close?.()
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP schemas, target routing, CRUD and file operations', async () => fixture(async ({ dir, file, client, call, json, log }) => {
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(t => t.name).sort(), ['bash', 'edit', 'read', 'ssh_target', 'sudo', 'write'])
  for (const tool of tools.filter(t => t.name !== 'ssh_target')) {
    assert.ok(tool.inputSchema.properties.target, `${tool.name} accepts target`)
    assert.ok(!(tool.inputSchema.required ?? []).includes('target'), `${tool.name} does not require target`)
  }
  for (const tool of tools) {
    assert.ok(!Object.keys(tool.inputSchema.properties).some(key => /password|passphrase/i.test(key)))
  }
  for (const removed of ['remote_ssh_targets', 'glob', 'grep', 'job_output', 'job_kill']) {
    await assert.rejects(client.callTool({ name: removed, arguments: {} }), /not found/)
  }
  const noTargets = await call('read', { file_path: 'x' })
  assert.equal(noTargets.isError, true)
  assert.match(noTargets.content[0].text, /No targets are configured/)
  assert.match((await call('read', { target: 'absent', file_path: 'x' })).content[0].text, /No targets are configured/)
  assert.equal((await call('ssh_target', { action: 'add', ssh: '-oProxyCommand=bad', root: dir })).isError, true)
  const incomplete = await call('ssh_target', { action: 'add', ssh: 'host' })
  assert.equal(incomplete.isError, true)
  assert.match(incomplete.content[0].text, /add requires "ssh" and "root"/)
  assert.deepEqual(await json('ssh_target', { action: 'list' }), { targets: [], storeFile: file })
  assert.equal(await readFile(log, 'utf8').catch(() => ''), '')
  for (const name of ['alpha', 'beta']) {
    await json('ssh_target', { action: 'add', name, ssh: `${name}-host:2200`, root: join(dir, name), create: true, controlPersist: 0 })
  }
  const ambiguous = await call('read', { file_path: 'x' })
  assert.equal(ambiguous.isError, true)
  assert.match(ambiguous.content[0].text, /target is required when multiple targets are configured \(alpha, beta\)/)
  assert.match((await call('read', { target: 'absent', file_path: 'x' })).content[0].text, /Available targets: alpha, beta/)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal((await readTargetStoreStrict(file))[0].port, 2200)
  const args = { target: 'alpha', file_path: "quote'$.txt" }
  assert.notEqual((await call('write', { ...args, content: 'hello 中文\nsecond\n' })).isError, true)
  assert.notEqual((await call('edit', { ...args, old_string: 'hello', new_string: '$& next' })).isError, true)
  assert.match((await call('read', args)).content[0].text, /1\t\$& next 中文/)
  const search = await call('bash', { target: 'alpha', command: 'grep -n second ' + shq(args.file_path) })
  assert.match(search.content[0].text, /2:second/)
  assert.match(search.content[0].text, /\[job_id: /)
  assert.equal((await call('read', { ...args, target: 'beta' })).isError, true)
  assert.match((await call('bash', { target: 'beta', command: 'pwd; exit 7' })).content[0].text, /beta\n\n\[job_id: /)
  assert.equal((await call('read', { ...args, offset: 0 })).isError, true)
  await json('ssh_target', { action: 'update', target: 'alpha', name: 'renamed', port: null })
  assert.equal((await call('read', args)).isError, true)
  assert.equal((await readTargetStoreStrict(file))[0].port, undefined)
  await json('ssh_target', { action: 'remove', target: 'renamed' })
  assert.equal((await json('ssh_target', { action: 'list' })).targets.length, 1)
  // With only one target left, target may be omitted.
  assert.match((await call('bash', { command: 'pwd; exit 7' })).content[0].text, /beta\n\n\[job_id: /)
  const corrupt = '[{"name":"broken"}]'
  await writeFile(file, corrupt)
  assert.equal((await call('ssh_target', { action: 'add', name: 'x', ssh: 'host', root: dir })).isError, true)
  assert.equal(await readFile(file, 'utf8'), corrupt)
}))

test('REMOTE_SSH_DEFAULT_TARGET resolves an omitted target without hiding ambiguity', async () => fixture(async ({ dir, json, call }) => {
  for (const name of ['one', 'two']) {
    await json('ssh_target', { action: 'add', name, ssh: `${name}-host`, root: join(dir, name), create: true, controlPersist: 0 })
  }
  process.env.REMOTE_SSH_DEFAULT_TARGET = 'two'
  try {
    assert.match((await call('bash', { command: 'pwd' })).content[0].text, /two\n\n\[job_id: /)
    // An explicit target still wins over the configured default; surrounding
    // whitespace is harmless.
    assert.match((await call('bash', { target: ' one ', command: 'pwd' })).content[0].text, /one\n\n\[job_id: /)
    process.env.REMOTE_SSH_DEFAULT_TARGET = 'missing'
    const missing = await call('bash', { command: 'pwd' })
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /REMOTE_SSH_DEFAULT_TARGET names "missing".*available targets are: one, two/)
  } finally {
    delete process.env.REMOTE_SSH_DEFAULT_TARGET
  }
  // Clearing the misconfigured default restores the explicit-choice error.
  const ambiguous = await call('bash', { command: 'pwd' })
  assert.equal(ambiguous.isError, true)
  assert.match(ambiguous.content[0].text, /target is required when multiple targets are configured \(one, two\)/)
}))

test('MCP exposes authentication, timeout and job safety guidance in tool metadata', async () => fixture(async ({ client, call, log }) => {
  const { tools } = await client.listTools()
  const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]))
  for (const tool of tools) {
    const patterns = []
    const collect = value => {
      if (Array.isArray(value)) return value.forEach(collect)
      if (!value || typeof value !== 'object') return
      if (typeof value.pattern === 'string') patterns.push(value.pattern)
      for (const [key, child] of Object.entries(value)) if (key !== 'pattern') collect(child)
    }
    collect(tool.inputSchema)
    // Some providers compile `pattern` with RE2/Rust-style engines that reject
    // lookaround and "\0", failing the entire request instead of one field.
    for (const pattern of patterns) {
      assert.doesNotMatch(pattern, /\(\?[=!<]/, `${tool.name} schema pattern uses lookaround: ${pattern}`)
      assert.doesNotMatch(pattern, /\\0/, `${tool.name} schema pattern uses a NUL escape: ${pattern}`)
    }
  }
  const output = byName.bash.inputSchema.properties
  assert.match(output.offset.description, /Byte offset/)
  assert.match(output.limit.description, /bytes.*65536/)
  assert.equal(output.limit.maximum, 65536)
  assert.equal(output.limit.minimum, 4)
  assert.match(output.cleanup.description, /permanently delete/)
  assert.equal(byName.bash.annotations.readOnlyHint, false)
  assert.match(byName.bash.description, /including sudo/)
  assert.match(byName.bash.description, /next_offset/)
  assert.match(byName.sudo.inputSchema.properties.timeoutMs.description, /excluding connection preparation/)
  assert.match(byName.sudo.description, /remote command may continue/)
  assert.match(byName.ssh_target.description, /remove only deletes configuration/)
  assert.match(byName.ssh_target.description, /disconnect may interrupt/)
  assert.match(byName.edit.description, /4 MiB/)
  assert.deepEqual(byName.read.annotations.readOnlyHint, true)
  assert.equal(output.action.enum.length, 4)
  const beforeInvalid = await readFile(log, 'utf8').catch(() => '')
  for (const args of [
    { action: 'output', command: 'true', job_id: '123e4567-e89b-12d3-a456-426614174000' },
    { action: 'start', command: 'true', timeoutMs: 1 },
    { action: 'kill', job_id: '../../bad' },
    { command: 'true', job_id: 'not-a-uuid' },
    { command: 'cat', stdin: 'x'.repeat(4 * 1024 * 1024 + 1) },
  ]) assert.equal((await call('bash', args)).isError, true)
  assert.equal(await readFile(log, 'utf8').catch(() => ''), beforeInvalid, 'invalid actions do not contact SSH')
}))

test('background jobs preserve final output, paginate, survive a client restart and can be killed', async () => fixture(async ({ dir, file, env, call, json }) => {
  await json('ssh_target', { action: 'add', name: 'jobs', ssh: 'job-host', root: dir, controlPersist: 0 })
  const started = JSON.parse((await call('bash', { target: 'jobs', command: "printf 'first-second'; exit 7", run_in_background: true })).content[0].text)
  const args = { target: 'jobs', job_id: started.job_id }
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, '--targets', file], env, stderr: 'pipe' })
  const restarted = new Client({ name: 'restarted', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } })
  try {
    await restarted.connect(transport)
    assert.equal(restarted.getNegotiatedProtocolVersion(), '2026-07-28')
    let result
    for (let i = 0; i < 50; i++) {
      result = JSON.parse((await restarted.callTool({ name: 'bash', arguments: { ...args, action: 'output', limit: 5 } })).content[0].text)
      if (result.status !== 'running') break
      await delay(20)
    }
    assert.equal(result.status, 'completed')
    assert.equal(result.exit_code, 7)
    assert.equal(result.output, 'first')
    assert.equal(result.next_offset, 5)
    assert.equal(result.has_more, true)
    const last = await json('bash', { ...args, action: 'output', offset: result.next_offset, cleanup: true })
    assert.equal(last.output, '-second')
    assert.equal(last.cleaned_up, true)
  } finally {
    await restarted.close()
  }
  const long = JSON.parse((await call('bash', { target: 'jobs', command: 'sleep 30', run_in_background: true })).content[0].text)
  try {
    const killed = await json('bash', { target: 'jobs', action: 'kill', job_id: long.job_id })
    assert.equal(killed.status, 'killed')
  } finally {
    await json('bash', { target: 'jobs', action: 'output', job_id: long.job_id, cleanup: true })
  }
  assert.equal((await call('bash', { target: 'jobs', action: 'kill', job_id: '../../something' })).isError, true)
}))

test('a caller-supplied job id recovers a lost response without rerunning an existing job', async () => fixture(async ({ dir, call, json }) => {
  await json('ssh_target', { action: 'add', name: 'recoverable', ssh: 'recoverable-host', root: dir, controlPersist: 0 })
  const recoverableId = '123e4567-e89b-42d3-a456-426614174000'
  const recoverable = await json('bash', { target: 'recoverable', action: 'start', job_id: recoverableId, command: 'printf recoverable' })
  assert.equal(recoverable.job_id, recoverableId)
  const duplicate = await call('bash', { target: 'recoverable', action: 'start', job_id: recoverableId, command: 'printf must-not-run' })
  assert.equal(duplicate.isError, true, JSON.stringify(duplicate))
  assert.match(duplicate.content[0].text, /already exists.*No new command was started/)
  assert.equal((await json('bash', { target: 'recoverable', action: 'output', job_id: recoverableId, cleanup: true })).output, 'recoverable')
}))

test('password authentication launches a terminal with standard SSH flags and reuses its master', async () => fixture(async ({ dir, log }) => {
  const terminal = join(dir, 'terminal.cjs')
  await writeFile(terminal, `const { spawnSync } = require('node:child_process'); const fs = require('node:fs'); const command = process.argv.at(-1); fs.writeFileSync(${JSON.stringify(join(dir, 'terminal-command'))}, command); const r = spawnSync('bash', ['-c', command], { stdio: 'ignore' }); process.exit(r.status ?? 1);`)
  process.env.REMOTE_SSH_TERMINAL = `${process.execPath} ${terminal}`
  process.env.REMOTE_TEST_AUTH = '1'
  try {
    const target = { name: 'password-host', ssh: 'password-host', root: dir }
    const ready = await ensureControlMaster(target)
    assert.equal(ready.ok, true, JSON.stringify(ready))
    assert.equal(ready.mode, 'terminal')
    assert.equal((await ensureControlMaster(target)).mode, 'reused')
    const command = await readFile(join(dir, 'terminal-command'), 'utf8')
    assert.match(command, /BatchMode=no/)
    assert.match(command, /StrictHostKeyChecking=ask/)
    assert.match(command, /-f.*-N/)
    assert.doesNotMatch(command, /ASKPASS|SECRET|password=/)
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(calls.filter(c => c.argv.includes('-f')).length, 1)
    assert.ok(calls.some(c => c.argv.includes('BatchMode=yes') && c.argv.includes('StrictHostKeyChecking=yes')))
  } finally {
    delete process.env.REMOTE_SSH_TERMINAL
    delete process.env.REMOTE_TEST_AUTH
  }
}))

test('target validation rejects duplicates and secrets; paths and IPv6 normalize', () => {
  assert.throws(() => parseTargets([{ ssh: 'h', root: '/r', password: 'never-store' }]))
  assert.throws(() => parseTargets([{ name: 'x', ssh: 'a', root: '/r' }, { name: 'x', ssh: 'b', root: '/r' }]), /Duplicate/)
  assert.throws(() => parseTargets([{ ssh: 'h', root: '/r/../x' }]))
  const [target] = parseTargets([{ ssh: 'user@[::1]:2222', root: '//srv/./proj/' }])
  assert.equal(target.ssh, 'user@::1')
  assert.equal(target.port, 2222)
  assert.equal(target.root, '/srv/proj')
})

test('MCP cancellation reaches the SSH subprocess', async () => fixture(async ({ dir, json, call, log }) => {
  await json('ssh_target', { action: 'add', name: 'cancel', ssh: 'cancel-host', root: dir, controlPersist: 0 })
  const controller = new AbortController()
  const running = call('bash', { target: 'cancel', command: 'sleep 1.5' }, { signal: controller.signal }).catch(error => error)
  let pid
  try {
    for (let i = 0; i < 100; i++) {
      const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
      pid = calls.find(row => !row.argv.includes('-O') && !row.argv.includes('-G') && !row.argv.includes('-f') && remoteCommand(row.argv).includes('python3 -I -X utf8 -c'))?.pid
      if (pid) break
      await delay(10)
    }
    assert.ok(pid, 'SSH subprocess started')
    controller.abort()
    assert.ok(await running instanceof Error)
    let exited = false
    for (let i = 0; i < 100 && !exited; i++) {
      try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') exited = true; else throw error }
      if (!exited) await delay(10)
    }
    assert.ok(exited, 'Cancellation killed the local SSH client')
  } finally {
    controller.abort()
    await running
  }
}))

test('independent stdio clients isolate a cancelled long request from other jobs', async () => fixture(async ({ dir, file, env, json, log }) => {
  await writeFile(env.REMOTE_TEST_MASTER, '')
  for (const [name, ssh] of [['alpha', 'shared-host'], ['alpha-other-root', 'shared-host'], ['beta', 'other-host']]) {
    await json('ssh_target', { action: 'add', name, ssh, root: join(dir, name), create: true })
  }
  const clients = [0, 1].map(i => new Client({ name: `agent-${i}`, version: '1' }, { versionNegotiation: { mode: 'auto' } }))
  const controller = new AbortController()
  const release = join(dir, 'release')
  try {
    await Promise.all(clients.map(client => client.connect(new StdioClientTransport({
      command: process.execPath, args: [CLI, '--targets', file], env, stderr: 'pipe',
    }))))
    const started = JSON.parse((await clients[0].callTool({ name: 'bash', arguments: {
      target: 'alpha', action: 'start', command: `while [ ! -f ${shq(release)} ]; do sleep 0.02; done; printf cancelled-job`,
    } })).content[0].text)
    assert.ok(started.job_id)
    const cancelled = clients[0].callTool({ name: 'bash', arguments: {
      target: 'alpha', action: 'output', job_id: started.job_id,
    } }, { signal: controller.signal }).catch(error => error)
    const others = ['beta', 'alpha-other-root', 'alpha'].map((target, i) => clients[i % 2].callTool({ name: 'bash', arguments: {
      target, command: `printf other-${i}`,
    } }))
    controller.abort()
    assert.ok(await cancelled instanceof Error)
    for (const [i, result] of (await Promise.all(others)).entries()) {
      assert.notEqual(result.isError, true)
      assert.match(result.content[0].text, new RegExp(`other-${i}`))
    }
    await writeFile(release, '')
    let result
    for (let i = 0; i < 100; i++) {
      result = JSON.parse((await clients[1].callTool({ name: 'bash', arguments: {
        target: 'alpha', action: 'output', job_id: started.job_id,
      } })).content[0].text)
      if (result.status !== 'running') break
      await delay(20)
    }
    assert.equal(result.status, 'completed')
    assert.equal(result.output, 'cancelled-job')
    await json('bash', { target: 'alpha', action: 'output', job_id: started.job_id, cleanup: true })
  } finally {
    controller.abort()
    await writeFile(release, '')
    await Promise.all(clients.map(client => client.close()))
  }
}))

test('stdio supports legacy MCP initialization and keeps stdout protocol-only', async () => {
  const child = spawn(process.execPath, [CLI])
  const exited = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject) })
  let buffer = ''
  const responses = []
  child.stdout.on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      responses.push(JSON.parse(buffer.slice(0, newline)))
      buffer = buffer.slice(newline + 1)
    }
  })
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy', version: '1' } } })
    for (let i = 0; i < 100 && !responses.some(r => r.id === 1); i++) await delay(10)
    const initialized = responses.find(r => r.id === 1)?.result
    assert.equal(initialized.serverInfo.name, 'remote-ssh')
    assert.match(initialized.instructions, /Use the sudo tool for password authentication/)
    assert.match(initialized.instructions, /never accepted in tool arguments, logs or chat/)
    assert.match(initialized.instructions, /Connection preparation precedes/)
    assert.match(initialized.instructions, /Inspect remote state before retrying side effects/)
    assert.match(initialized.instructions, /has_more:false alone does not prove completion/)
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    for (let i = 0; i < 100 && !responses.some(r => r.id === 2); i++) await delay(10)
    assert.equal(responses.find(r => r.id === 2)?.result.tools.length, 6)
  } finally {
    child.stdin.end()
    const deadline = setTimeout(() => child.kill('SIGKILL'), 2000)
    await exited
    clearTimeout(deadline)
  }
})

test('MCP sudo preserves isError and plain text output on nonzero exit', async () => fixture(async ({ dir, call, json }) => {
  await writeFile(join(dir, 'sudo'), `#!/bin/sh
for a in "$@"; do if [ "$a" = "-v" ]; then exit 0; fi; done
while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done
if [ "$1" = "--" ]; then shift; fi
exec "$@"
`, { mode: 0o755 })
  await json('ssh_target', { action: 'add', name: 'rootbox', ssh: 'root-host', root: dir, controlPersist: 0 })
  const failed = await call('sudo', { target: 'rootbox', command: 'printf partial-out; printf partial-err >&2; exit 42' })
  assert.equal(failed.isError, true)
  const text = failed.content[0].text
  assert.doesNotMatch(text, /^\s*\{/)
  assert.match(text, /partial-out/)
  assert.match(text, /partial-err/)
  assert.match(text, /exit code: 42/)
}))

test('invalid read, write, edit, and sudo arguments fail pre-flight without contacting SSH', async () => fixture(async ({ dir, call, json, log }) => {
  await json('ssh_target', { action: 'add', name: 'preflight', ssh: 'preflight-host', root: dir, controlPersist: 0 })
  const before = await readFile(log, 'utf8').catch(() => '')
  for (const [tool, args] of [
    ['read', { target: 'preflight', file_path: 'bad\ud800.txt' }],
    ['read', { target: 'preflight', file_path: '' }],
    ['write', { target: 'preflight', file_path: 'bad\ud800.txt', content: 'ok' }],
    ['write', { target: 'preflight', file_path: 'ok.txt', content: 'bad\ud800' }],
    ['write', { target: 'preflight', file_path: 'big.txt', content: 'x'.repeat(8 * 1024 * 1024 + 1) }],
    ['edit', { target: 'preflight', file_path: 'bad\ud800.txt', old_string: 'a', new_string: 'b' }],
    ['edit', { target: 'preflight', file_path: 'ok.txt', old_string: '', new_string: 'b' }],
    ['sudo', { target: 'preflight', command: 'echo \ud800' }],
    ['sudo', { target: 'preflight', command: 'true', workdir: 'bad\ud800' }],
  ]) {
    const result = await call(tool, args)
    assert.equal(result.isError, true, `${tool} ${JSON.stringify(args)} should fail`)
  }
  assert.equal(await readFile(log, 'utf8').catch(() => ''), before, 'pre-flight validation never spawns SSH')
}))

test('target validation blocks bracket option bypasses, malformed user@host, and conflicting ports; ssh_target checks action fields', async () => fixture(async ({ dir, call, json }) => {
  for (const bad of [
    { ssh: '[-oProxyCommand=evil]:22', root: '/' },
    { ssh: '[-foo]', root: '/' },
    { ssh: 'user@', root: '/' },
    { ssh: '@host', root: '/' },
    { ssh: 'host:2200', port: 2222, root: '/' },
  ]) {
    assert.throws(() => parseTargets([bad]), `should reject ${JSON.stringify(bad)}`)
  }
  const [zone] = parseTargets([{ ssh: 'user@[fe80::1%eth0]:2222', root: '/' }])
  assert.equal(zone.ssh, 'user@fe80::1%eth0')
  assert.equal(zone.port, 2222)
  const [matching] = parseTargets([{ ssh: 'host:2200', port: 2200, root: '/' }])
  assert.equal(matching.ssh, 'host')
  assert.equal(matching.port, 2200)

  await json('ssh_target', { action: 'add', name: 'box', ssh: 'box-host', root: dir, controlPersist: 0 })
  for (const badManage of [
    { action: 'list', target: 'box' },
    { action: 'add', target: 'box', ssh: 'h2', root: dir },
    { action: 'remove', target: 'box', root: dir },
    { action: 'status', target: 'box', port: 22 },
    { action: 'update', target: 'box' },
  ]) {
    const result = await call('ssh_target', badManage)
    assert.equal(result.isError, true, `should reject ${JSON.stringify(badManage)}`)
  }
}))
