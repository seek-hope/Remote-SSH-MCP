/** One-shot remote file operations; all paths are resolved on the remote host. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sshExec, shq } from '../ssh.js'
import { resolveRemote, hasUnpairedSurrogate } from '../target.js'
import { checkArgs, defTextTool } from '../toolkit.js'

const FILE_SCRIPT = readFileSync(new URL('../files.py', import.meta.url), 'utf8')
const MAX_READ_LINES = 2000
const DEFAULT_READ_LINES = 500
const DEFAULT_READ_BYTES = 128 * 1024
const MAX_READ_BYTES = 1024 * 1024
// The MCP stdio transport caps one message at 10 MiB; leave room for the
// JSON-RPC envelope and escape expansion.
const MAX_REQUEST_BYTES = 8 * 1024 * 1024

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value))

async function remoteFile(target, action, path, args, stdin, signal) {
  const output = await sshExec({
    target: target.ssh, port: target.port, controlPersist: target.controlPersist,
    command: `python3 -I -X utf8 -c ${shq(FILE_SCRIPT)} ${[action, path, ...args].map(shq).join(' ')}`,
    stdin, signal,
  }).catch(error => {
    const uncertain = action === 'write' || action === 'edit'
      ? ' The remote commit outcome may be unknown; re-read the file before retrying.'
      : ''
    throw new Error(`${action}: ${path}:${uncertain} ${error.message}`)
  })
  try {
    return JSON.parse(output.toString('utf8'))
  } catch {
    throw new Error(`${action}: unexpected remote output for ${path}`)
  }
}

/** Reject NUL bytes and unpaired UTF-16 surrogates before encoding UTF-8. */
export function hasBinaryContent(s) {
  return s.includes('\0') || hasUnpairedSurrogate(s)
}

function validateReadArgs(args) {
  const a = checkArgs('read', args, { file_path: 'string', offset: '?integer', limit: '?integer', max_bytes: '?integer' })
  if (a.file_path.length === 0 || hasBinaryContent(a.file_path)) {
    throw new Error('read: file_path must be a non-empty UTF-8 string without NUL bytes or unpaired surrogates')
  }
  const offset = a.offset ?? 1
  const limit = a.limit ?? DEFAULT_READ_LINES
  const maxBytes = a.max_bytes ?? DEFAULT_READ_BYTES
  if (!Number.isSafeInteger(offset) || offset < 1) throw new Error('read: offset must be a positive safe integer')
  if (limit < 1 || limit > MAX_READ_LINES) throw new Error(`read: limit must be between 1 and ${MAX_READ_LINES}`)
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_READ_BYTES) throw new Error(`read: max_bytes must be between 1 and ${MAX_READ_BYTES}`)
  return { file_path: a.file_path, offset, limit, maxBytes }
}

function validateWriteArgs(args) {
  const a = checkArgs('write', args, { file_path: 'string', content: 'string' })
  if (a.file_path.length === 0 || hasBinaryContent(a.file_path)) {
    throw new Error('write: file_path must be a non-empty UTF-8 string without NUL bytes or unpaired surrogates')
  }
  if (hasBinaryContent(a.content)) throw new Error('write: content must be UTF-8 text (NUL bytes or truncated characters are not allowed)')
  const wire = jsonBytes(a.content)
  if (wire > MAX_REQUEST_BYTES) {
    throw new Error(`write: content is too large for one MCP request (${wire} bytes JSON-encoded, limit ${MAX_REQUEST_BYTES}); split the file or write it with bash`)
  }
  return a
}

function validateEditArgs(args) {
  const a = checkArgs('edit', args, { file_path: 'string', old_string: 'string', new_string: 'string', replace_all: '?boolean' })
  if (a.file_path.length === 0 || hasBinaryContent(a.file_path)) {
    throw new Error('edit: file_path must be a non-empty UTF-8 string without NUL bytes or unpaired surrogates')
  }
  if (a.old_string.length === 0) throw new Error('edit: old_string must be a non-empty string')
  if (hasBinaryContent(a.old_string)) throw new Error('edit: old_string must be UTF-8 text (NUL bytes or truncated characters are not allowed)')
  if (hasBinaryContent(a.new_string)) throw new Error('edit: new_string must be UTF-8 text (NUL bytes or truncated characters are not allowed)')
  const wire = jsonBytes(a.old_string) + jsonBytes(a.new_string)
  if (wire > MAX_REQUEST_BYTES) {
    throw new Error(`edit: old_string plus new_string exceed the 8 MiB MCP request budget (${wire} bytes JSON-encoded)`)
  }
  return a
}

function renderNumbered(path, result, offset) {
  const { text, total_lines: total, returned_lines: count, byte_limited: capped, next_offset: next } = result
  const lines = text.length === 0 ? [] : text.replace(/\n$/, '').split('\n')
  const numbered = lines.map((line, i) => `${offset + i}\t${line}`).join('\n')
  const end = offset + count - 1
  const footer = count === 0
    ? (total === null ? `(No lines at offset ${offset})` : total > 0 ? `(Offset ${offset} is past end of file - total ${total} lines)` : '(File is empty)')
    : total !== null && end >= total
      ? `(End of file - total ${total} lines)`
      : total === null
        ? `(Showing lines ${offset}-${end}. Use offset=${next} to continue.)`
        : `(Showing lines ${offset}-${end} of ${total}. Use offset=${next} to continue.)`
  const note = capped ? '\n[byte limit reached; only complete lines are shown]' : ''
  return `<path>${path}</path>\n<content>\n${numbered}\n</content>\n${footer}${note}`
}

export function makeReadTool(target, cwd = target.root) {
  return defTextTool({
    name: 'read',
    description: 'Read a UTF-8 text file with accurate line numbers. Default 500 lines/128 KiB; up to 2000 lines/1 MiB. Follow next_offset for continuation. Relative paths use the target root; binary files are rejected.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', minLength: 1, description: 'Path to read on the selected remote host. A relative path resolves against the target root.' },
        offset: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: '1-based first line to return. Defaults to 1.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES, description: 'Maximum lines to return; default 500.' },
        max_bytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES, description: 'Maximum UTF-8 bytes; default 131072, maximum 1048576.' },
      },
      required: ['file_path'],
    },
    validate: validateReadArgs,
    async execute(args, exec) {
      const { file_path, offset, limit, maxBytes } = validateReadArgs(args)
      const path = resolveRemote(file_path, cwd)
      return renderNumbered(path, await remoteFile(target, 'read', path, [offset, limit, maxBytes], undefined, exec.signal), offset)
    },
  })
}

export function makeWriteTool(target, cwd = target.root) {
  return defTextTool({
    name: 'write',
    description: 'Create or fully replace a UTF-8 text file on the selected remote host. Parent directories are created; the upload is verified by size and SHA-256 and replaced atomically. New files use mode 0600; existing permission bits are preserved except setuid/setgid, which are cleared. Content is capped at 8 MiB of JSON-encoded request; use bash for larger files. Symlinks are written through.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', minLength: 1, description: 'Path to write on the selected remote host. A relative path resolves against the target root.' },
        content: { type: 'string', description: 'Full UTF-8 text content to write.' },
      },
      required: ['file_path', 'content'],
    },
    validate: validateWriteArgs,
    async execute(args, exec) {
      const a = validateWriteArgs(args)
      const path = resolveRemote(a.file_path, cwd)
      const buf = Buffer.from(a.content, 'utf8')
      const digest = createHash('sha256').update(buf).digest('hex')
      // Raw stdin avoids Base64's bandwidth/copy overhead. The remote helper
      // verifies both size and digest, including on early EOF, before commit.
      await remoteFile(target, 'write', path, [buf.length, digest], buf, exec.signal)
      return `File written to remote host ${target.name}: ${path} (${buf.length} bytes)`
    },
  })
}

export function makeEditTool(target, cwd = target.root) {
  return defTextTool({
    name: 'edit',
    description: 'Replace literal text in an existing remote UTF-8 file. Read the file first. old_string must match exactly; unless replace_all is true it must appear once. Matching, replacement, and atomic write run in one remote call; files are capped at 4 MiB. A concurrent-change check rejects stale edits—on conflict, re-read and retry.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string', minLength: 1, description: 'Path to edit on the selected remote host. A relative path resolves against the target root.' },
        old_string: { type: 'string', minLength: 1, description: 'Literal text to replace. Must match exactly; do not include the line-number prefix from read output.' },
        new_string: { type: 'string', description: 'Literal replacement text. Use an empty string to delete the match.' },
        replace_all: { type: 'boolean', description: 'Replace all matches. Defaults to false; when false, old_string must appear exactly once.' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    validate: validateEditArgs,
    async execute(args, exec) {
      const a = validateEditArgs(args)
      const path = resolveRemote(a.file_path, cwd)
      const { replaced } = await remoteFile(target, 'edit', path, [], JSON.stringify({
        old_string: a.old_string, new_string: a.new_string, replace_all: a.replace_all === true,
      }), exec.signal)
      return `Edited remote host ${target.name}: ${path} (replaced ${replaced} occurrence${replaced === 1 ? '' : 's'})`
    },
  })
}
