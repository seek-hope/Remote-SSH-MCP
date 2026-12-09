import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sshExec, shq } from '../ssh.js'
import { hasUnpairedSurrogate, resolveRemote } from '../targets.js'
import { checkArgs, defTextTool, helperFailure, helperStderr, parseRemoteJson, rememberHelperFailure, structured } from '../toolkit.js'
import { remoteFailure } from '../registry.js'
import { ToolError, helperFailureError } from '../errors.js'

const FILE_SCRIPT = readFileSync(new URL('../files.py', import.meta.url), 'utf8')
const MAX_REQUEST_BYTES = 8 * 1024 * 1024

/** Remote codes that keep a distinct, actionable meaning for an agent. */
const FILE_CODES = {
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  NOT_A_FILE: 'NOT_A_FILE',
  FILE_NOT_UTF8: 'FILE_NOT_UTF8',
  READ_LINE_TOO_LONG: 'READ_LINE_TOO_LONG',
  EDIT_NO_MATCH: 'EDIT_NO_MATCH',
  EDIT_AMBIGUOUS: 'EDIT_AMBIGUOUS',
  EDIT_TOO_LARGE: 'EDIT_TOO_LARGE',
  STALE_EDIT: 'STALE_EDIT',
  HARD_LINKED: 'HARD_LINKED',
  UPLOAD_INTEGRITY: 'UPLOAD_INTEGRITY',
  METADATA_PRESERVATION_FAILED: 'METADATA_PRESERVATION_FAILED',
}
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))

function text(value, label) {
  if (typeof value !== 'string' || !value || value.includes('\0') || hasUnpairedSurrogate(value)) {
    throw new Error(`${label} must be non-empty UTF-8 text without NUL or unpaired surrogates`)
  }
}

function filePath(value) {
  text(value, 'file_path')
  const name = value.slice(value.lastIndexOf('/') + 1)
  if (!name || name === '.' || name === '..') throw new Error('file_path must name a file, not a directory')
}

function replaceRecovery(target, path) {
  return { tool: 'ssh_read', arguments: { target: target.name, file_path: path } }
}

async function remoteFile(target, action, path, args, stdin, signal) {
  const stderr = helperStderr()
  let output
  try {
    output = await sshExec({
      target: target.ssh, hostName: target.hostName, port: target.port, backend: target.backend, controlPersist: target.controlPersist,
      command: `python3 -I -X utf8 -c ${shq(FILE_SCRIPT)} ${[action, path, ...args].map(shq).join(' ')}`,
      stdin, signal, onStderr: stderr.collect,
    })
  } catch (error) {
    const helper = stderr.failure
    if (helper !== undefined) {
      // The helper reports whether it had already replaced the file. Before
      // that point a failure changed nothing: "old_string not found" or an
      // oversized file is a retry-safe request error, not an unknown outcome.
      if (helper.committed) {
        throw new ToolError('EDIT_OUTCOME_UNKNOWN', `${helper.message} The remote replacement was already committed but its response failed; re-read the file before retrying.`, {
          retrySafe: false,
          recovery: replaceRecovery(target, path),
          details: { remote_code: helper.code },
        })
      }
      if (helper.code === 'STALE_EDIT') {
        throw new ToolError('STALE_EDIT', `${helper.message} Re-read the file before retrying.`, {
          retrySafe: true,
          recovery: replaceRecovery(target, path),
          details: { remote_code: helper.code },
        })
      }
      throw helperFailureError(helper, { codes: FILE_CODES })
    }
    if (action === 'edit' && error?.code === 'REMOTE_HELPER_FAILED' && /file changed|concurrent/i.test(error.message)) {
      throw new ToolError('STALE_EDIT', `${error.message} Re-read the file before retrying.`, {
        retrySafe: true,
        recovery: replaceRecovery(target, path),
        cause: error,
      })
    }
    const classified = await remoteFailure(error, target, signal)
    if (action === 'read' && error?.code === 'REMOTE_HELPER_FAILED') classified.retrySafe = true
    if (action === 'edit' && error?.code === 'REMOTE_HELPER_FAILED') {
      // No structured report: the helper died after an unknown point.
      classified.code = 'EDIT_OUTCOME_UNKNOWN'
      classified.retrySafe = false
      classified.recovery = replaceRecovery(target, path)
    }
    if (action === 'write' || action === 'edit') {
      classified.retrySafe = false
      classified.message += ' The remote commit outcome may be unknown; re-read the file before retrying.'
    }
    throw classified
  }
  return parseRemoteJson(output, 'file')
}

function renderNumbered(path, result, offset) {
  const lines = result.text.split(/(?<=\n)/)
  if (lines.at(-1) === '') lines.pop()
  const numbered = lines.map((line, index) => `${String(offset + index).padStart(6, ' ')}→${line}`).join('')
  const count = result.returned_lines
  const end = offset + count - 1
  const footer = count === 0
    ? result.total_lines === null
      ? `(No lines at offset ${offset})`
      : result.total_lines > 0
        ? `(Offset ${offset} is past end of file - total ${result.total_lines} lines)`
        : '(File is empty)'
    : result.has_more
      ? `(Showing lines ${offset}-${end}${result.total_lines === null ? '' : ` of ${result.total_lines}`}. Use offset=${result.next_offset} to continue.)`
      : result.total_lines === null
        ? `(Showing lines ${offset}-${end}.)`
        : `(End of file - total ${result.total_lines} lines)`
  const note = result.byte_limited ? '\n[byte limit reached; only complete lines are shown]'
    : result.returned_lines > 0 && !result.text.endsWith('\n') ? '\n[No newline at end of file]' : ''
  return `<path>${path}</path>\n<content>\n${numbered}\n</content>\n${footer}${note}`
}

export function makeSshReadTool(target) {
  return defTextTool({
    name: 'ssh_read',
    description: 'Use to read a UTF-8 text file on a remote SSH target before editing it. Returns exact content in structuredContent and line-numbered text for review. Relative paths resolve against the target workdir.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file_path: { type: 'string', minLength: 1, description: 'Remote file path, absolute or relative to the target workdir.' },
        offset: { type: 'integer', minimum: 1, description: '1-based first line; default 1.' },
        limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Maximum complete lines; default 500.' },
        max_bytes: { type: 'integer', minimum: 1, maximum: 1048576, description: 'Maximum UTF-8 bytes; default 131072.' },
      },
      required: ['file_path'],
    },
    output: {
      path: { type: 'string' }, content: { type: 'string' }, offset: { type: 'integer' },
      next_offset: { type: 'integer' }, total_lines: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
      byte_limited: { type: 'boolean' }, has_more: { type: 'boolean' },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    validate(args) {
      const a = checkArgs('ssh_read', args, { file_path: 'string', offset: '?integer', limit: '?integer', max_bytes: '?integer' })
      filePath(a.file_path)
      return a
    },
    async execute(args, { signal }) {
      const a = this.validate(args)
      const offset = a.offset ?? 1
      const limit = a.limit ?? 500
      const maxBytes = a.max_bytes ?? 131072
      if (!Number.isSafeInteger(offset) || offset < 1) throw new Error('offset must be a positive safe integer')
      if (!Number.isInteger(limit) || limit < 1 || limit > 2000 || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 1048576) {
        throw new Error('Invalid limit or max_bytes')
      }
      const path = resolveRemote(a.file_path, target.workdir)
      const result = await remoteFile(target, 'read', path, [offset, limit, maxBytes], undefined, signal)
      const value = {
        path, content: result.text, offset, next_offset: result.next_offset,
        total_lines: result.total_lines, byte_limited: result.byte_limited, has_more: result.byte_limited || !result.eof,
      }
      return structured(value, renderNumbered(path, { ...result, has_more: value.has_more }, offset))
    },
  })
}

export function makeSshWriteTool(target) {
  return defTextTool({
    name: 'ssh_write',
    description: 'Use to create or fully replace a UTF-8 text file on a remote SSH target. Parent directories are created and the verified upload is atomically renamed. For a partial change, use ssh_read followed by ssh_edit.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file_path: { type: 'string', minLength: 1, description: 'Remote file path, absolute or relative to the target workdir.' },
        content: { type: 'string', description: 'Complete replacement UTF-8 content.' },
      },
      required: ['file_path', 'content'],
    },
    output: { path: { type: 'string' }, bytes: { type: 'integer' } },
    annotations: { readOnlyHint: false, destructiveHint: true },
    validate(args) {
      const a = checkArgs('ssh_write', args, { file_path: 'string', content: 'string' })
      filePath(a.file_path)
      if (a.content.includes('\0') || hasUnpairedSurrogate(a.content)) throw new Error('content must be UTF-8 text without NUL or unpaired surrogates')
      if (jsonBytes(a.content) > MAX_REQUEST_BYTES) throw new Error('content is too large for the 8 MiB MCP request budget')
      return a
    },
    async execute(args, { signal }) {
      const a = this.validate(args)
      const path = resolveRemote(a.file_path, target.workdir)
      const content = Buffer.from(a.content, 'utf8')
      const digest = createHash('sha256').update(content).digest('hex')
      await remoteFile(target, 'write', path, [content.length, digest], content, signal)
      return structured({ path, bytes: content.length }, `Wrote ${content.length} bytes to ${target.name}:${path}`)
    },
  })
}

export function makeSshEditTool(target) {
  return defTextTool({
    name: 'ssh_edit',
    description: 'Use after ssh_read to replace literal text in a remote UTF-8 file. old_string must match exactly once unless replace_all is true. A concurrent-change check prevents stale edits; re-read after a conflict.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        file_path: { type: 'string', minLength: 1, description: 'Remote file path, absolute or relative to the target workdir.' },
        old_string: { type: 'string', minLength: 1, description: 'Exact text to replace, without read-tool line prefixes.' },
        new_string: { type: 'string', description: 'Replacement text; empty deletes the match.' },
        replace_all: { type: 'boolean', description: 'Replace every non-overlapping match; default false.' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    output: { path: { type: 'string' }, replaced: { type: 'integer' }, unchanged: { type: 'boolean' } },
    annotations: { readOnlyHint: false, destructiveHint: true },
    validate(args) {
      const a = checkArgs('ssh_edit', args, { file_path: 'string', old_string: 'string', new_string: 'string', replace_all: '?boolean' })
      filePath(a.file_path)
      if (typeof a.old_string !== 'string' || !a.old_string) throw new Error('old_string must be a non-empty string')
      text(a.old_string, 'old_string')
      if (a.new_string.includes('\0') || hasUnpairedSurrogate(a.new_string)) throw new Error('new_string must be UTF-8 text without NUL or unpaired surrogates')
      if (jsonBytes({ old_string: a.old_string, new_string: a.new_string }) > MAX_REQUEST_BYTES) throw new Error('old_string and new_string are too large for the 8 MiB MCP request budget')
      return a
    },
    async execute(args, { signal }) {
      const a = this.validate(args)
      const path = resolveRemote(a.file_path, target.workdir)
      const { replaced } = await remoteFile(target, 'edit', path, [], JSON.stringify({
        old_string: a.old_string, new_string: a.new_string, replace_all: a.replace_all === true,
      }), signal)
      return structured({ path, replaced, unchanged: replaced === 0 }, replaced === 0
        ? `Unchanged ${target.name}:${path}; replacement is identical`
        : `Edited ${target.name}:${path}; replaced ${replaced} occurrence${replaced === 1 ? '' : 's'}`)
    },
  })
}
