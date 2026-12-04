import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, lstat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { symlink } from 'node:fs/promises'
import { manageTargets } from '../src/manage.js'
import { readTargetStoreStrict, saveTargetStore } from '../src/store.js'

test('a symlinked target store stays a symlink through save and management', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-store-symlink-'))
  const real = join(dir, 'dotfiles', 'targets.json')
  const link = join(dir, 'config', 'targets.json')
  try {
    await mkdir(join(dir, 'dotfiles'))
    await mkdir(join(dir, 'config'))
    await writeFile(real, '[]\n')
    await symlink(real, link)
    await saveTargetStore(link, [{ name: 'kept', ssh: 'kept-host', root: '/', controlPersist: 0 }])
    assert.equal((await lstat(link)).isSymbolicLink(), true, 'save must not replace the configured link')
    assert.equal(JSON.parse(await readFile(real, 'utf8'))[0].name, 'kept')
    await manageTargets({ action: 'remove', target: 'kept' }, link)
    assert.equal((await lstat(link)).isSymbolicLink(), true, 'management must update the link target')
    assert.deepEqual(await readTargetStoreStrict(real), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a dangling target-store symlink is rejected instead of replaced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-store-dangling-'))
  const link = join(dir, 'targets.json')
  try {
    await symlink(join(dir, 'missing.json'), link)
    await assert.rejects(readTargetStoreStrict(link), /symlink to a missing path/)
    await assert.rejects(
      saveTargetStore(link, [{ name: 'x', ssh: 'x', root: '/', controlPersist: 0 }]),
      /symlink to a missing path/,
    )
    assert.equal((await lstat(link)).isSymbolicLink(), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
