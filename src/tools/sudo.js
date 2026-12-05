/**
 * sudo.js — the `sudo` tool: run one command as root on a remote target.
 *
 * Each call first tries a non-interactive sudo; only a real authentication
 * challenge opens a terminal. The password is then cached in memory for a
 * short window so later calls do not ask again. See src/sudo.js and
 * src/sudocache.js.
 */

import { runSudoCommand } from '../sudo.js'
import { resolveRemote } from '../target.js'
import { checkArgs, defTextTool } from '../toolkit.js'
import { hasBinaryContent } from './files.js'

function validateSudoArgs(args) {
  const a = checkArgs('sudo', args, { command: 'string', workdir: '?string', timeoutMs: '?integer', max_stdout: '?integer', max_stderr: '?integer' })
  if (a.command.length === 0) throw new Error('sudo: command must be a non-empty string')
  if (hasBinaryContent(a.command)) throw new Error('sudo: command must be UTF-8 text without NUL bytes or unpaired surrogates')
  if (hasBinaryContent(a.workdir ?? '')) throw new Error('sudo: workdir must be UTF-8 text without NUL bytes or unpaired surrogates')
  const bounded = (value, fallback, maximum, name) => {
    const result = value ?? fallback
    if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw new Error(`sudo: ${name} must be an integer between 1 and ${maximum}`)
    return result
  }
  return {
    command: a.command,
    workdir: a.workdir,
    timeoutMs: bounded(a.timeoutMs, 300_000, 600_000, 'timeoutMs'),
    maxStdout: bounded(a.max_stdout, 32 * 1024, 512 * 1024, 'max_stdout'),
    maxStderr: bounded(a.max_stderr, 8 * 1024, 64 * 1024, 'max_stderr'),
  }
}

export function makeSudoTool(target, cwd = target.root) {
  return defTextTool({
    name: 'sudo',
    description: 'Run one command as root on the selected remote host. It first checks passwordless sudo (`sudo -n -v`) without running the command; otherwise a terminal on this machine asks for the sudo password, cached in memory for at most 20 minutes per SSH destination. The password never appears in tool arguments, results, logs, or argv—never request it in chat. Remote sudo needs NOPASSWD for `sudo -n -v` and the wrapping `bash`, or a nonzero timestamp_timeout. Foreground only; on timeout or cancellation the remote command may continue, so check state before retrying.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1, description: 'Command to run as root on the remote host.' },
        workdir: { type: 'string', description: 'Remote working directory; defaults to the target root. A relative path resolves against the root.' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 600000, description: 'Total wait including authentication; default 300000, excluding connection preparation. Timeout/cancel may leave the remote command running.' },
        max_stdout: { type: 'integer', minimum: 1, maximum: 512 * 1024, description: 'Returned stdout bytes, tail kept; default 32768, maximum 524288.' },
        max_stderr: { type: 'integer', minimum: 1, maximum: 64 * 1024, description: 'Returned stderr bytes, tail kept; default 8192, maximum 65536.' },
      },
      required: ['command'],
    },
    validate: validateSudoArgs,
    async execute(args, exec, resultOf) {
      const { command, workdir, timeoutMs, maxStdout, maxStderr } = validateSudoArgs(args)
      const dir = resolveRemote(workdir ?? '.', cwd)
      const result = await runSudoCommand(target, {
        command,
        workdir: dir,
        timeoutMs,
        maxStdout,
        maxStderr,
        signal: exec.signal,
      })
      if (!result.ok && !result.timedOut) {
        throw new Error(/^sudo\b/.test(result.error) ? result.error : `sudo: ${result.error}`)
      }
      let output = result.stdout ?? ''
      if (result.stdoutTruncated) output = '[stdout truncated; showing the tail]\n' + output
      if (result.stderr) output += `\n[stderr${result.stderrTruncated ? ' truncated; showing the tail' : ''}]\n${result.stderr}`
      if (result.timedOut) output += '\n[command timed out; the remote command may still be running]'
      const text = `${output}\n[exit code: ${result.code ?? 'unknown'}]`
      if ((result.code !== 0 || result.timedOut) && resultOf) return resultOf(text, { isError: true })
      return text
    },
  })
}
