import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises'
import { createServer as listen, createServer as createSocket } from 'node:net'
import { userInfo } from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const exec = promisify(execFile)
const sshd = '/usr/sbin/sshd'
const supported = process.platform === 'linux' && existsSync(sshd) && existsSync('/usr/bin/ssh-keygen')

async function reservePort() {
  const socket = listen()
  await new Promise((resolve, reject) => socket.listen(0, '127.0.0.1', resolve).once('error', reject))
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

async function until(check, detail = () => '') {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await delay(20)
  }
  throw new Error(`local sshd did not become ready: ${detail()}`)
}

test('a real loopback OpenSSH master supports the complete text coding workflow', { skip: !supported && 'requires an unprivileged local sshd and ssh-keygen', timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-openssh-'))
  const home = join(dir, 'home')
  const workspace = join(dir, 'workspace')
  const control = join(dir, 'control')
  const port = await reservePort()
  const hostKey = join(dir, 'host_key')
  const identity = join(dir, 'identity')
  const config = join(dir, 'sshd_config')
  const previous = Object.fromEntries(['REMOTE_SSH_SSH_CONFIG_FILE', 'REMOTE_SSH_CONTROL_DIR', 'REMOTE_SSH_JOB_DIR'].map(key => [key, process.env[key]]))
  let daemon
  let client
  try {
    await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 })
    await mkdir(workspace, { mode: 0o700 })
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey])
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', identity])
    await writeFile(join(dir, 'authorized_keys'), await readFile(`${identity}.pub`), { mode: 0o600 })
    await writeFile(config, [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `PidFile ${join(dir, 'sshd.pid')}`,
      `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
      'StrictModes no',
      'UsePAM no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PubkeyAuthentication yes',
      `AllowUsers ${userInfo().username}`,
      'LogLevel ERROR',
    ].join('\n') + '\n', { mode: 0o600 })
    await exec(sshd, ['-t', '-f', config])
    daemon = spawn(sshd, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] })
    let errors = ''
    daemon.stderr.on('data', chunk => { errors += chunk })
    daemon.on('error', error => { errors += error.message })
    await until(async () => readFile(join(dir, 'sshd.pid')).then(() => true, () => false), () => errors)
    assert.equal(daemon.exitCode, null, errors)
    const hostPublic = (await readFile(`${hostKey}.pub`, 'utf8')).trim().split(' ').slice(0, 2).join(' ')
    await writeFile(join(home, '.ssh', 'known_hosts'), `[127.0.0.1]:${port} ${hostPublic}\n`, { mode: 0o600 })
    await writeFile(join(home, '.ssh', 'config'), [
      'Host remote-ssh-loopback-test',
      '  HostName 127.0.0.1',
      `  Port ${port}`,
      `  User ${userInfo().username}`,
      `  IdentityFile ${identity}`,
      '  IdentitiesOnly yes',
      '  StrictHostKeyChecking yes',
      `  UserKnownHostsFile ${join(home, '.ssh', 'known_hosts')}`,
      '  GlobalKnownHostsFile /dev/null',
    ].join('\n') + '\n', { mode: 0o600 })
    await chmod(home, 0o700)
    const env = { ...process.env,
      REMOTE_SSH_SSH_CONFIG_FILE: join(home, '.ssh', 'config'),
      REMOTE_SSH_CONTROL_DIR: control,
      REMOTE_SSH_JOB_DIR: join(dir, 'jobs'),
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli.js', import.meta.url)), '--targets', join(dir, 'targets.json')],
      env, stderr: 'pipe',
    })
    client = new Client({ name: 'real-openssh-test', version: '1' })
    await client.connect(transport)
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args })
      assert.notEqual(result.isError, true, result.content[0]?.text)
      return result.content[0].text
    }
    await call('ssh_target', { action: 'add', name: 'loopback', ssh: 'remote-ssh-loopback-test', root: workspace })
    await call('ssh_target', { action: 'disconnect', target: 'loopback' })
    // Reproduce a crashed MCP: OpenSSH checks refuse a real but unowned socket.
    // A stale husk must not make subsequent authentication disable multiplexing.
    const resolved = await exec('ssh', ['-F', join(home, '.ssh', 'config'), '-o', `ControlPath=${control}/%C`, '-G', 'remote-ssh-loopback-test'])
    const socketPath = resolved.stdout.match(/^controlpath (.+)$/m)?.[1]
    assert.ok(socketPath?.startsWith(`${control}/`), resolved.stdout)
    const leaveStaleSocket = async () => {
      const controlSocket = createSocket()
      await new Promise((resolve, reject) => controlSocket.listen(socketPath, resolve).once('error', reject))
      await new Promise(resolve => controlSocket.close(resolve))
    }
    await leaveStaleSocket()
    const recovery = JSON.parse(await call('ssh_target', { action: 'connect', target: 'loopback' }))
    assert.equal(recovery.connected, true, `recovered from ${socketPath}`)
    assert.equal(JSON.parse(await call('ssh_target', { action: 'status', target: 'loopback' })).connected, true)
    await call('write', { file_path: 'hello.txt', content: 'hello\nold\n' })
    await call('ssh_target', { action: 'disconnect', target: 'loopback' })
    await leaveStaleSocket()
    await call('read', { file_path: 'hello.txt' })
    assert.equal(JSON.parse(await call('ssh_target', { action: 'status', target: 'loopback' })).connected, true, 'the ordinary ControlMaster=auto path recovers too')
    await call('edit', { file_path: 'hello.txt', old_string: 'old', new_string: 'world' })
    assert.match(await call('read', { file_path: 'hello.txt' }), /2\tworld/)
    assert.equal(await readFile(join(workspace, 'hello.txt'), 'utf8'), 'hello\nworld\n')
    const foreground = await call('bash', { command: 'printf "cwd=%s\\n" "$PWD"; cat; exit 7', stdin: 'stdin-data' })
    assert.match(foreground, new RegExp(`cwd=${workspace}`))
    assert.match(foreground, /stdin-data/)
    assert.match(foreground, /status: completed; exit code: 7/)
    const started = JSON.parse(await call('bash', { action: 'start', command: 'printf begin; sleep 0.15; printf end' }))
    let output
    for (let i = 0; i < 100; i++) {
      output = JSON.parse(await call('bash', { action: 'output', job_id: started.job_id }))
      if (output.status === 'completed') break
      await delay(20)
    }
    assert.equal(output.output, 'beginend')
    assert.equal(output.exit_code, 0)
    assert.equal(JSON.parse(await call('bash', { action: 'output', job_id: started.job_id, cleanup: true })).cleaned_up, true)
    await call('ssh_target', { action: 'status', target: 'loopback' })
    await call('ssh_target', { action: 'disconnect', target: 'loopback' })
  } finally {
    await client?.close().catch(() => {})
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise(resolve => daemon.once('close', resolve))
      daemon.kill('SIGTERM')
      await Promise.race([exited, delay(2000)])
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL')
      await exited
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
})
