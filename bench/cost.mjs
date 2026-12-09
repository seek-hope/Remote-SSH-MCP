import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createServer } from '../src/server.js'
import { installLocalSsh, remoteCommand } from '../test/helpers.mjs'

// Local fixture measurements: bytes and process counts, not network/token claims.
const server = createServer({ storeFile: '/tmp/remote-ssh-bench-unused.json' })
const client = new Client({ name: 'cost-bench', version: '1' })
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
await server.connect(serverTransport)
await client.connect(clientTransport)
const { tools } = await client.listTools()
const metadata = {
  tools: tools.map(tool => tool.name),
  tools_list_bytes: Buffer.byteLength(JSON.stringify(tools)),
  instructions_bytes: Buffer.byteLength(client.getInstructions()),
}
await client.close()
await server.close()

const ssh = await installLocalSsh()
const root = await mkdtemp(join(tmpdir(), 'remote-ssh-cost-'))
const previousJobs = process.env.REMOTE_SSH_JOB_DIR
const previousControl = process.env.REMOTE_SSH_CONTROL_DIR
const previousConfig = process.env.REMOTE_SSH_SSH_CONFIG_FILE
const config = join(ssh.dir, 'config')
await import('node:fs/promises').then(({ writeFile }) => writeFile(config, 'Host *\n  ControlPath /tmp/remote-ssh-bench-control\n'))
process.env.REMOTE_SSH_SSH_CONFIG_FILE = config
process.env.REMOTE_SSH_CONTROL_DIR = join(root, 'control')
process.env.REMOTE_SSH_JOB_DIR = join(root, 'jobs')
const target = { name: 'bench', backend: 'tailscale', node: 'bench', user: 'bench', workdir: root, allow_root: false }
const targetsFile = join(root, 'targets.json')
await import('node:fs/promises').then(({ writeFile }) => writeFile(targetsFile, JSON.stringify([target])))
const measuredServer = createServer({ storeFile: targetsFile, verifyEndpoint: async target => target })
const measuredClient = new Client({ name: 'cost-bench', version: '1' })
const [left, right] = InMemoryTransport.createLinkedPair()
await measuredServer.connect(right)
await measuredClient.connect(left)
const call = (name, args) => measuredClient.callTool({ name, arguments: args })
const calls = []
try {
  for (const [phase, name, args] of [
    ['cold', 'ssh_bash', { target: 'bench', command: 'printf hello' }],
    ['warm', 'ssh_bash', { target: 'bench', command: 'printf again' }],
    ['warm', 'ssh_read', { target: 'bench', file_path: 'bench.txt' }],
  ]) {
    if (name === 'ssh_read') await call('ssh_write', { target: 'bench', file_path: 'bench.txt', content: 'hello\n' })
    const before = (await ssh.readLog()).length
    const started = performance.now()
    const result = await call(name, args)
    const elapsed_ms = performance.now() - started
    const log = (await ssh.readLog()).slice(before)
    calls.push({
      phase, tool: name, elapsed_ms: Number(elapsed_ms.toFixed(2)),
      result_bytes: Buffer.byteLength(result.content[0].text),
      ssh_processes: log.length,
      helper_upload_bytes: log.filter(row => remoteCommand(row).includes('python3 -I')).reduce((sum, row) => sum + Buffer.byteLength(remoteCommand(row)), 0),
      is_error: result.isError === true,
    })
  }
  console.log(JSON.stringify({ environment: 'local fake SSH bridge; not a network or tokenizer benchmark', metadata, calls }, null, 2))
} finally {
  await measuredClient.close()
  await measuredServer.close()
  for (const [key, name] of [[previousJobs, 'REMOTE_SSH_JOB_DIR'], [previousConfig, 'REMOTE_SSH_SSH_CONFIG_FILE'], [previousControl, 'REMOTE_SSH_CONTROL_DIR']]) {
    if (key === undefined) delete process.env[name]
    else process.env[name] = key
  }
  await ssh.cleanup()
  await rm(root, { recursive: true, force: true })
}
