import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createServer } from '../src/server.js'
import { installLocalSsh } from './helpers.mjs'

const NAMES = ['ssh_targets', 'ssh_glob', 'ssh_grep', 'ssh_read', 'ssh_write', 'ssh_edit', 'ssh_bash', 'ssh_root', 'ssh_job']

async function fixture(run, { allowRoot = true, target = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-v3-mcp-'))
  const ssh = await installLocalSsh()
  const file = join(dir, 'targets.json')
  if (target) await writeFile(file, JSON.stringify([{ name: 'dev', backend: 'tailscale', node: 'dev.example.ts.net', user: 'developer', workdir: dir, allow_root: allowRoot }]))
  const env = {
    REMOTE_SSH_CONTROL_DIR: join(dir, 'control'),
    REMOTE_SSH_JOB_DIR: join(dir, 'jobs'),
    REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES: '67108864',
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const server = createServer({ storeFile: file, verifyEndpoint: async target => target })
  const client = new Client({ name: 'v3-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const call = (name, args) => client.callTool({ name, arguments: args })
  const value = async (name, args) => {
    const result = await call(name, args)
    assert.notEqual(result.isError, true, result.content?.[0]?.text)
    assert.equal(result.structuredContent?.ok, true)
    return result.structuredContent
  }
  try {
    await run({ dir, file, ssh, client, call, value })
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

test('publishes nine agent-first tools with explicit targets and structured outputs', () => fixture(async ({ client }) => {
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name), NAMES)
  assert.match(client.getInstructions(), /Use remote-ssh tools for every operation on a remote server/)
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.startsWith('Use'), `${tool.name} description should start with selection guidance`)
    assert.ok(tool.outputSchema)
    if (tool.name === 'ssh_targets') continue
    assert.ok(tool.inputSchema.required.includes('target'), `${tool.name} must require target`)
    assert.ok(tool.inputSchema.properties.target.description.includes('ssh_targets'))
  }
  for (const name of ['ssh_targets', 'ssh_glob', 'ssh_grep', 'ssh_read']) {
    const tool = tools.find(entry => entry.name === name)
    assert.equal(tool.annotations.readOnlyHint, true)
    assert.equal(tool.annotations.destructiveHint, false)
  }
  assert.equal(tools.find(tool => tool.name === 'ssh_bash').inputSchema.required.includes('command'), true)
  const jobOutput = tools.find(tool => tool.name === 'ssh_job').outputSchema.properties
  for (const field of ['output_limit_bytes', 'log_bytes', 'read_offset', 'next_call', 'cleanup_offset']) assert.ok(jobOutput[field], `missing ${field} in ssh_job output schema`)
}))

test('target listing, validation, and recovery are structured', () => fixture(async ({ value, call, file }) => {
  const listed = await value('ssh_targets', {})
  assert.equal(listed.targets.length, 1)
  assert.deepEqual(Object.keys(listed.targets[0]).sort(), ['allow_root', 'backend', 'name', 'node', 'user', 'workdir'])
  assert.equal('ssh' in listed.targets[0], false)
  assert.equal(listed.store_file, file)

  const missing = await call('ssh_read', { target: 'unknown', file_path: 'README.md' })
  assert.equal(missing.isError, true)
  assert.equal(missing.structuredContent.ok, false)
  assert.equal(missing.structuredContent.error.code, 'TARGET_NOT_FOUND')
  assert.equal(missing.structuredContent.error.retry_safe, true)
  assert.equal(missing.structuredContent.error.recovery.tool, 'ssh_targets')

  for (const [name, args] of [
    ['ssh_read', { file_path: 'missing-target.txt' }],
    ['ssh_read', { target: 'dev', file_path: 'x', offset: 0 }],
    ['ssh_read', { target: 'dev', file_path: 'x', unknown: true }],
  ]) {
    const invalid = await call(name, args)
    assert.equal(invalid.isError, true)
    assert.equal(invalid.structuredContent.ok, false)
    assert.equal(invalid.structuredContent.error.code, 'INVALID_ARGUMENTS')
    assert.equal(invalid.structuredContent.error.retry_safe, true)
  }
  const badAction = await call('ssh_bash', { target: 'dev', action: 'start', timeout_ms: 1, command: 'true' })
  assert.equal(badAction.isError, true)
  assert.equal(badAction.structuredContent.error.code, 'INVALID_ARGUMENTS')

  await writeFile(file, JSON.stringify([{ name: 'old', ssh: 'user@host', root: '/' }]))
  const oldConfig = await call('ssh_targets', {})
  assert.equal(oldConfig.isError, true)
  assert.equal(oldConfig.structuredContent.error.code, 'CONFIG_INVALID')
  assert.equal(oldConfig.structuredContent.error.retry_safe, true)
  assert.match(oldConfig.structuredContent.error.message, /invalid target/)
}))

test('a tail is returned by the original helper with no second SSH request', () => fixture(async ({ value, ssh }) => {
  for (const tail of [true, false]) {
    const result = await value('ssh_bash', { target: 'dev', command: 'printf 12345678', limit: 4, tail })
    assert.equal(result.output, tail ? '5678' : '1234')
    assert.equal(result.read_offset, tail ? 8 : 4)
    assert.equal(result.exit_code, 0)
  }
  const helpers = (await ssh.readLog()).filter(args => args.includes('-T') && !args.includes('-G') && args.at(-1).length > 10000)
  assert.equal(helpers.length, 2)
}))

test('post-launch cursor failure preserves the job and forbids a replay', () => fixture(async ({ call, dir }) => {
  const job_id = crypto.randomUUID()
  const command = 'mkdir "$REMOTE_SSH_JOB_DIR/' + job_id + '/read_state"; printf executed'
  const result = await call('ssh_bash', { target: 'dev', job_id, command })
  assert.equal(await readFile(join(dir, 'jobs', job_id, 'out'), 'utf8'), 'executed')
  const { error } = result.structuredContent
  assert.equal(error.retry_safe, false)
  assert.doesNotMatch(error.message, /not started/)
  assert.equal(error.recovery.tool, 'ssh_job')
  assert.equal(error.recovery.arguments.job_id, job_id)
}))

test('a cancelled MCP request leaves a launched job recoverable by its original UUID', () => fixture(async ({ client, value }) => {
  const job_id = crypto.randomUUID()
  await value('ssh_bash', { target: 'dev', command: 'true' })
  await assert.rejects(client.callTool({ name: 'ssh_bash', arguments: {
    target: 'dev', job_id, command: 'sleep 1.6; printf finished',
  } }, { timeout: 1000 }), { code: 'REQUEST_TIMEOUT' })
  const recovered = await value('ssh_job', { target: 'dev', action: 'wait', job_id, timeout_ms: 4000 })
  assert.equal(recovered.exit_code, 0)
  assert.equal(recovered.output, 'finished')
  assert.equal(recovered.status, 'completed')
}))

test('follow-up calls fill tail gaps, preserve root identity and stop after cleanup', () => fixture(async ({ call, value }) => {
  const response = await call('ssh_root', { target: 'dev', command: 'printf abcdefghijkl', limit: 4 })
  const run = response.structuredContent
  assert.equal(run.output, 'ijkl')
  assert.equal(run.has_more, false)
  assert.equal(run.cleanup_offset, undefined)
  const identity = { target: 'dev', principal: 'root', job_id: run.job_id }
  assert.deepEqual(run.next_call, { tool: 'ssh_job', arguments: { ...identity, action: 'output', offset: 4 } })
  assert.ok(response.content[0].text.includes(JSON.stringify(run.next_call.arguments)))
  const page = await value(run.next_call.tool, run.next_call.arguments)
  assert.equal(page.output, 'efghijkl')
  assert.equal(page.next_call, undefined)
  assert.equal(page.cleanup_offset, 12)
  const cleaned = await value('ssh_job', { ...identity, action: 'cleanup', offset: page.cleanup_offset })
  assert.equal(cleaned.cleaned_up, true)
  assert.equal(cleaned.next_call, undefined)
  assert.equal(cleaned.cleanup_offset, undefined)
}))

test('a large run reports the contiguous read offset and keeps cleanup reachable', () => fixture(async ({ value, call }) => {
  const run = await value('ssh_bash', { target: 'dev', command: 'seq 1 40000', limit: 65536, timeout_ms: 60000 })
  assert.equal(run.status, 'completed')
  assert.ok(run.log_bytes > 65536, 'the log spans more than one page')
  assert.equal(run.read_offset, 65536, 'the first page is contiguous from zero')
  assert.ok(run.next_offset > run.read_offset, 'the tail page starts after a gap')
  const skipped = await call('ssh_job', { target: 'dev', action: 'cleanup', job_id: run.job_id, offset: run.next_offset })
  assert.equal(skipped.isError, true)
  assert.match(skipped.structuredContent.error.message, new RegExp(`offset ${run.read_offset}`))
  let offset = run.read_offset
  let page
  do {
    page = await value('ssh_job', { target: 'dev', action: 'output', job_id: run.job_id, offset, limit: 65536 })
    offset = page.next_offset
    if (page.has_more) {
      assert.equal(page.next_call.arguments.action, 'output')
      assert.equal(page.next_call.arguments.offset, offset)
    }
  } while (page.has_more)
  const cleaned = await value('ssh_job', { target: 'dev', action: 'cleanup', job_id: run.job_id, offset })
  assert.equal(cleaned.cleaned_up, true)
}))

test('a small run tail stays contiguous so cleanup needs no extra paging', () => fixture(async ({ value }) => {
  const run = await value('ssh_bash', { target: 'dev', command: 'printf 0123456789abcdef', limit: 65536 })
  assert.equal(run.next_offset, run.log_bytes)
  assert.equal(run.read_offset, run.log_bytes)
  assert.match(run.output, /0123456789abcdef/)
  const cleaned = await value('ssh_job', { target: 'dev', action: 'cleanup', job_id: run.job_id, offset: run.next_offset })
  assert.equal(cleaned.cleaned_up, true)
}))

test('file and search tools cover the complete coding workflow and edge states', () => fixture(async ({ dir, value, call }) => {
  const written = await value('ssh_write', { target: 'dev', file_path: 'src/a.txt', content: 'hello\nworld hello\n' })
  assert.equal(written.bytes, 18)
  const read = await value('ssh_read', { target: 'dev', file_path: 'src/a.txt' })
  assert.equal(read.content, 'hello\nworld hello\n')
  assert.equal(read.next_offset, 3)
  assert.equal(read.total_lines, 2)
  assert.equal(read.has_more, false)
  const fullText = await call('ssh_read', { target: 'dev', file_path: 'src/a.txt' })
  assert.match(fullText.content[0].text, /End of file - total 2 lines/)
  assert.doesNotMatch(fullText.content[0].text, /continue/)
  await value('ssh_write', { target: 'dev', file_path: 'capped.txt', content: 'one\nlonger\n' })
  const capped = await call('ssh_read', { target: 'dev', file_path: 'capped.txt', max_bytes: 5 })
  assert.equal(capped.structuredContent.byte_limited, true)
  assert.equal(capped.structuredContent.has_more, true)
  assert.equal(capped.structuredContent.next_offset, 2)
  assert.match(capped.content[0].text, /Use offset=2 to continue/)
  await value('ssh_write', { target: 'dev', file_path: 'empty.txt', content: '' })
  const empty = await call('ssh_read', { target: 'dev', file_path: 'empty.txt' })
  assert.equal(empty.structuredContent.total_lines, 0)
  assert.match(empty.content[0].text, /File is empty/)
  assert.doesNotMatch(empty.content[0].text, /continue/)
  const pastEnd = await call('ssh_read', { target: 'dev', file_path: 'src/a.txt', offset: 3 })
  assert.match(pastEnd.content[0].text, /past end of file - total 2 lines/)

  await value('ssh_write', { target: 'dev', file_path: 'src/b.js', content: 'const greeting = "hello"\n' })
  await value('ssh_write', { target: 'dev', file_path: '.hidden/secret.txt', content: 'hello secret\n' })
  const grep = await value('ssh_grep', { target: 'dev', path: 'src', pattern: 'hello', glob: '*.txt' })
  assert.equal(grep.count, 2)
  assert.equal(grep.matches[0].line, 1)
  const literal = await value('ssh_grep', { target: 'dev', path: 'src/b.js', pattern: 'greeting = "hello"', fixed_strings: true })
  assert.equal(literal.count, 1)
  const hidden = await value('ssh_grep', { target: 'dev', pattern: 'secret' })
  assert.equal(hidden.count, 0)
  const included = await value('ssh_grep', { target: 'dev', pattern: 'secret', include_hidden: true, max_files: 20 })
  assert.equal(included.count, 1)

  const glob = await value('ssh_glob', { target: 'dev', pattern: 'src/**/*' })
  assert.deepEqual(glob.matches.map(path => path.slice(dir.length + 1)).sort(), ['src/a.txt', 'src/b.js'])
  const limited = await value('ssh_glob', { target: 'dev', pattern: 'src/**/*', head_limit: 1 })
  assert.equal(limited.count, 1)
  assert.equal(limited.truncated, true)

  const edited = await value('ssh_edit', { target: 'dev', file_path: 'src/a.txt', old_string: 'world', new_string: 'remote' })
  assert.equal(edited.replaced, 1)
  const unchanged = await value('ssh_edit', { target: 'dev', file_path: 'src/a.txt', old_string: 'remote', new_string: 'remote' })
  assert.equal(unchanged.unchanged, true)
  assert.equal((await value('ssh_read', { target: 'dev', file_path: 'src/a.txt' })).content, 'hello\nremote hello\n')
}))

test('commands return jobs and wait observes completion without blocking other jobs', () => fixture(async ({ value }) => {
  const job = await value('ssh_bash', { target: 'dev', command: 'sleep 0.4; printf finished', timeout_ms: 50 })
  assert.equal(job.principal, 'user')
  assert.equal(job.status, 'running')
  assert.deepEqual(job.next_call, { tool: 'ssh_job', arguments: { target: 'dev', principal: 'user', action: 'wait', job_id: job.job_id, offset: 0 } })
  assert.equal(job.cleanup_offset, undefined)
  const waiting = value(job.next_call.tool, { ...job.next_call.arguments, timeout_ms: 2000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  const other = await value('ssh_bash', { target: 'dev', command: 'printf other' })
  assert.equal(other.output, 'other')
  const observed = await waiting
  assert.equal(observed.output, 'finished')
  let done = observed
  for (let index = 0; index < 5 && done.status === 'running'; index++) {
    done = await value('ssh_job', { target: 'dev', action: 'wait', job_id: job.job_id, offset: done.next_offset, timeout_ms: 2000 })
  }
  assert.equal(done.status, 'completed')
  assert.equal(done.exit_code, 0)
  assert.equal(done.has_more, false)

  let failed = await value('ssh_bash', { target: 'dev', command: 'printf failure >&2; exit 7' })
  let failureOutput = failed.output
  for (let index = 0; index < 5 && failed.status === 'running'; index++) {
    failed = await value('ssh_job', { target: 'dev', action: 'wait', job_id: failed.job_id, offset: failed.next_offset, timeout_ms: 2000 })
    failureOutput += failed.output
  }
  assert.equal(failed.status, 'completed')
  assert.equal(failed.exit_code, 7)
  assert.match(failureOutput, /failure/)
}))

test('root uses a separate identity without connection reuse or passwords', () => fixture(async ({ value, call, ssh }) => {
  const root = await value('ssh_root', { target: 'dev', command: 'printf privileged' })
  assert.equal(root.principal, 'root')
  assert.equal(root.output, 'privileged')
  const output = await value('ssh_job', { target: 'dev', principal: 'root', action: 'output', job_id: root.job_id })
  assert.equal(output.output, 'privileged')
  const calls = await ssh.readLog()
  const rootCall = calls.find(args => args.includes('root@dev.example.ts.net') && args.includes('-T'))
  assert.ok(rootCall)
  assert.ok(rootCall.includes('ControlMaster=no'))
  assert.ok(rootCall.includes('ControlPath=none'))
  assert.equal(calls.some(args => args.join(' ').includes('sudo')), false)

  const missing = await call('ssh_job', { target: 'dev', action: 'output', job_id: crypto.randomUUID() })
  assert.equal(missing.isError, true)
  assert.equal(missing.structuredContent.error.code, 'JOB_NOT_FOUND')
}))

test('root can be disabled independently of Tailscale policy', () => fixture(async ({ call }) => {
  const result = await call('ssh_root', { target: 'dev', command: 'id' })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'ROOT_DISABLED')
  assert.equal(result.structuredContent.error.retry_safe, true)
  assert.equal(result.structuredContent.error.recovery, undefined)
}, { allowRoot: false }))

test('important commands accept a caller-generated id and reject duplicate execution', () => fixture(async ({ value, call }) => {
  const jobId = crypto.randomUUID()
  const first = await value('ssh_bash', { target: 'dev', job_id: jobId, command: 'printf once' })
  assert.equal(first.job_id, jobId)
  const duplicate = await call('ssh_bash', { target: 'dev', job_id: jobId, command: 'printf twice' })
  assert.equal(duplicate.isError, true)
  assert.equal(duplicate.structuredContent.error.code, 'JOB_EXISTS')
  assert.equal(duplicate.structuredContent.error.retry_safe, true)
  assert.equal(duplicate.structuredContent.error.recovery.tool, 'ssh_job')
}))

test('job cleanup requires a final offset and preserves running jobs', () => fixture(async ({ value, call }) => {
  const running = await value('ssh_bash', { target: 'dev', action: 'start', command: 'sleep 5' })
  const refused = await call('ssh_job', { target: 'dev', action: 'cleanup', job_id: running.job_id, offset: 0 })
  assert.equal(refused.isError, true)
  const stop = await value('ssh_job', { target: 'dev', action: 'kill', job_id: running.job_id })
  assert.equal(stop.cleanup_offset, 0)
  assert.equal(stop.next_call, undefined)
  const killed = await value('ssh_job', { target: 'dev', action: 'output', job_id: running.job_id, offset: 0 })
  assert.equal(killed.status, 'killed')
  const cleaned = await value('ssh_job', { target: 'dev', action: 'cleanup', job_id: running.job_id, offset: killed.next_offset })
  assert.equal(cleaned.cleaned_up, true)
}))

test('file and edit failures carry stable, retry-safe codes', () => fixture(async ({ value, call }) => {
  await value('ssh_write', { target: 'dev', file_path: 'edit.txt', content: 'one two two\n' })
  const missing = await call('ssh_edit', { target: 'dev', file_path: 'edit.txt', old_string: 'absent', new_string: 'x' })
  assert.equal(missing.isError, true)
  assert.equal(missing.structuredContent.error.code, 'EDIT_NO_MATCH')
  assert.equal(missing.structuredContent.error.retry_safe, true)
  const ambiguous = await call('ssh_edit', { target: 'dev', file_path: 'edit.txt', old_string: 'two', new_string: 'x' })
  assert.equal(ambiguous.structuredContent.error.code, 'EDIT_AMBIGUOUS')
  assert.equal(ambiguous.structuredContent.error.retry_safe, true)
  const read = await call('ssh_read', { target: 'dev', file_path: 'not-there.txt' })
  assert.equal(read.structuredContent.error.code, 'FILE_NOT_FOUND')
  assert.equal(read.structuredContent.error.retry_safe, true)
  assert.equal((await value('ssh_read', { target: 'dev', file_path: 'edit.txt' })).content, 'one two two\n')
}))
