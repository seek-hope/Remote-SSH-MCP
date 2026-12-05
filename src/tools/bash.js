import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { sshExec, shq } from '../ssh.js'
import { resolveRemote } from '../target.js'
import { checkArgs, defTextTool } from '../toolkit.js'
import { hasBinaryContent } from './files.js'

const JOB_SCRIPT = readFileSync(new URL('../jobs.py', import.meta.url), 'utf8')
const MAX_STDIN_BYTES = 4 * 1024 * 1024

export async function remoteJob(target, request, signal, { timeoutMs = 120_000 } = {}) {
  const output = await sshExec({
    target: target.ssh, port: target.port, controlPersist: target.controlPersist,
    command: `python3 -I -X utf8 -c ${shq(JOB_SCRIPT)}`,
    stdin: JSON.stringify(request), signal, timeoutMs,
  })
  return JSON.parse(output.toString('utf8'))
}

const argsSpec = {
  action: '?string', command: '?string', workdir: '?string', description: '?string',
  timeoutMs: '?integer', run_in_background: '?boolean', stdin: '?string',
  job_id: '?string', offset: '?integer', limit: '?integer', cleanup: '?boolean',
}
const commandFields = ['command', 'workdir', 'timeoutMs', 'run_in_background', 'stdin', 'description']
const isJobId = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)

export function normalizeBashArgs(input) {
  const a = checkArgs('bash', input, argsSpec)
  const action = a.action ?? (a.run_in_background ? 'start' : 'run')
  if (!['run', 'start', 'output', 'kill'].includes(action)) throw new Error(`bash: unknown action "${action}"`)
  if (a.limit !== undefined && (a.limit < 4 || a.limit > 65536)) throw new Error('bash: limit must be between 4 and 65536 bytes')
  if (action === 'output' || action === 'kill') {
    if (!isJobId(a.job_id)) throw new Error(`bash: action ${action} requires a UUID job_id`)
    for (const key of commandFields) if (a[key] !== undefined) throw new Error(`bash: ${key} is not valid for action ${action}`)
    if (action === 'kill' && (a.offset !== undefined || a.limit !== undefined || a.cleanup !== undefined)) throw new Error('bash: kill accepts only target and job_id')
    if (a.offset !== undefined && (!Number.isSafeInteger(a.offset) || a.offset < 0)) throw new Error('bash: offset must be a non-negative safe integer')
    return { action, job_id: a.job_id.toLowerCase(), offset: a.offset, limit: a.limit, cleanup: a.cleanup }
  }
  if (!a.command) throw new Error(`bash: action ${action} requires a non-empty command`)
  for (const key of ['offset', 'cleanup']) if (a[key] !== undefined) throw new Error(`bash: ${key} is not valid for action ${action}`)
  if (a.job_id !== undefined && !isJobId(a.job_id)) throw new Error('bash: job_id must be a UUID')
  if (a.run_in_background === true && action !== 'start') throw new Error('bash: run_in_background requires action start')
  if (action === 'start' && a.timeoutMs !== undefined) throw new Error('bash: timeoutMs applies only to foreground run')
  if (hasBinaryContent(a.command)) throw new Error('bash: command must be UTF-8 text without NUL bytes or unpaired surrogates')
  if (hasBinaryContent(a.workdir ?? '')) throw new Error('bash: workdir must be UTF-8 text without NUL bytes or unpaired surrogates')
  if (hasBinaryContent(a.stdin ?? '')) throw new Error('bash: stdin must be UTF-8 text without NUL bytes or unpaired surrogates')
  if (Buffer.byteLength(a.stdin ?? '', 'utf8') > MAX_STDIN_BYTES) throw new Error('bash: stdin exceeds 4 MiB; write input to a remote file or process it in chunks')
  return { ...a, action, job_id: a.job_id?.toLowerCase() }
}

export function makeBashTool(target, cwd = target.root) {
  return defTextTool({
    name: 'bash',
    description: 'Run any bash command with the remote account permissions, including sudo, su, find and grep. No interactive TTY. action run (default) waits up to timeoutMs; start detaches. Both return job_id and retain complete merged stdout/stderr for action output. stdin is optional UTF-8, otherwise /dev/null. Use output next_offset for pagination and action kill to terminate. Always check status/exit_code before retrying side effects; cleanup deletes a fully-read finished job.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { enum: ['run', 'start', 'output', 'kill'], description: 'Default run; start detaches, output reads, kill terminates a job.' },
        command: { type: 'string', minLength: 1, description: 'Any bash command for run/start; remote needs bash and python3.' },
        workdir: { type: 'string', description: 'Remote working directory, default target root; each call has a fresh shell.' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 600000, description: 'Foreground wait, default 120000, excluding connection preparation. Timeout leaves the job running for output/kill.' },
        run_in_background: { type: 'boolean', description: 'Compatibility spelling for action start.' },
        stdin: { type: 'string', description: 'UTF-8 input sent then closed; not an interactive channel; maximum 4 MiB. Store larger input in a remote file.' },
        limit: { type: 'integer', minimum: 4, maximum: 65536, description: 'Output page bytes; run default 32768, output default 16384, maximum 65536.' },
        job_id: { type: 'string', description: 'UUID returned by run/start, required for output/kill; use the same target. For run/start, optionally pre-generate a fresh UUID so a lost response can be recovered with output; reuse of an existing job is rejected.' },
        offset: { type: 'integer', minimum: 0, description: 'Byte offset for output, default 0; pass next_offset to continue without duplicates.' },
        cleanup: { type: 'boolean', description: 'For output: permanently delete after reading all retained output; refused for running/lost jobs.' },
        description: { type: 'string', description: 'Optional compatibility label; ignored.' },
      },
      required: [],
    },
    validate: normalizeBashArgs,
    async execute(args, exec) {
      const a = normalizeBashArgs(args)
      if (a.action === 'output' || a.action === 'kill') {
        return JSON.stringify(await remoteJob(target, {
          action: a.action, job_id: a.job_id, offset: a.offset, limit: a.limit, cleanup: a.cleanup,
        }, exec.signal))
      }
      const dir = resolveRemote(a.workdir ?? '.', cwd)
      const job_id = a.job_id ?? randomUUID()
      const waitMs = a.action === 'start' ? 0 : a.timeoutMs ?? 120_000
      let result
      try {
        result = await remoteJob(target, {
          action: 'start', job_id, workdir: dir, command: a.command,
          stdin: a.stdin, wait_ms: waitMs,
          result_limit: a.action === 'start' ? 4 : a.limit ?? 32768,
        }, exec.signal, {
          // Leave time for the remote worker's kill escalation and final page.
          timeoutMs: waitMs + 30_000,
        })
      } catch (error) {
        if (error.message.includes('__REMOTE_SSH_JOB_EXISTS__')) {
          throw new Error(`bash: job ${job_id} already exists on this remote host; query it with action="output" or use a fresh UUID. No new command was started.`)
        }
        throw new Error(`Command may have started job ${job_id}; query it with bash action="output" before retrying. ${error.message}`)
      }
      if (a.action === 'start') return JSON.stringify(result)
      let output = result.output
      if (result.reclaimed_jobs) output += `\n[reclaimed ${result.reclaimed_jobs} expired job logs (${result.reclaimed_bytes} bytes)]`
      if (result.has_more) output += `\n[output continues; bash action="output", job_id="${job_id}", offset=${result.next_offset}]`
      if (result.status === 'running') output += '\n[job is still running]'
      if (result.stop_reason) output += `\n[job stopped: ${result.stop_reason}]`
      return `${output}\n[job_id: ${job_id}]\n[status: ${result.status}; exit code: ${result.exit_code ?? 'unknown'}]`
    },
  })
}
