import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, stat, writeFile, symlink, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { makeReadTool, makeWriteTool, makeEditTool, makeCommandFixture } from './factories.mjs'
import { installLocalSsh, installFakeSsh } from './helpers.mjs'

const MiB = 1024 * 1024
async function fixture(run) {
  const fake = await installLocalSsh()
  const target = { ssh: 'offline', name: 'fixture', root: fake.dir, controlPersist: 0 }
  try {
    await run({ fake, dir: fake.dir, read: makeReadTool(target), write: makeWriteTool(target), edit: makeEditTool(target) })
  } finally {
    await fake.cleanup()
  }
}

test('read preserves newlines, empty files, blank lines, BOM and Unicode', async () => fixture(async ({ dir, read }) => {
  const file = join(dir, 'text')
  for (const [content, total] of [['', 0], ['alpha\nbeta', 2], ['alpha\nbeta\n', 2], ['\n\n', 2], ['\uFEFF中文\n😀 �\n', 2]]) {
    await writeFile(file, content)
    const out = await read.execute({ file_path: file }, {})
    assert.match(out, total === 0 ? /File is empty/ : new RegExp(`End of file - total ${total} lines`))
    const lines = content ? content.replace(/\n$/, '').split('\n') : []
    for (let i = 0; i < lines.length; i++) assert.ok(out.includes(`${i + 1}\t${lines[i]}`), out)
    assert.ok(!out.includes(`${total + 1}\t`), 'no phantom line')
  }
}))

test('file tools follow the parent of a linked directory on the selected host', async () => fixture(async ({ dir, read, edit, write }) => {
  const actual = join(dir, 'releases')
  await mkdir(join(actual, 'current'), { recursive: true })
  await symlink(join(actual, 'current'), join(dir, 'active'))
  const file_path = 'active/../notes.txt'
  await writeFile(join(actual, 'notes.txt'), 'release notes')
  await writeFile(join(dir, 'notes.txt'), 'workspace notes')
  assert.match(await read.execute({ file_path }, {}), /1\trelease notes/)
  await edit.execute({ file_path, old_string: 'notes', new_string: 'draft' }, {})
  assert.equal(await readFile(join(actual, 'notes.txt'), 'utf8'), 'release draft')
  await write.execute({ file_path, content: 'release final' }, {})
  assert.equal(await readFile(join(actual, 'notes.txt'), 'utf8'), 'release final')
  await assert.rejects(write.execute({ file_path: 'missing/../notes.txt', content: 'typo' }, {}), /No such file/)
  assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'workspace notes')
}))

test('file tools reject directory-only path spellings', async () => fixture(async ({ dir, read, edit, write }) => {
  await writeFile(join(dir, 'notes.txt'), 'original')
  for (const file_path of ['notes.txt/', 'notes.txt/.']) {
    await assert.rejects(read.execute({ file_path }, {}), /directory/)
    await assert.rejects(edit.execute({ file_path, old_string: 'original', new_string: 'next' }, {}), /directory/)
    await assert.rejects(write.execute({ file_path, content: 'next' }, {}), /directory/)
    assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'original')
  }
}))

test('read distinguishes an unterminated final line from a newline or a page break', async () => fixture(async ({ dir, read }) => {
  const file_path = join(dir, 'notes.txt')
  await writeFile(file_path, 'one\ntwo')
  assert.doesNotMatch(await read.execute({ file_path, limit: 1 }, {}), /no newline/i)
  assert.match(await read.execute({ file_path, offset: 2 }, {}), /<\/content>[\s\S]*no newline at end of file/i)
  await writeFile(file_path, 'one\ntwo\n')
  assert.doesNotMatch(await read.execute({ file_path, offset: 2 }, {}), /no newline/i)
}))

test('edit requires a unique starting position even for overlapping matches', async () => fixture(async ({ dir, edit }) => {
  const file_path = join(dir, 'notes.txt')
  await writeFile(file_path, 'banana')
  const args = { file_path, old_string: 'ana', new_string: 'X' }
  await assert.rejects(edit.execute(args, {}), /more specific/)
  assert.equal(await readFile(file_path, 'utf8'), 'banana')
  await edit.execute({ ...args, replace_all: true }, {})
  assert.equal(await readFile(file_path, 'utf8'), 'bXna')
}))

test('edit with identical text keeps the existing file and reports no change', async () => fixture(async ({ dir, edit }) => {
  const file_path = join(dir, 'notes.txt')
  await writeFile(file_path, 'same')
  const before = await stat(file_path, { bigint: true })
  const message = await edit.execute({ file_path, old_string: 'same', new_string: 'same' }, {})
  const after = await stat(file_path, { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.ctimeNs, before.ctimeNs)
  assert.match(message, /unchanged/i)
}))

test('read validates the requested UTF-8 window instead of silently replacing invalid bytes', async () => fixture(async ({ dir, read }) => {
  const file = join(dir, 'text')
  for (const content of [Buffer.from([0x61, 0xff, 0x62]), Buffer.from('a\0b')]) {
    await writeFile(file, content)
    await assert.rejects(read.execute({ file_path: file }, {}), /UTF-8/)
  }
  await assert.rejects(read.execute({ file_path: dir }, {}), /not a regular file/)
  await assert.rejects(read.execute({ file_path: join(dir, 'absent') }, {}), /No such file/)
}))

test('read caps complete lines at the source and resumes without wrong numbering or skipped bytes', async () => fixture(async ({ dir, read }) => {
  const file = join(dir, 'large')
  const lines = Array.from({ length: 1500 }, (_, i) => `ACTUAL_LINE_${i + 1}|${'x'.repeat(3980)}`)
  await writeFile(file, lines.join('\n') + '\n')
  let offset = 1
  let calls = 0
  while (offset <= lines.length) {
    const out = await read.execute({ file_path: file, offset, limit: 1500 }, {})
    assert.match(out, /total 1500 lines|of 1500/)
    const shown = out.split('\n').filter(line => /^\d+\t/.test(line))
    assert.ok(shown.length > 0)
    for (let i = 0; i < shown.length; i++) assert.equal(shown[i], `${offset + i}\t${lines[offset + i - 1]}`)
    offset += shown.length
    if (offset <= lines.length) {
      assert.match(out, /byte limit reached/)
      assert.ok(out.includes(`offset=${offset}`))
    } else assert.match(out, /End of file/)
    calls++
  }
  assert.ok(calls > 1)
  assert.equal((await read.execute({ file_path: file, offset: 2000 }, {})).includes('past end of file - total 1500'), true)
}))

test('read handles chunk boundaries and rejects an oversized individual line', async () => fixture(async ({ dir, read }) => {
  const file = join(dir, 'text')
  const prefix = 'a'.repeat(65535) + '\n'
  await writeFile(file, prefix + '中文\nlast')
  const out = await read.execute({ file_path: file, offset: 2, limit: 1, max_bytes: MiB }, {})
  assert.match(out, /2\t中文/)
  assert.match(out, /Showing lines 2-2 of 3/)
  await read.execute({ file_path: file, limit: 2000, max_bytes: MiB }, {})
  await writeFile(file, 'x'.repeat(MiB))
  const exact = await read.execute({ file_path: file, max_bytes: MiB }, {})
  assert.match(exact, /End of file - total 1 lines/)
  await writeFile(file, 'x'.repeat(MiB + 1))
  await assert.rejects(read.execute({ file_path: file, max_bytes: MiB }, {}), /line 1 exceeds/)
  await assert.rejects(read.execute({ file_path: file }, {}), /line 1 exceeds/)
  await assert.rejects(read.execute({ file_path: file, limit: 2001 }, {}), /limit/)
  await assert.rejects(read.execute({ file_path: file, offset: Number.MAX_SAFE_INTEGER + 1 }, {}), /safe integer/)
}))

test('write verifies raw stdin, preserves permissions, and creates private files without temp leftovers', async () => fixture(async ({ dir, write }) => {
  const file = join(dir, "quote'$(touch INJECTED).txt")
  for (const content of ['', 'hello 中文 😀\n', 'x'.repeat(MiB)]) {
    await write.execute({ file_path: file, content }, {})
    assert.equal(await readFile(file, 'utf8'), content)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  }
  await chmod(file, 0o640)
  await write.execute({ file_path: file, content: 'new' }, {})
  assert.equal((await stat(file)).mode & 0o777, 0o640)
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.remote-ssh-tmp-') || name === 'INJECTED'))
}))

test('early EOF, extra bytes and equal-length corruption never replace an existing file', async () => {
  const fake = await installFakeSsh()
  const path = join(fake.dir, 'destination')
  const target = { ssh: 'offline', name: 'fixture', root: fake.dir, controlPersist: 0 }
  process.env.FAKE_SSH_STDOUT = '{"bytes":12}'
  try {
    await writeFile(path, 'ORIGINAL', { mode: 0o640 })
    await makeWriteTool(target).execute({ file_path: path, content: 'ABCDEFGHIJKL' }, {})
    const args = (await fake.readLog()).at(-1)
    for (const input of ['ABC', '', 'ABCDEFGHIJKLM', 'XXXXXXXXXXXX']) {
      const result = spawnSync('sh', ['-c', args.at(-1)], { input, encoding: 'utf8', timeout: 5000 })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /integrity check failed/)
      assert.equal(await readFile(path, 'utf8'), 'ORIGINAL')
      assert.equal((await stat(path)).mode & 0o777, 0o640)
      assert.ok(!(await readdir(fake.dir)).some(name => name.startsWith('.remote-ssh-tmp-')))
    }
  } finally {
    delete process.env.FAKE_SSH_STDOUT
    await fake.cleanup()
  }
})

test('edit runs in one SSH call and rejects missing, ambiguous and oversized replacements', async () => fixture(async ({ dir, edit, fake }) => {
  const file = join(dir, 'text')
  await writeFile(file, 'old old')
  await assert.rejects(edit.execute({ file_path: file, old_string: 'old', new_string: 'new' }, {}), /appears 2 times/)
  await assert.rejects(edit.execute({ file_path: file, old_string: 'absent', new_string: 'new' }, {}), /not found/)
  const before = (await fake.readLog()).length
  await edit.execute({ file_path: file, old_string: 'old', new_string: '$& 中文', replace_all: true }, {})
  assert.equal((await fake.readLog()).length, before + 1)
  assert.equal(await readFile(file, 'utf8'), '$& 中文 $& 中文')
  await writeFile(file, 'x'.repeat(4 * MiB + 1))
  await assert.rejects(edit.execute({ file_path: file, old_string: 'x', new_string: '' }, {}), /exceeds/)
  await writeFile(file, 'x'.repeat(4 * MiB))
  await assert.rejects(edit.execute({ file_path: file, old_string: 'x', new_string: 'xx', replace_all: true }, {}), /edited result exceeds/)
  assert.equal((await stat(file)).size, 4 * MiB)
  // A result of exactly 4 MiB is allowed; the unique marker keeps old_string
  // unambiguous while the file stays at the limit.
  const marker = 'UNIQUE_MARKER_12345'
  const atLimit = marker + 'x'.repeat(4 * MiB - marker.length)
  await writeFile(file, atLimit)
  await edit.execute({ file_path: file, old_string: marker, new_string: marker }, {})
  assert.equal((await stat(file)).size, 4 * MiB)
  assert.equal(await readFile(file, 'utf8'), atLimit)
}))

test('read stops scanning large files after the window but totals exactly at EOF', async () => fixture(async ({ dir, read }) => {
  const file = join(dir, 'huge')
  const line = 'L'.repeat(99) + '\n'
  const count = Math.ceil((9 * MiB) / 100)
  await writeFile(file, line.repeat(count))
  const first = await read.execute({ file_path: file, limit: 2 }, {})
  assert.match(first, /Showing lines 1-2\. Use offset=3 to continue\./)
  assert.doesNotMatch(first, /of \d+\. Use offset/)
  const tail = await read.execute({ file_path: file, offset: count - 1, limit: 5 }, {})
  assert.match(tail, new RegExp(`End of file - total ${count} lines`))
}))

test('read reports the exact total at exactly the 8 MiB scan boundary', async () => fixture(async ({ dir, read }) => {
  const file = join(dir, 'exact8')
  const line = 'L'.repeat(63) + '\n'
  const count = (8 * MiB) / 64
  await writeFile(file, line.repeat(count))
  const out = await read.execute({ file_path: file, offset: count - 2, limit: 3 }, {})
  assert.match(out, new RegExp(`End of file - total ${count} lines`))
  assert.match(out, new RegExp(`${count}\\t${'L'.repeat(63)}`))
  // An early window must also report the exact total: this is what tests the
  // inclusive 8 MiB eager-scan boundary (a tail window can reach EOF anyway).
  const early = await read.execute({ file_path: file, offset: 1, limit: 2 }, {})
  assert.match(early, new RegExp(`Showing lines 1-2 of ${count}`))
  const over = join(dir, 'over8')
  await writeFile(over, line.repeat(count) + 'x')
  const beyond = await read.execute({ file_path: over, offset: 1, limit: 2 }, {})
  assert.match(beyond, /Showing lines 1-2\. Use offset=3/)
}))

test('read, write, and edit refuse non-regular files; writes follow symlinks', async () => fixture(async ({ dir, read, write, edit }) => {
  const fifo = join(dir, 'pipe')
  spawnSync('mkfifo', [fifo])
  await assert.rejects(read.execute({ file_path: fifo }, {}), /not a regular file/)
  await assert.rejects(write.execute({ file_path: fifo, content: 'x' }, {}), /non-regular/)
  await assert.rejects(edit.execute({ file_path: fifo, old_string: 'x', new_string: 'y' }, {}), /not a regular file/)
  await assert.rejects(write.execute({ file_path: dir, content: 'x' }, {}), /non-regular/)
  const target = join(dir, 'target')
  await writeFile(target, 'old')
  const link = join(dir, 'link')
  await symlink(target, link)
  await write.execute({ file_path: link, content: 'new' }, {})
  assert.equal(await readFile(target, 'utf8'), 'new')
  assert.equal((await lstat(link)).isSymbolicLink(), true)
}))

test('write accepts a request just under 8 MiB and new files ignore the umask', async () => fixture(async ({ dir, write }) => {
  const previous = process.umask(0o777)
  try {
    const content = 'x'.repeat(8 * MiB - 64)
    await write.execute({ file_path: join(dir, 'near-limit'), content }, {})
    const info = await stat(join(dir, 'near-limit'))
    assert.equal(info.size, content.length)
    assert.equal(info.mode & 0o777, 0o600, 'explicit 0600 is not masked by the remote umask')
  } finally {
    process.umask(previous)
  }
}))

test('write and edit reject requests over the 8 MiB JSON budget before execution', async () => {
  const target = { ssh: 'offline', name: 'fixture', root: '/', controlPersist: 0 }
  await assert.rejects(
    makeWriteTool(target).execute({ file_path: '/tmp/x', content: 'x'.repeat(8 * MiB + 1) }, {}),
    /too large/,
  )
  await assert.rejects(
    makeEditTool(target).execute({
      file_path: '/tmp/x',
      old_string: 'a'.repeat(4 * MiB),
      new_string: 'b'.repeat(4 * MiB + 1),
    }, {}),
    /8 MiB MCP request budget/,
  )
})

test('a path with an unpaired surrogate is rejected before execution', async () => fixture(async ({ write }) => {
  await assert.rejects(
    write.execute({ file_path: 'bad\ud800.txt', content: 'x' }, {}),
    /surrogate/,
  )
}))

test('write and edit report an unknown commit outcome after a transport failure', async () => {
  const fake = await installFakeSsh()
  process.env.FAKE_SSH_EXIT = '255'
  process.env.FAKE_SSH_STDERR = 'Connection closed by remote host\n'
  const target = { ssh: 'offline', name: 'fixture', root: '/', controlPersist: 0 }
  try {
    await assert.rejects(
      makeWriteTool(target).execute({ file_path: '/tmp/unknown', content: 'x' }, {}),
      /outcome may be unknown; re-read the file before retrying/,
    )
    await assert.rejects(
      makeEditTool(target).execute({ file_path: '/tmp/unknown', old_string: 'x', new_string: 'y' }, {}),
      /outcome may be unknown; re-read the file before retrying/,
    )
  } finally {
    delete process.env.FAKE_SSH_EXIT
    delete process.env.FAKE_SSH_STDERR
    await fake.cleanup()
  }
})

test('a post-commit edit response failure requires re-reading and is not retry-safe', async () => fixture(async ({ dir, write, edit }) => {
  const file = join(dir, 'committed.txt')
  await write.execute({ file_path: file, content: 'a' }, {})
  process.env.FAKE_SSH_STDOUT_FULL = '1'
  try {
    await assert.rejects(edit.execute({ file_path: file, old_string: 'a', new_string: 'aa' }, {}), error => {
      assert.equal(error.retrySafe, false)
      assert.match(error.message, /outcome may be unknown/)
      return true
    })
  } finally {
    delete process.env.FAKE_SSH_STDOUT_FULL
  }
  assert.equal(await readFile(file, 'utf8'), 'aa')
}))

test('bash foreground returns a bounded page and persistent complete output', async () => {
  const fake = await installLocalSsh()
  const dir = fake.dir
  const previousJobs = process.env.REMOTE_SSH_JOB_DIR
  process.env.REMOTE_SSH_JOB_DIR = join(dir, 'jobs')
  try {
    const bash = makeCommandFixture({ ssh: 'h', name: 'fixture', root: dir, controlPersist: 0 })
    const out = await bash.execute({ command: 'cat', stdin: 'hello stdin' }, {})
    const id = out.match(/\[job_id: ([0-9a-f-]+)\]/)?.[1]
    assert.ok(id)
    assert.match(out, /hello stdin/)
    let completed
    for (let index = 0; index < 100; index++) {
      completed = JSON.parse(await bash.execute({ action: 'output', job_id: id }, {}))
      if (completed.status !== 'running') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(completed.status, 'completed')
    assert.equal(completed.exit_code, 0)
    const big = await bash.execute({ command: 'head -c 65536 /dev/zero | tr "\\0" A', limit: 4 }, {})
    const bigId = big.match(/\[job_id: ([0-9a-f-]+)\]/)?.[1]
    assert.ok(bigId)
    // A finished run returns the tail of its log: the diagnosis comes last.
    assert.match(big, /AAAA\n\[job_id:/)
    assert.match(big, /status: completed/)
    let full
    for (let i = 0; i < 100; i++) {
      full = JSON.parse(await bash.execute({ action: 'output', job_id: bigId, limit: 65536 }, {}))
      if (full.status !== 'running') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(full.output.length, 65536)
    assert.equal(full.status, 'completed')
  } finally {
    if (previousJobs === undefined) delete process.env.REMOTE_SSH_JOB_DIR
    else process.env.REMOTE_SSH_JOB_DIR = previousJobs
    await fake.cleanup()
  }
})

test('bash rejects NUL and unpaired surrogates in commands and workdir', async () => {
  const bash = makeCommandFixture({ ssh: 'offline', name: 'fixture', root: '/', controlPersist: 0 })
  const signal = new AbortController().signal
  await assert.rejects(bash.execute({ command: 'echo \0' }, { signal }), /UTF-8/)
  await assert.rejects(bash.execute({ command: 'echo \ud800', action: 'start' }, { signal }), /surrogate|UTF-8/)
  await assert.rejects(bash.execute({ command: 'true', workdir: 'bad\ud800' }, { signal }), /surrogate|UTF-8/)
})

test('write creates missing parents under a restrictive remote umask', async () => fixture(async ({ dir, write }) => {
  const previous = process.umask(0o777)
  try {
    const target = join(dir, 'a', 'b', 'file.txt')
    await write.execute({ file_path: target, content: 'x' }, {})
    assert.equal(await readFile(target, 'utf8'), 'x')
    assert.equal((await stat(join(dir, 'a'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(dir, 'a', 'b'))).mode & 0o777, 0o700)
  } finally {
    process.umask(previous)
  }
}))

test('file helpers ignore PYTHONPATH module shadowing', async () => fixture(async ({ dir, write, read }) => {
  const shadow = join(dir, 'shadow')
  await mkdir(shadow)
  await writeFile(join(shadow, 'json.py'), 'raise RuntimeError("shadowed stdlib json")\n')
  const previous = process.env.PYTHONPATH
  process.env.PYTHONPATH = shadow
  try {
    const target = join(dir, 'shadow-safe.txt')
    await write.execute({ file_path: target, content: 'ok' }, {})
    assert.match(await read.execute({ file_path: target }, {}), /ok/)
  } finally {
    if (previous === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = previous
  }
}))
