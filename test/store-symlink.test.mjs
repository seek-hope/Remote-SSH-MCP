import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, lstat, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { symlink } from 'node:fs/promises'
import { manageTargets } from '../src/manage.js'
import { readTargetStoreStrict, saveTargetStore, withStoreLock } from '../src/store.js'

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

test('a symlinked parent directory canonicalizes the lock path for absent and existing stores', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-store-parent-link-'))
  const realDir = join(dir, 'real')
  const linkDir = join(dir, 'link')
  const storeUrl = new URL('../src/store.js', import.meta.url).href
  const lockOpts = { timeoutMs: 120, graceMs: 1000, retryMs: 10 }
  const spawnLockAttempt = (storePath) => new Promise((resolve, reject) => {
    const script = [
      `import { withStoreLock } from ${JSON.stringify(storeUrl)}`,
      `await withStoreLock(${JSON.stringify(storePath)}, async () => {}, ${JSON.stringify(lockOpts)})`,
    ].join('\n')
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stderr }))
  })
  const verifyConcurrentSerialization = async () => {
    let active = 0
    let maxActive = 0
    const order = []
    await Promise.all([
      withStoreLock(join(linkDir, 'targets.json'), async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 40))
        order.push('link')
        active--
      }, { timeoutMs: 3000, graceMs: 1000, retryMs: 10 }),
      withStoreLock(join(realDir, 'targets.json'), async () => {
        active++
        maxActive = Math.max(maxActive, active)
        order.push('real')
        active--
      }, { timeoutMs: 3000, graceMs: 1000, retryMs: 10 }),
    ])
    assert.equal(maxActive, 1)
    assert.deepEqual(order.sort(), ['link', 'real'])
  }
  try {
    await mkdir(realDir)
    await symlink(realDir, linkDir)
    await withStoreLock(join(linkDir, 'targets.json'), async () => {
      assert.equal((await lstat(join(realDir, 'targets.json.lock'))).isDirectory(), true)
      const contender = await spawnLockAttempt(join(realDir, 'targets.json'))
      assert.notEqual(contender.code, 0)
      assert.match(contender.stderr, /timed out/)
    }, { timeoutMs: 3000, graceMs: 1000, retryMs: 10 })

    await verifyConcurrentSerialization()
    await saveTargetStore(join(linkDir, 'targets.json'), [])
    await verifyConcurrentSerialization()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
