import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, chmod, lstat, rm, symlink } from 'node:fs/promises'
import { createServer as listen } from 'node:net'
import { userInfo, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createServer } from '../src/server.js'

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

test('a real loopback OpenSSH master supports the complete v3 coding workflow', { skip: !supported && 'requires an unprivileged local sshd and ssh-keygen', timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remote-ssh-openssh-'))
  const home = join(dir, 'home')
  const workspace = join(dir, 'workspace')
  const control = join(dir, 'control')
  const port = await reservePort()
  const hostKey = join(dir, 'host_key')
  const identity = join(dir, 'identity')
  const config = join(dir, 'sshd_config')
  const clientConfig = join(home, '.ssh', 'config')
  const jobs = join(dir, 'jobs')
  let daemon
  let client
  let server
  let clientTransport
  let serverTransport
  let previousEnv
  try {
    await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 })
    await mkdir(workspace, { mode: 0o700 })
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey])
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', identity])
    await writeFile(join(dir, 'authorized_keys'), await readFile(`${identity}.pub`), { mode: 0o600 })
    await writeFile(config, [
      `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${hostKey}`, `PidFile ${join(dir, 'sshd.pid')}`,
      `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`, `SetEnv REMOTE_SSH_JOB_DIR=${jobs}`,
      'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
      'PubkeyAuthentication yes', `AllowUsers ${userInfo().username}`, 'LogLevel ERROR',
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
    await writeFile(clientConfig, [
      'Host remote-ssh-loopback-test', '  HostName 127.0.0.1', `  Port ${port}`,
      `  User ${userInfo().username}`, `  IdentityFile ${identity}`, '  IdentitiesOnly yes',
      '  StrictHostKeyChecking yes', `  UserKnownHostsFile ${join(home, '.ssh', 'known_hosts')}`,
      '  GlobalKnownHostsFile /dev/null',
    ].join('\n') + '\n', { mode: 0o600 })
    await chmod(home, 0o700)
    await writeFile(join(dir, 'targets.json'), JSON.stringify([{
      name: 'loopback', backend: 'openssh', ssh: 'remote-ssh-loopback-test', workdir: workspace,
    }]))
    const controlOp = op => exec('ssh', ['-F', clientConfig, '-o', `ControlPath=${control}/%C`, '-O', op, 'remote-ssh-loopback-test'])
    const env = { REMOTE_SSH_SSH_CONFIG_FILE: clientConfig, REMOTE_SSH_CONTROL_DIR: control }
    previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
    Object.assign(process.env, env)
    server = createServer({
      storeFile: join(dir, 'targets.json'),
      verifyEndpoint: async target => ({ ...target, remote_user: userInfo().username, root_mode: 'sudo' }),
    })
    client = new Client({ name: 'real-openssh-test', version: '1' })
    ;[clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const call = async (name, args) => {
      if (process.env.REMOTE_SSH_TEST_TRACE) console.error('OPENSSH CALL', name, args.action ?? args.command ?? '')
      const result = await client.callTool({ name, arguments: args })
      if (process.env.REMOTE_SSH_TEST_TRACE) console.error('OPENSSH DONE', name, result.structuredContent?.status ?? '')
      assert.notEqual(result.isError, true, result.content[0]?.text)
      return result.structuredContent
    }
    const drain = async job => {
      let result = job
      const chunks = [job.output ?? '']
      for (let index = 0; index < 100 && (['running', 'started'].includes(result.status) || result.has_more); index++) {
        const running = ['running', 'started'].includes(result.status)
        result = await call('ssh_job', {
          target: 'loopback', action: running ? 'wait' : 'output', job_id: job.job_id,
          offset: result.next_offset, ...(running ? { timeout_ms: 2000 } : {}),
        })
        chunks.push(result.output ?? '')
      }
      return { ...result, output: chunks.join('') }
    }
    await call('ssh_bash', { target: 'loopback', command: 'true' })
    await controlOp('exit')
    const resolved = await exec('ssh', ['-F', clientConfig, '-o', `ControlPath=${control}/%C`, '-G', 'remote-ssh-loopback-test'])
    const socketPath = resolved.stdout.match(/^controlpath (.+)$/m)?.[1]
    assert.ok(socketPath?.startsWith(`${control}/`), resolved.stdout)
    const leaveStaleSocket = async () => {
      await exec('python3', ['-c', 'import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', socketPath])
      assert.ok((await lstat(socketPath)).isSocket())
    }
    await leaveStaleSocket()
    await call('ssh_bash', { target: 'loopback', command: 'true' })
    assert.equal((await call('ssh_targets', { action: 'status', target: 'loopback' })).targets[0].control_master_active, true)
    await call('ssh_write', { target: 'loopback', file_path: 'hello.txt', content: 'hello\nold\n' })
    await controlOp('exit')
    await leaveStaleSocket()
    assert.equal((await call('ssh_read', { target: 'loopback', file_path: 'hello.txt' })).content, 'hello\nold\n')
    assert.equal((await call('ssh_targets', { action: 'status', target: 'loopback' })).targets[0].control_master_active, true)
    await call('ssh_edit', { target: 'loopback', file_path: 'hello.txt', old_string: 'old', new_string: 'world' })
    assert.equal((await call('ssh_read', { target: 'loopback', file_path: 'hello.txt' })).content, 'hello\nworld\n')
    assert.equal(await readFile(join(workspace, 'hello.txt'), 'utf8'), 'hello\nworld\n')
    assert.equal((await call('ssh_grep', { target: 'loopback', pattern: 'world' })).count, 1)
    assert.equal((await call('ssh_glob', { target: 'loopback', pattern: '*.txt' })).count, 1)
    await mkdir(join(workspace, 'releases', 'current'), { recursive: true })
    await symlink('releases/current', join(workspace, 'active'))
    await call('ssh_write', { target: 'loopback', file_path: 'active/../notes', content: 'release notes' })
    assert.equal((await drain(await call('ssh_bash', { target: 'loopback', workdir: 'active/..', command: 'cat notes' }))).output, 'release notes')
    const foreground = await drain(await call('ssh_bash', { target: 'loopback', command: 'printf "cwd=%s\\n" "$PWD"; cat; exit 7', stdin: 'stdin-data' }))
    assert.match(foreground.output, new RegExp(`cwd=${workspace}`))
    assert.match(foreground.output, /stdin-data/)
    assert.equal(foreground.status, 'completed')
    assert.equal(foreground.exit_code, 7)
    const started = await call('ssh_bash', { target: 'loopback', action: 'start', command: 'printf begin; sleep 0.15; printf end' })
    assert.ok((await lstat(join(jobs, started.job_id))).isDirectory(), 'sshd uses the isolated job store')
    const output = await drain(started)
    assert.equal(output.output, 'beginend')
    assert.equal(output.exit_code, 0)
    assert.equal((await call('ssh_job', { target: 'loopback', action: 'cleanup', job_id: started.job_id, offset: output.next_offset })).cleaned_up, true)
    await controlOp('exit')
  } catch (error) {
    console.error('OPENSSH WORKFLOW ERROR', error)
    throw error
  } finally {
    await Promise.race([clientTransport?.close().catch(() => {}), delay(1000)])
    await Promise.race([serverTransport?.close().catch(() => {}), delay(1000)])
    await Promise.race([client?.close().catch(() => {}), delay(2000)])
    await Promise.race([server?.close().catch(() => {}), delay(2000)])
    if (typeof previousEnv !== 'undefined') {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise(resolve => daemon.once('close', resolve))
      daemon.kill('SIGTERM')
      await Promise.race([exited, delay(2000)])
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL')
      await Promise.race([exited, delay(2000)])
    }
    await rm(dir, { recursive: true, force: true })
  }
})
