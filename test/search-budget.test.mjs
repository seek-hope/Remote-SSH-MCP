import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createServer } from '../src/server.js'
import { installLocalSsh } from './helpers.mjs'

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-search-budget-'))
  const ssh = await installLocalSsh()
  const storeFile = join(dir, 'targets.json')
  await writeFile(storeFile, JSON.stringify([{ name: 'dev', backend: 'tailscale', node: 'dev', user: 'dev', workdir: dir }]))
  const env = { REMOTE_SSH_CONTROL_DIR: join(dir, 'control'), REMOTE_SSH_JOB_DIR: join(dir, 'jobs') }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const server = createServer({ storeFile, verifyEndpoint: async target => target })
  const client = new Client({ name: 'search-budget-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  const call = (name, args) => client.callTool({ name, arguments: args })
  try {
    await run({ dir, call })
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

test('glob prunes hidden directories and enforces candidate and deadline budgets', () => fixture(async ({ dir, call }) => {
  const tree = join(dir, 'tree')
  await mkdir(join(tree, '.git', 'objects'), { recursive: true })
  for (let index = 0; index < 20; index++) {
    await writeFile(join(tree, '.git', 'objects', `${index}.txt`), 'hidden')
    await writeFile(join(tree, `${index}.txt`), 'visible')
  }
  const limited = await call('ssh_glob', { target: 'dev', path: 'tree', pattern: '**/*', max_files: 3 })
  assert.notEqual(limited.isError, true, limited.content?.[0]?.text)
  assert.equal(limited.structuredContent.scan_truncated, true)
  assert.equal(limited.structuredContent.scanned_files, 3)
  assert.equal(limited.structuredContent.matches.some(path => path.includes('.git')), false)
  const timed = await call('ssh_glob', { target: 'dev', path: 'tree', pattern: '**/*', timeout_ms: 1 })
  assert.notEqual(timed.isError, true, timed.content?.[0]?.text)
  assert.equal(typeof timed.structuredContent.timed_out, 'boolean')
  assert.ok(timed.structuredContent.scanned_files <= 20)
}))

test('regular-expression work is bounded and invalid patterns remain helper errors', () => fixture(async ({ dir, call }) => {
  await writeFile(join(dir, 'long.txt'), 'x'.repeat(20000))
  const started = Date.now()
  const result = await call('ssh_grep', { target: 'dev', path: 'long.txt', pattern: '(x+x+)+y', timeout_ms: 1000 })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.equal(result.structuredContent.count, 0)
  assert.ok(Date.now() - started < 3000)
  const invalid = await call('ssh_grep', { target: 'dev', path: 'long.txt', pattern: '[' })
  assert.equal(invalid.isError, true)
  assert.equal(invalid.structuredContent.error.code, 'REGEX_INVALID')
  assert.equal(invalid.structuredContent.error.retry_safe, true)
}))

test('long Unicode matches stop at the serialized result budget', () => fixture(async ({ dir, call }) => {
  await writeFile(join(dir, 'unicode.txt'), Array.from({ length: 1000 }, () => 'é'.repeat(1000)).join('\n'))
  const result = await call('ssh_grep', {
    target: 'dev', path: 'unicode.txt', pattern: 'é', fixed_strings: true,
    head_limit: 1000, max_file_bytes: 4 * 1024 * 1024,
  })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.equal(result.structuredContent.truncated, true)
  assert.ok(result.structuredContent.count < 1000)
  assert.ok(result.structuredContent.result_bytes <= 4 * 1024 * 1024)
  assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 4 * 1024 * 1024 + 1024)
  assert.ok(result.structuredContent.matches.length > 0)
}))

test('oversized search metadata is rejected before remote execution', () => fixture(async ({ call }) => {
  const result = await call('ssh_glob', { target: 'dev', pattern: 'x'.repeat(4 * 1024 * 1024) })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS')
}))

test('missing paths fail clearly and fixed-string searches preserve line numbers', () => fixture(async ({ dir, call }) => {
  const missing = await call('ssh_grep', { target: 'dev', path: 'does-not-exist', pattern: 'x' })
  assert.equal(missing.isError, true)
  assert.equal(missing.structuredContent.error.code, 'PATH_NOT_FOUND')
  const fileGlob = await call('ssh_glob', { target: 'dev', path: 'lines.txt', pattern: '*' })
  assert.equal(fileGlob.structuredContent.error.code, 'NOT_A_DIRECTORY')
  await writeFile(join(dir, 'lines.txt'), 'One\nHELLO\nhello\n')
  const result = await call('ssh_grep', { target: 'dev', path: 'lines.txt', pattern: 'hello', fixed_strings: true, ignore_case: true })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.deepEqual(result.structuredContent.matches.map(match => match.line), [2, 3])
}))

test('dependency directories are pruned by default and line numbers match ssh_read', () => fixture(async ({ dir, call }) => {
  await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(dir, 'node_modules', 'pkg', 'index.js'), 'export const hidden = "needle"\n')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src', 'app.js'), 'needle\n')
  const pruned = await call('ssh_grep', { target: 'dev', pattern: 'needle' })
  assert.equal(pruned.structuredContent.count, 1)
  assert.equal(pruned.structuredContent.matches[0].path, join(dir, 'src', 'app.js'))
  const included = await call('ssh_grep', { target: 'dev', pattern: 'needle', include_ignored: true })
  assert.equal(included.structuredContent.count, 2)
  const globbed = await call('ssh_glob', { target: 'dev', pattern: '**/*.js' })
  assert.equal(globbed.structuredContent.matches.some(path => path.includes('node_modules')), false)
  const globbedAll = await call('ssh_glob', { target: 'dev', pattern: '**/*.js', include_ignored: true })
  assert.equal(globbedAll.structuredContent.matches.some(path => path.includes('node_modules')), true)

  await writeFile(join(dir, 'src', 'separators.txt'), 'section one\f\nsection two\rcarriage\nneedle here\n')
  for (const fixed_strings of [false, true]) {
    const found = await call('ssh_grep', { target: 'dev', path: 'src/separators.txt', pattern: 'needle', fixed_strings })
    assert.equal(found.structuredContent.matches[0].line, 3, `line numbering differs in fixed_strings=${fixed_strings}`)
  }
  const read = await call('ssh_read', { target: 'dev', file_path: 'src/separators.txt' })
  assert.equal(read.structuredContent.total_lines, 3)
}))

test('an explicit hidden file is searched and delimiter names are not silently skipped', () => fixture(async ({ dir, call }) => {
  const tree = join(dir, 'tree')
  await mkdir(tree, { recursive: true })
  await writeFile(join(tree, '.env'), 'needle\n')
  await writeFile(join(tree, 'colon:name.txt'), 'needle\n')
  await writeFile(join(tree, 'plain.txt'), 'needle\n')
  const hidden = await call('ssh_grep', { target: 'dev', path: 'tree/.env', pattern: 'needle' })
  assert.notEqual(hidden.isError, true, hidden.content?.[0]?.text)
  assert.equal(hidden.structuredContent.count, 1, 'naming a hidden file is consent to search it')
  const colon = await call('ssh_grep', { target: 'dev', path: 'tree', pattern: 'needle' })
  assert.notEqual(colon.isError, true, colon.content?.[0]?.text)
  // A directory scan still skips dotfiles by default; the delimiter name must
  // not be dropped the way it was before.
  assert.equal(colon.structuredContent.count, 2, 'a name containing : must still match')
  assert.ok(colon.structuredContent.matches.some(match => match.path.endsWith('colon:name.txt')))
  const literal = await call('ssh_grep', { target: 'dev', path: 'tree', pattern: 'needle', fixed_strings: true })
  assert.equal(literal.structuredContent.count, 2)
  const withHidden = await call('ssh_grep', { target: 'dev', path: 'tree', pattern: 'needle', include_hidden: true })
  assert.equal(withHidden.structuredContent.count, 3)
}))

test('an unreadable base directory is an explicit error, not an empty result', { skip: process.getuid?.() === 0 }, () => fixture(async ({ dir, call }) => {
  const closed = join(dir, 'closed')
  await mkdir(closed)
  await writeFile(join(closed, 'secret.txt'), 'needle\n')
  await chmod(closed, 0o000)
  try {
    const result = await call('ssh_grep', { target: 'dev', path: 'closed', pattern: 'needle' })
    assert.equal(result.isError, true)
    assert.equal(result.structuredContent.error.code, 'PERMISSION_DENIED')
  } finally {
    await chmod(closed, 0o700)
  }
}))

test('batched grep parsing follows the POSIX file:line:text order', () => fixture(async ({ dir, call }) => {
  const tree = join(dir, 'order')
  await mkdir(tree, { recursive: true })
  // The match is in the second operand and on line 2, so a parser that swaps
  // file and line, or that keys on the last colon, produces a different result.
  await writeFile(join(tree, 'a.txt'), 'first\nsecond\n')
  await writeFile(join(tree, 'b.txt'), 'alpha\nneedle:with:colons\n')
  const result = await call('ssh_grep', { target: 'dev', path: 'order', pattern: 'needle' })
  assert.notEqual(result.isError, true, result.content?.[0]?.text)
  assert.equal(result.structuredContent.count, 1)
  const [match] = result.structuredContent.matches
  assert.ok(match.path.endsWith('b.txt'), match.path)
  assert.equal(match.line, 2)
  assert.equal(match.text, 'needle:with:colons', 'the selected line is the remainder after file and line')
}))
