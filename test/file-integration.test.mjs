import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeEditTool, makeWriteTool } from '../src/tools/files.js'
import { installLocalSsh } from './helpers.mjs'

async function withLocalSsh(run) {
  const fake = await installLocalSsh()
  const target = { ssh: 'local-fixture', name: 'fixture', controlPersist: 0, root: fake.dir }
  try {
    await run(fake.dir, makeEditTool(target), makeWriteTool(target))
  } finally {
    await fake.cleanup()
  }
}

test('remote edit preserves literal replacement metacharacters and the UTF-8 BOM', async () => {
  await withLocalSsh(async (dir, edit) => {
    const file = join(dir, 'text.txt')
    const replacement = "$& $$ $` $' ${HOME} 中文 😀"
    for (const replace_all of [false, true]) {
      await writeFile(file, '\uFEFFbefore old after\n')
      await edit.execute({ file_path: file, old_string: 'old', new_string: replacement, replace_all }, {})
      assert.equal(await readFile(file, 'utf8'), `\uFEFFbefore ${replacement} after\n`)
    }
  })
})

test('remote edit refuses invalid UTF-8 without rewriting the original bytes', async () => {
  await withLocalSsh(async (dir, edit) => {
    const file = join(dir, 'binary.txt')
    const original = Buffer.from([0x61, 0xff, 0x62])
    await writeFile(file, original)
    await assert.rejects(edit.execute({ file_path: file, old_string: 'a', new_string: 'c' }, {}), /UTF-8/)
    assert.deepEqual(await readFile(file), original)
  })
})

test('remote edit detects a change during temp-file commit and treats filenames literally', async () => {
  await withLocalSsh(async (dir) => {
    const file = join(dir, "quote'$(touch INJECTED).txt")
    await writeFile(file, 'original')
    const helper = await readFile(new URL('../src/files.py', import.meta.url), 'utf8')
    // Inject an external writer at fchmod, before the final stat guard. No
    // production test hook or extra SSH round trip is needed.
    const injection = `import os, sys\nfrom pathlib import Path\nreal = os.fchmod\ndef changed(fd, mode):\n    Path(sys.argv[2]).write_text('concurrent edit with a different size')\n    real(fd, mode)\nos.fchmod = changed\n`
    const result = spawnSync('python3', ['-c', injection + helper, 'edit', file], {
      input: JSON.stringify({ old_string: 'original', new_string: 'next' }), encoding: 'utf8', timeout: 5000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /re-read/)
    assert.equal(await readFile(file, 'utf8'), 'concurrent edit with a different size')
    assert.ok(!(await readdir(dir)).some(name => name.startsWith('.remote-ssh-tmp-') || name === 'INJECTED'))
  })
})

test('remote write rejects a trailing high surrogate before touching the file', async () => {
  await withLocalSsh(async (dir, _edit, write) => {
    const file = join(dir, 'text.txt')
    await writeFile(file, 'original')
    await assert.rejects(write.execute({ file_path: file, content: 'broken\ud800' }, {}), /UTF-8/)
    assert.equal(await readFile(file, 'utf8'), 'original')
  })
})

test('remote writes preserve user xattrs and refuse hard-linked files', async () => {
  await withLocalSsh(async (dir, _edit, write) => {
    const file = join(dir, 'metadata.txt')
    await writeFile(file, 'original')
    const set = spawnSync('python3', ['-I', '-c',
      'import os,sys; os.setxattr(sys.argv[1], "user.remote_ssh_test", b"preserve")', file,
    ], { encoding: 'utf8' })
    assert.equal(set.status, 0, set.stderr)
    await write.execute({ file_path: file, content: 'next' }, {})
    const get = spawnSync('python3', ['-I', '-c',
      'import os,sys; print(os.getxattr(sys.argv[1], "user.remote_ssh_test").decode())', file,
    ], { encoding: 'utf8' })
    assert.equal(get.status, 0, get.stderr)
    assert.equal(get.stdout.trim(), 'preserve')

    await chmod(file, 0o6755)
    await write.execute({ file_path: file, content: 'non-privileged replacement' }, {})
    assert.equal((await stat(file)).mode & 0o7777, 0o0755, 'ordinary bits survive; setuid/setgid do not')

    const hard = join(dir, 'hard-linked.txt')
    const source = join(dir, 'hard-source.txt')
    await writeFile(source, 'source')
    await link(source, hard)
    await assert.rejects(write.execute({ file_path: hard, content: 'replacement' }, {}), /hard-linked/)
    assert.equal(await readFile(source, 'utf8'), 'source')
    assert.equal(await readFile(hard, 'utf8'), 'source')
  })
})

test('a directory created by another writer keeps its existing permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-file-parent-race-'))
  const helper = await readFile(new URL('../src/files.py', import.meta.url), 'utf8')
  const parent = join(dir, 'shared')
  const file = join(parent, 'file')
  const injection = `import os\noriginal_mkdir = os.mkdir\ndef raced(path, mode):\n    original_mkdir(path, 0o770)\n    os.chmod(path, 0o770)\n    raise FileExistsError(path)\nos.mkdir = raced\n`
  try {
    const result = spawnSync('python3', ['-c', injection + helper, 'write', file, '1', '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881'], {
      input: 'x', encoding: 'utf8', timeout: 5000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal((await stat(parent)).mode & 0o777, 0o770, 'only a directory created by this helper may be chmodded')
    assert.equal(await readFile(file, 'utf8'), 'x')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('remote writes fail closed if preserving existing permissions fails', async () => {
  await withLocalSsh(async (dir) => {
    const file = join(dir, 'private')
    await writeFile(file, 'original')
    const helper = await readFile(new URL('../src/files.py', import.meta.url), 'utf8')
    const injection = `import os\ndef fail(*args):\n    raise PermissionError('permission-copy failed')\nos.fchmod = fail\n`
    const result = spawnSync('python3', ['-c', injection + helper, 'edit', file], {
      input: JSON.stringify({ old_string: 'original', new_string: 'next' }), encoding: 'utf8', timeout: 5000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /permission-copy failed/)
    assert.equal(await readFile(file, 'utf8'), 'original')
    assert.ok(!(await readdir(dir)).some(name => name.startsWith('.remote-ssh-tmp-')))
  })
})

test('remote writes tolerate filesystems without xattr support and strip security.capability', async () => {
  await withLocalSsh(async (dir) => {
    const helper = await readFile(new URL('../src/files.py', import.meta.url), 'utf8')
    const file = join(dir, 'no-xattr.txt')
    await writeFile(file, 'old', { mode: 0o640 })
    const noXattr = `import errno, os\ndef unsupported(path):\n    raise OSError(errno.ENOTSUP, 'Operation not supported')\nos.listxattr = unsupported\n`
    const r1 = spawnSync('python3', ['-c', noXattr + helper, 'write', file, '3', '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae'], {
      input: 'foo', encoding: 'utf8', timeout: 5000,
    })
    assert.equal(r1.status, 0, r1.stderr)
    assert.equal(await readFile(file, 'utf8'), 'foo')
    assert.equal((await stat(file)).mode & 0o777, 0o640)

    const capFile = join(dir, 'cap.txt')
    await writeFile(capFile, 'old')
    const capLog = join(dir, 'xattrs.json')
    const stripCap = `import json, os\nreal_replace = os.replace\nset_calls = []\nos.listxattr = lambda p: ['security.capability', 'user.keep']\ndef fake_get(p, name):\n    if isinstance(p, str): return b'cap-bytes' if name == 'security.capability' else b'kept'\n    raise OSError('missing')\ndef fake_set(fd, name, val):\n    set_calls.append([name, val.decode()])\ndef fake_replace(src, dst):\n    open(${JSON.stringify(capLog)}, 'w').write(json.dumps(set_calls))\n    real_replace(src, dst)\nos.getxattr = fake_get\nos.setxattr = fake_set\nos.replace = fake_replace\n`
    const r2 = spawnSync('python3', ['-c', stripCap + helper, 'write', capFile, '3', '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae'], {
      input: 'foo', encoding: 'utf8', timeout: 5000,
    })
    assert.equal(r2.status, 0, r2.stderr)
    assert.deepEqual(JSON.parse(await readFile(capLog, 'utf8')), [['user.keep', 'kept']])
  })
})

test('remote writes compare existing ownership against the temporary file actual uid/gid', async () => {
  await withLocalSsh(async (dir) => {
    const helper = await readFile(new URL('../src/files.py', import.meta.url), 'utf8')
    const file = join(dir, 'setgid-target.txt')
    await writeFile(file, 'old')
    const chownLog = join(dir, 'chown.json')
    // Simulate a setgid parent directory giving the temp file a different st_gid
    // than os.getegid(), while existing.st_gid === os.getegid().
    const injection = `import json, os\nreal_fstat = os.fstat\nreal_replace = os.replace\nchown_calls = []\ndef fake_fstat(fd):\n    st = real_fstat(fd)\n    class Wrap:\n        def __getattr__(self, k): return getattr(st, k)\n    w = Wrap()\n    w.st_gid = st.st_gid + 1\n    return w\ndef fake_fchown(fd, uid, gid):\n    chown_calls.append([uid, gid])\ndef fake_replace(src, dst):\n    open(${JSON.stringify(chownLog)}, 'w').write(json.dumps(chown_calls))\n    real_replace(src, dst)\nos.fstat = fake_fstat\nos.fchown = fake_fchown\nos.replace = fake_replace\n`
    const result = spawnSync('python3', ['-c', injection + helper, 'write', file, '3', '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae'], {
      input: 'foo', encoding: 'utf8', timeout: 5000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(await readFile(chownLog, 'utf8')).length, 1)
  })
})
