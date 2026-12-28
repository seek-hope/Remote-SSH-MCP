import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sshExec, shq } from '../ssh.js'
import { hasUnpairedSurrogate, resolveRemote } from '../targets.js'
import { checkArgs, defTextTool, helperFailure, helperStderr, parseRemoteJson, rememberHelperFailure, structured } from '../toolkit.js'
import { remoteFailure } from '../registry.js'
import { ToolError, helperFailureError } from '../errors.js'
import { obtainPassword } from '../sudo-password.js'
import { dropCachedSudoPassword, sudoCacheKey, sudoCacheRenewal, sudoCacheTtlMs } from '../sudocache.js'

const JOB_SCRIPT = readFileSync(new URL('../jobs.py', import.meta.url), 'utf8')
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const jobOutput = {
  target: { type: 'string' }, principal: { enum: ['user', 'root'] }, job_id: { type: 'string' },
  status: { type: 'string' }, exit_code: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  output: { type: 'string' }, next_offset: { type: 'integer' }, has_more: { type: 'boolean' },
  log_bytes: { type: 'integer' }, read_offset: { type: 'integer' },
  cleanup_offset: { type: 'integer', description: 'Final offset for optional cleanup of a fully read, finished job.' },
  next_call: {
    type: 'object', required: ['tool', 'arguments'], properties: {
      tool: { enum: ['ssh_job'] },
      arguments: {
        type: 'object', required: ['action', 'target', 'principal', 'job_id', 'offset'], properties: {
          action: { enum: ['output', 'wait'] }, target: { type: 'string' }, principal: { enum: ['user', 'root'] },
          job_id: { type: 'string' }, offset: { type: 'integer' },
        },
      },
    },
  },
  reclaimed_jobs: { type: 'integer' }, reclaimed_bytes: { type: 'integer' },
  output_limit_exceeded: { type: 'boolean' }, output_limit_bytes: { type: 'integer' }, stop_reason: { type: 'string' },
  cleaned_up: { type: 'boolean' }, warning: { type: 'string' }, worker_missing: { type: 'boolean' }, output_detached: { type: 'boolean' },
}

/**
 * Remote codes that keep a distinct, actionable meaning. Anything else keeps
 * the helper's code in details.remote_code and surfaces REMOTE_HELPER_FAILED.
 */
const JOB_CODES = {
  JOB_NOT_FOUND: 'JOB_NOT_FOUND',
  JOB_EXISTS: 'JOB_EXISTS',
  JOB_NOT_CLEANABLE: 'JOB_NOT_CLEANABLE',
  WORKDIR_INVALID: 'WORKDIR_INVALID',
  REMOTE_PLATFORM_UNSUPPORTED: 'REMOTE_PLATFORM_UNSUPPORTED',
  OFFSET_OUT_OF_RANGE: 'OFFSET_OUT_OF_RANGE',
  JOB_BUDGET_EXHAUSTED: 'JOB_BUDGET_EXHAUSTED',
  JOB_ADMISSION_TIMEOUT: 'JOB_ADMISSION_TIMEOUT',
  JOB_LOCK_TIMEOUT: 'JOB_LOCK_TIMEOUT',
  JOB_STATE_UNAVAILABLE: 'JOB_STATE_UNAVAILABLE',
  REMOTE_CONFIG_INVALID: 'REMOTE_CONFIG_INVALID',
}
/** A failure after the helper committed, or an ID collision, leaves a record. */
const jobRecordMayExist = helper => helper.code === 'JOB_EXISTS' || helper.committed === true
/** The wrapper's own sudo-stage exit codes. */
const SUDO_AUTH_EXIT = 97
const SUDO_TICKET_EXIT = 96

export async function remoteJob(target, request, signal, timeoutMs = 120_000, password) {
  const interpreter = `python3 -I -X utf8 -c ${shq(JOB_SCRIPT)}`
  let renewSudo
  let command = interpreter
  if (target.principal === 'root' && target.backend === 'openssh' && target.root_mode === 'sudo') {
    renewSudo = sudoCacheRenewal(sudoCacheKey(target), sudoIdentity(target))
    command = password === undefined
      ? [
          // -H is a command option; sudo rejects it together with -v/-k.
          `if ! sudo -n -v; then printf '%s\\n' '__REMOTE_SSH_SUDO_AUTH__' >&2; exit 97; fi`,
          `sudo -n -H -- ${interpreter}`,
          '__remote_ssh_status=$?; exit "$__remote_ssh_status"',
        ].join('\n')
      : [
          'IFS= read -r __remote_ssh_sudo_pw',
          `if ! sudo -n -v; then printf '%s\\n' "$__remote_ssh_sudo_pw" | sudo -S -p '' -v || { printf '%s\\n' '__REMOTE_SSH_SUDO_AUTH__' >&2; exit 97; }; fi`,
          // Some hosts (timestamp_timeout=0, no usable ticket directory) cannot
          // keep the credential the password just validated. Detect that here,
          // before consuming it, so the caller gets a clear diagnosis.
          `if ! sudo -n -v; then printf '%s\\n' '__REMOTE_SSH_SUDO_TICKET__' >&2; exit 96; fi`,
          'unset __remote_ssh_sudo_pw',
          `sudo -n -H -- ${interpreter}`,
          '__remote_ssh_status=$?; exit "$__remote_ssh_status"',
        ].join('\n')
  }
  if (password !== undefined && (!Buffer.isBuffer(password) || password.includes(0) || password.includes(10) || password.includes(13))) {
    password?.fill(0)
    throw new ToolError('INVALID_SUDO_PASSWORD', 'The sudo password must not contain NUL or newline characters.', { retrySafe: true })
  }
  request = { ...request, trace: true, budget_ms: Math.max(1, timeoutMs - 2000) }
  const payload = password === undefined ? JSON.stringify(request) : Buffer.concat([password, Buffer.from('\n'), Buffer.from(JSON.stringify(request))])
  password?.fill(0)
  let phase = 'ssh_or_interpreter'
  let partial = ''
  const stderr = helperStderr(chunk => {
    const lines = (partial + chunk.toString('utf8')).split('\n')
    partial = lines.pop().slice(-80)
    for (const line of lines) {
      const match = /^__REMOTE_SSH_PHASE__([a-z_]{1,32})\r?$/.exec(line)
      if (match) phase = match[1]
      // The helper starts after sudo accepts either a ticket or a password.
      if (match?.[1] === 'request' && renewSudo) {
        renewSudo()
        renewSudo = undefined
      }
    }
  })
  try {
    const output = await sshExec({
      target: target.ssh, hostName: target.hostName, port: target.port, backend: target.backend, controlPersist: target.controlPersist,
      command,
      stdin: payload, wipeStdin: password !== undefined, signal, timeoutMs,
      onStderr: stderr.collect,
    })
    const result = parseRemoteJson(output, 'job')
    if (result?.job_id !== request.job_id || typeof result.status !== 'string') {
      throw new ToolError('INVALID_REMOTE_RESPONSE', 'Unexpected job identity or status in the helper response.')
    }
    return result
  } catch (error) {
    if (error.code === 'SSH_TIMEOUT') {
      error.details = { ...error.details, phase }
      error.message += ' (last observed phase: ' + phase + ')'
    }
    if (stderr.failure !== undefined) rememberHelperFailure(error, stderr.failure)
    throw error
  } finally {
    if (Buffer.isBuffer(payload)) payload.fill(0)
  }
}

function cleanText(value, label, empty = true) {
  if (typeof value !== 'string' || (!empty && !value) || value.includes('\0') || hasUnpairedSurrogate(value)) {
    throw new Error(`${label} must be ${empty ? '' : 'non-empty '}UTF-8 text without NUL or unpaired surrogates`)
  }
}

function jobResult(target, principal, result, action) {
  const value = { ...result, target: target.name, principal, root_mode: target.root_mode }
  const { job_id, status, read_offset, next_offset, log_bytes, has_more } = result
  const live = status === 'running' || status === 'started'
  const terminal = ['completed', 'killed', 'lost'].includes(status)
  if (!result.cleaned_up && Number.isSafeInteger(read_offset)) {
    // A kill snapshot is only a preview and does not advance the read cursor.
    const offset = action === 'kill' ? read_offset : Math.min(read_offset, next_offset)
    const unread = offset < log_bytes || (action !== 'kill' && has_more)
    if (live || (terminal && unread)) {
      // An empty page at a live EOF may contain only a partial UTF-8 character.
      const wait = live && (!unread || (!result.output && offset === next_offset))
      value.next_call = { tool: 'ssh_job', arguments: { target: target.name, principal, job_id, action: wait ? 'wait' : 'output', offset } }
    } else if (terminal && read_offset === log_bytes) {
      value.cleanup_offset = read_offset
    }
  }
  if (action === 'kill' || action === 'cleanup') return structured(value, JSON.stringify(value, null, 2))
  const lines = [result.output ?? '']
  lines.push(`[job_id: ${job_id}; target: ${target.name}; principal: ${principal}]`)
  lines.push(`[status: ${status}; exit_code: ${result.exit_code ?? 'unknown'}; next_offset: ${next_offset}; read_offset: ${read_offset}; has_more: ${has_more === true}]`)
  if (result.stop_reason) lines.push(`[stop_reason: ${result.stop_reason}]`)
  if (result.warning) lines.push(`[warning: ${result.warning}]`)
  if (value.next_call) lines.push(`[ssh_job ${JSON.stringify(value.next_call.arguments)}]`)
  if (value.cleanup_offset !== undefined) lines.push(`[optional cleanup: offset=${value.cleanup_offset}]`)
  return structured(value, lines.join('\n'))
}

/**
 * Validate a password once, before it is cached or shared with concurrent
 * callers: -k discards any existing ticket so sudo actually checks the input.
 * sudo rejects -H together with -v, so HOME is preserved only for the helper.
 * A rejected password costs one failed authentication instead of one per
 * concurrent caller (which can trip pam_faillock).
 */
async function verifySudoPassword(target, password, signal) {
  const stdin = Buffer.concat([password, Buffer.from('\n')])
  try {
    await sshExec({
      target: target.ssh, hostName: target.hostName, port: target.port, backend: target.backend, controlPersist: target.controlPersist,
      command: `sudo -k -S -p '' -v`,
      stdin, wipeStdin: true, signal, timeoutMs: 30_000,
    })
    return { ok: true }
  } catch (error) {
    const message = error?.message ?? String(error)
    if (error?.code === 'HOST_KEY_VERIFICATION_FAILED') {
      return { ok: false, error: 'the remote host key changed; review known_hosts first' }
    }
    if (/sorry, try again|incorrect password|no password was provided|a terminal is required|authentication failure/i.test(message)) {
      return { ok: false, error: 'sudo rejected the password' }
    }
    return { ok: false, error: message.split('\n').slice(-1)[0] }
  } finally {
    stdin.fill(0)
  }
}

/**
 * Classify a sudo-stage failure for an OpenSSH root target. Only the remote
 * wrapper's exit codes and sudo's own "sudo:" lines count: a helper message
 * or a path that merely contains "password" must not look like an auth
 * request.
 */
function sudoFailure(error, target) {
  if (target.principal !== 'root' || target.backend !== 'openssh' || target.root_mode !== 'sudo') return undefined
  if (helperFailure(error) !== undefined) return undefined
  const code = error?.transportCode
  if (code === SUDO_TICKET_EXIT) {
    return new ToolError('SUDO_TICKET_UNAVAILABLE', `The sudo password for "${target.name}" was accepted, but sudo does not keep a reusable credential on this host (for example timestamp_timeout=0) and ${target.remote_user ?? target.ssh} may not run python3 without a password. Configure a NOPASSWD rule for the job helper. No job was started.`, { retrySafe: true, cause: error })
  }
  if (code === SUDO_AUTH_EXIT) {
    return new ToolError('SUDO_AUTH_REQUIRED', `sudo on "${target.name}" requires authentication. Complete the local terminal password prompt or configure an appropriate NOPASSWD rule. No job was started.`, { retrySafe: true, cause: error })
  }
  // sshExec prefixes remote stderr with its own diagnosis, so a sudo line can
  // follow other text on the same line. Take the last `sudo:` fragment.
  const details = []
  for (const line of String(error?.message ?? '').split('\n')) {
    const at = line.lastIndexOf('sudo: ')
    if (at !== -1) details.push(line.slice(at + 6))
  }
  if (!details.length) return undefined
  const detail = details.at(-1)
  // The wrapper checked the ticket first, so this means it vanished between
  // that check and the command (a concurrent sudo -k, or timestamp_timeout=0).
  // Nothing ran yet: this is the same auth request, and it is safe to retry.
  if (/a password is required|no tty present|a terminal is required/i.test(detail)) {
    return new ToolError('SUDO_AUTH_REQUIRED', `sudo on "${target.name}" no longer holds a credential: ${detail}. Complete the local terminal password prompt or configure an appropriate NOPASSWD rule. No job was started.`, { retrySafe: true, cause: error })
  }
  if (/may not run sudo|not in the sudoers file|is not in sudoers|not allowed to execute/i.test(detail)) {
    return new ToolError('SUDO_DENIED', `sudo on "${target.name}" rejected the remote account: ${detail}`, { retrySafe: true, cause: error })
  }
  return undefined
}

function sudoIdentity(target) {
  return `${target.resolved_host ?? target.ssh}\0${target.remote_user ?? ''}\0${target.resolved_port ?? target.port ?? 22}`
}

async function remoteJobWithSudo(target, request, signal, deadline) {
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now())
    if (ms < 5000) throw new ToolError('REQUEST_DEADLINE', 'Insufficient request time left to launch the helper. No new job was started.', { retrySafe: true })
    return ms - 250
  }
  try {
    return await remoteJob(target, request, signal, remaining())
  } catch (error) {
    const failure = sudoFailure(error, target)
    if (failure?.code !== 'SUDO_AUTH_REQUIRED' || !failure.retrySafe) throw error
    const identity = sudoIdentity(target)
    const prompt = () => obtainPassword(target, {
      ttlMs: sudoCacheTtlMs(),
      promptTimeoutMs: remaining() - 4000,
      identity,
      signal,
      validate: (password, validationSignal) => verifySudoPassword(target, password, validationSignal),
    })
    let acquired = await prompt()
    for (let attempt = 0; ; attempt += 1) {
      if (!acquired.ok) {
        throw new ToolError('SUDO_AUTH_REQUIRED', `sudo authentication for "${target.name}" failed: ${acquired.error}. No job was started.`, { retrySafe: true })
      }
      const credential = acquired
      try {
        // remoteJob wipes the buffer it receives, so hand it a copy: the
        // credential must survive one retry within this call.
        const result = await remoteJob(target, request, signal, remaining(), Buffer.from(credential.password))
        credential.password.fill(0)
        return result
      } catch (error) {
        const failure = sudoFailure(error, target)
        const authAgain = failure?.code === 'SUDO_AUTH_REQUIRED' && failure.retrySafe
        if (authAgain && error?.transportCode === SUDO_AUTH_EXIT) {
          // A rejected password must not keep satisfying later calls.
          dropCachedSudoPassword(sudoCacheKey(target), credential.token)
        }
        // One retry recovers a credential that vanished between the ticket
        // check and the command. A cached password must be replaced (it may
        // have been rotated); a password entered in this call is reused.
        if (authAgain && attempt === 0) {
          if (credential.source === 'cache') {
            credential.password.fill(0)
            acquired = await prompt()
          }
          continue
        }
        credential.password.fill(0)
        throw error
      }
    }
  }
}

/** The client round trip must finish inside common 60 s MCP request limits. */
const DEFAULT_WAIT_MS = 50_000
export const JOB_RPC_MS = 55_000

function validateCommand(args, name) {
  const a = checkArgs(name, args, {
    action: '?string', command: 'string', workdir: '?string', timeout_ms: '?integer',
    stdin: '?string', limit: '?integer', job_id: '?string', tail: '?boolean',
  })
  const action = a.action ?? 'run'
  if (!['run', 'start'].includes(action)) throw new Error(`${name}: action must be run or start`)
  cleanText(a.command, 'command', false)
  if (a.workdir !== undefined) cleanText(a.workdir, 'workdir', false)
  if (a.stdin !== undefined) {
    cleanText(a.stdin, 'stdin')
    if (Buffer.byteLength(a.stdin, 'utf8') > 4 * 1024 * 1024) throw new Error('stdin exceeds 4 MiB; write it to a remote file instead')
  }
  if (a.job_id !== undefined && !UUID_RE.test(a.job_id)) throw new Error('job_id must be a UUID')
  if (a.limit !== undefined && (!Number.isSafeInteger(a.limit) || a.limit < 4 || a.limit > 65536)) throw new Error('limit must be between 4 and 65536 bytes')
  if (action === 'start' && (a.timeout_ms !== undefined || a.tail === true)) throw new Error('timeout_ms and tail apply only to action run')
  if (a.timeout_ms !== undefined && (!Number.isSafeInteger(a.timeout_ms) || a.timeout_ms < 1 || a.timeout_ms > 600000)) throw new Error('timeout_ms must be between 1 and 600000')
  return { ...a, action, job_id: a.job_id?.toLowerCase() }
}

export function makeSshCommandTool(target, principal = 'user') {
  const name = principal === 'root' ? 'ssh_root' : 'ssh_bash'
  const validate = args => validateCommand(args, name)
  return defTextTool({
    name,
    description: principal === 'root'
      ? 'Use only when root privileges are required. Tailscale targets use the root Tailscale SSH identity; OpenSSH targets use a direct root account, an existing sudo -n ticket, or a password entered once in a local terminal and cached in memory for 2 hours by default after each successful sudo authentication. Every invocation returns a persistent job; use ssh_job with principal="root".'
      : 'Use for shell commands, builds, tests, and programs on a remote SSH target. Use ssh_glob/ssh_grep for file discovery. action run waits for completion or timeout; start detaches. Every invocation returns a persistent job for ssh_job.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { enum: ['run', 'start'], description: 'run (default) waits for completion up to timeout_ms; start returns immediately.' },
        command: { type: 'string', minLength: 1, description: 'Non-interactive bash command executed on the remote target.' },
        workdir: { type: 'string', description: 'Remote working directory; defaults to the configured target workdir.' },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000, description: 'For run, how long to wait for completion; default 50000. May return running sooner to fit the 55 s total request budget; resume with ssh_job wait.' },
        stdin: { type: 'string', description: 'Optional UTF-8 input, sent then closed; maximum 4 MiB.' },
        limit: { type: 'integer', minimum: 4, maximum: 65536, description: 'Output page bytes in the first response; default 16384. A finished run then returns the last limit bytes, or a page from read_offset when the remaining log fits, so cleanup stays reachable.' },
        tail: { type: 'boolean', description: 'For run, return the last limit bytes instead of the first page once the job has finished; default true.' },
        job_id: { type: 'string', description: 'Optional fresh UUID generated before the call for recovery after a lost response.' },
      },
      required: ['command'],
    },
    output: jobOutput,
    annotations: { readOnlyHint: false, destructiveHint: true },
    validate,
    async execute(args, { signal, deadline = performance.now() + JOB_RPC_MS }) {
      const a = validate(args)
      const jobId = a.job_id ?? randomUUID()
      const waitMs = a.action === 'start' ? 0 : a.timeout_ms ?? DEFAULT_WAIT_MS
      const limit = a.limit ?? 16384
      let result
      try {
        result = await remoteJobWithSudo(target, {
          action: 'start', job_id: jobId, workdir: resolveRemote(a.workdir ?? '.', target.workdir),
          command: a.command, stdin: a.stdin, wait_ms: waitMs,
          tail: a.action === 'run' && a.tail !== false,
          result_limit: a.action === 'start' ? 4 : limit,
        }, signal, deadline)
      } catch (error) {
        const privilegedError = sudoFailure(error, target)
        if (privilegedError) throw privilegedError
        const helper = helperFailure(error)
        if (helper !== undefined) {
          const maybeStarted = jobRecordMayExist(helper)
          throw helperFailureError(helper, {
            codes: JOB_CODES,
            ...(maybeStarted
              ? { recovery: { tool: 'ssh_job', arguments: { action: 'output', target: target.name, principal, job_id: jobId } } }
              : {}),
            context: helper.code === 'JOB_EXISTS'
              ? ` Job ${jobId} already exists for ${target.name} (${principal}); no new command was started.`
              : helper.committed
                ? ` Job ${jobId} may have executed; inspect it before retrying.`
                : ' The command was not started.',
          })
        }
        const classified = error instanceof ToolError ? error : await remoteFailure(error, target, signal, false)
        if (!classified.retrySafe) {
          classified.message += ` Command may have started job ${jobId}; query it with ssh_job before retrying.`
          classified.recovery = { tool: 'ssh_job', arguments: { action: 'output', target: target.name, principal, job_id: jobId } }
        }
        throw classified
      }
      return jobResult(target, principal, result, a.action)
    },
  })
}

export function makeSshJobTool(target) {
  const principal = target.principal ?? 'user'
  const validate = args => {
    const a = checkArgs('ssh_job', args, {
      action: 'string', job_id: 'string', offset: '?integer', limit: '?integer', timeout_ms: '?integer', until: '?string',
    })
    if (!['output', 'wait', 'kill', 'cleanup'].includes(a.action)) throw new Error('ssh_job: action must be output, wait, kill, or cleanup')
    if (!UUID_RE.test(a.job_id)) throw new Error('ssh_job: job_id must be a UUID')
    if (a.offset !== undefined && (!Number.isSafeInteger(a.offset) || a.offset < 0)) throw new Error('offset must be a non-negative integer')
    if (a.limit !== undefined && (!Number.isSafeInteger(a.limit) || a.limit < 4 || a.limit > 65536)) throw new Error('limit must be between 4 and 65536 bytes')
    if (a.timeout_ms !== undefined && (!Number.isSafeInteger(a.timeout_ms) || a.timeout_ms < 1 || a.timeout_ms > 600000)) throw new Error('timeout_ms must be between 1 and 600000')
    const paging = ['offset', 'limit'].filter(key => a[key] !== undefined)
    if (a.action === 'kill' && paging.length) throw new Error('kill accepts only target, principal, action, and job_id')
    if (a.action !== 'wait' && a.timeout_ms !== undefined) throw new Error('timeout_ms applies only to action wait')
    if (a.action === 'cleanup' && a.offset === undefined) throw new Error('cleanup requires the final offset returned by a completed output read (read_offset when a run tail skipped bytes)')
    if (a.action !== 'wait' && a.until !== undefined) throw new Error('until applies only to action wait')
    return { ...a, job_id: a.job_id.toLowerCase() }
  }
  return defTextTool({
    name: 'ssh_job',
    description: 'Use to manage a job returned by ssh_bash or ssh_root. output reads a page; wait blocks until completion, or until new output with until="output"; kill terminates the job process group and anything still holding its output; cleanup deletes a fully read finished job. Follow next_call for paging or waiting. Use cleanup_offset for optional cleanup after reading all output. Pass the same target and principal as the command. has_more=false does not prove completion.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { enum: ['output', 'wait', 'kill', 'cleanup'], description: 'Read, wait, terminate, or delete a fully read finished job.' },
        job_id: { type: 'string', description: 'UUID returned by ssh_bash or ssh_root.' },
        offset: { type: 'integer', minimum: 0, description: 'Output byte offset; pass next_offset for output pages and read_offset for cleanup when a run tail skipped bytes.' },
        limit: { type: 'integer', minimum: 4, maximum: 65536, description: 'Output page bytes; default 16384.' },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 600000, description: 'For wait, maximum wait for the requested condition; default 50000. May return earlier to fit the 55 s total request budget.' },
        until: { enum: ['exit', 'output'], description: 'For wait: exit (default) waits for completion; output returns on new output.' },
      },
      required: ['action', 'job_id'],
    },
    output: jobOutput,
    annotations: { readOnlyHint: false, destructiveHint: true },
    validate,
    async execute(args, { signal, deadline = performance.now() + JOB_RPC_MS }) {
      const a = validate(args)
      const waitMs = a.action === 'wait' ? a.timeout_ms ?? DEFAULT_WAIT_MS : 0
      const request = a.action === 'kill'
        ? { action: 'kill', job_id: a.job_id }
        : {
            action: a.action === 'wait' ? 'wait' : 'output', job_id: a.job_id,
            offset: a.offset ?? 0, limit: a.limit ?? 16384,
            ...(a.action === 'wait' ? { wait_ms: waitMs, until: a.until ?? 'exit' } : {}),
            ...(a.action === 'cleanup' ? { cleanup: true } : {}),
          }
      let result
      try {
        result = await remoteJobWithSudo(target, request, signal, deadline)
      } catch (error) {
        if (error instanceof ToolError) throw error
        const privilegedError = sudoFailure(error, target)
        if (privilegedError) throw privilegedError
        const helper = helperFailure(error)
        if (helper !== undefined) {
          throw helperFailureError(helper, {
            codes: JOB_CODES,
            context: helper.code === 'JOB_NOT_FOUND' ? ` Check target, principal, and job_id for ${target.name} (${principal}).` : '',
          })
        }
        throw await remoteFailure(error, target, signal)
      }
      return jobResult(target, principal, result, a.action)
    },
  })
}
