// Shared test fixtures for low-level regression cases.
import { unwrapStructured } from '../src/toolkit.js'
import { makeSshReadTool, makeSshWriteTool, makeSshEditTool } from '../src/tools/workspace.js'
import { makeSshCommandTool, makeSshJobTool, remoteJob as executeRemoteJob } from '../src/tools/commands.js'

const targetFor = (target, cwd) => ({
  ...target,
  name: target.name ?? 'fixture',
  workdir: cwd ?? target.workdir ?? target.root,
  principal: 'user',
})

function textTool(make, target, cwd) {
  const tool = make(targetFor(target, cwd))
  return {
    ...tool,
    async execute(args, exec) {
      return unwrapStructured(await tool.execute(args, exec)).text
    },
  }
}

function renderReadFixture(result, offset) {
  const { path, content: text, total_lines: total, byte_limited: capped, next_offset: next } = result
  const lines = text.length === 0 ? [] : text.replace(/\n$/, '').split('\n')
  const count = lines.length
  const numbered = lines.map((line, index) => `${offset + index}\t${line}`).join('\n')
  const end = offset + count - 1
  const footer = count === 0
    ? (total === null ? `(No lines at offset ${offset})` : total > 0 ? `(Offset ${offset} is past end of file - total ${total} lines)` : '(File is empty)')
    : total !== null && end >= total
      ? `(End of file - total ${total} lines)`
      : total === null
        ? `(Showing lines ${offset}-${end}. Use offset=${next} to continue.)`
        : `(Showing lines ${offset}-${end} of ${total}. Use offset=${next} to continue.)`
  const note = capped ? '\n[byte limit reached; only complete lines are shown]'
    : count > 0 && !text.endsWith('\n') ? '\n[No newline at end of file]' : ''
  return `<path>${path}</path>\n<content>\n${numbered}\n</content>\n${footer}${note}`
}

export function makeReadTool(target, cwd) {
  const tool = makeSshReadTool(targetFor(target, cwd))
  return {
    ...tool,
    async execute(args, exec) {
      const result = unwrapStructured(await tool.execute(args, exec)).value
      return renderReadFixture(result, args.offset ?? 1)
    },
  }
}
export const makeWriteTool = (target, cwd) => textTool(makeSshWriteTool, target, cwd)
export const makeEditTool = (target, cwd) => textTool(makeSshEditTool, target, cwd)

export function hasBinaryContent(value) {
  return value.includes('\0') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
}

const publicJob = value => {
  const { target, principal, ok, ...job } = value
  return job
}

export function makeCommandFixture(target, cwd) {
  const adapted = targetFor(target, cwd)
  const command = makeSshCommandTool(adapted, 'user')
  const job = makeSshJobTool(adapted)
  return {
    async execute(input, exec) {
      const args = { ...input }
      delete args.description
      if (args.action === 'output' || args.action === 'kill') {
        if (args.cleanup) args.action = 'cleanup'
        const result = unwrapStructured(await job.execute(args, exec)).value
        return JSON.stringify(publicJob(result))
      }
      const result = unwrapStructured(await command.execute(args, exec)).value
      if (args.action === 'start') return JSON.stringify(publicJob(result))
      let output = result.output
      if (result.reclaimed_jobs) output += `\n[reclaimed ${result.reclaimed_jobs} expired job logs (${result.reclaimed_bytes} bytes)]`
      if (result.has_more || result.status === 'running') output += `\n[${result.has_more ? 'output continues' : 'poll for output'}; bash action="output", job_id="${result.job_id}", offset=${result.next_offset}]`
      if (result.status === 'running') output += '\n[job is still running]'
      if (result.stop_reason) output += `\n[job stopped: ${result.stop_reason}]`
      return `${output}\n[job_id: ${result.job_id}]\n[status: ${result.status}; exit code: ${result.exit_code ?? 'unknown'}]`
    },
  }
}

export async function remoteJob(target, request, signal) {
  return executeRemoteJob(targetFor(target), request, signal)
}
