import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
const fakeSsh = `#!${process.execPath}
const fs = require('node:fs')
const dir = process.env.REMOTE_SSH_CONTROL_DIR
if (process.argv.includes('-G')) {
  console.log('hostname test\\nuser test\\nport 22\\ncontrolpath ' + dir + '/socket')
} else if (process.argv.includes('-O')) {
  process.exit(255)
} else {
  fs.writeFileSync(dir + '/pid', String(process.pid))
  setTimeout(() => process.exit(1), 15000)
}
`

for (const event of ['EOF', 'SIGINT', 'SIGTERM']) {
  test(`CLI ${event} reaps the shared warm-up and releases its socket lock`, { skip: process.platform === 'win32' }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-cli-'))
    const control = join(dir, 'control')
    const store = join(dir, 'targets.json')
    let child, pid
    try {
      await writeFile(join(dir, 'ssh'), fakeSsh, { mode: 0o755 })
      await writeFile(store, JSON.stringify([{ name: 'dev', ssh: 'test', backend: 'openssh', workdir: '/tmp' }]), { mode: 0o600 })
      child = spawn(process.execPath, [cli, '--targets', store], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, REMOTE_SSH_CONTROL_DIR: control },
      })
      const exited = once(child, 'exit')
      let output = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stderr.on('data', chunk => { output += chunk })
      const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
      send({ method: 'initialize', id: 1, params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
      send({ method: 'notifications/initialized' })
      send({ method: 'tools/call', id: 2, params: { name: 'ssh_read', arguments: { target: 'dev', file_path: 'example' } } })
      const deadline = Date.now() + 5000
      while (!pid && Date.now() < deadline && child.exitCode === null) {
        await delay(20)
        pid = Number(await readFile(join(control, 'pid'), 'utf8').catch(() => ''))
      }
      assert.ok(pid, `warm-up did not start: ${output}`)
      assert.ok((await readdir(control)).includes('socket.lock'))
      if (event === 'EOF') child.stdin.end()
      else child.kill(event)
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
      const status = await exited
      clearTimeout(timer)
      assert.deepEqual(status, [0, null], output)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      pid = undefined
      assert.deepEqual(await readdir(control), ['pid'])
    } finally {
      if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      if (pid) { try { process.kill(pid, 'SIGKILL') } catch {} }
      await rm(dir, { recursive: true, force: true })
    }
  })
}
