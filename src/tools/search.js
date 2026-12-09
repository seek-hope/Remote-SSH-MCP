import { readFileSync } from 'node:fs'
import { sshExec, shq } from '../ssh.js'
import { hasUnpairedSurrogate, resolveRemote } from '../targets.js'
import { checkArgs, defTextTool, helperStderr, parseRemoteJson, rememberHelperFailure, structured } from '../toolkit.js'
import { remoteFailure } from '../registry.js'
import { helperFailureError } from '../errors.js'

const SEARCH_CODES = {
  PATH_NOT_FOUND: 'PATH_NOT_FOUND',
  NOT_A_DIRECTORY: 'NOT_A_DIRECTORY',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  REGEX_INVALID: 'REGEX_INVALID',
  SEARCH_FAILED: 'SEARCH_FAILED',
  SEARCH_RESULT_TOO_LARGE: 'SEARCH_RESULT_TOO_LARGE',
}

const SEARCH_SCRIPT = readFileSync(new URL('../search.py', import.meta.url), 'utf8')

function validateText(value, name, maxBytes = 65536) {
  if (typeof value !== 'string' || !value || value.includes('\0') || hasUnpairedSurrogate(value)) {
    throw new Error(`${name} must be non-empty UTF-8 text without NUL or unpaired surrogates`)
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new Error(`${name} exceeds the ${maxBytes}-byte request limit`)
}

function bounded(value, fallback, maximum, name) {
  const result = value ?? fallback
  if (!Number.isSafeInteger(result) || result < 1 || result > maximum) throw new Error(`${name} must be an integer between 1 and ${maximum}`)
  return result
}

async function remoteSearch(target, action, path, request, signal) {
  const stderr = helperStderr()
  let output
  try {
    output = await sshExec({
      target: target.ssh, hostName: target.hostName, port: target.port, backend: target.backend, controlPersist: target.controlPersist,
      command: `python3 -I -X utf8 -c ${shq(SEARCH_SCRIPT)} ${shq(action)} ${shq(path)}${request.include_ignored ? ' --include-ignored' : ''}`,
      stdin: JSON.stringify(request), signal, timeoutMs: request.timeout_ms + 5000,
      onStderr: stderr.collect,
    })
  } catch (error) {
    if (stderr.failure !== undefined) throw helperFailureError(stderr.failure, { codes: SEARCH_CODES })
    const classified = await remoteFailure(error, target, signal)
    if (error?.code === 'REMOTE_HELPER_FAILED') classified.retrySafe = true
    throw classified
  }
  return parseRemoteJson(output, 'search')
}

const common = {
  path: { type: 'string', maxLength: 4096, description: 'Remote file or directory; defaults to the target workdir.' },
  head_limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum returned matches; default 200.' },
  include_hidden: { type: 'boolean', description: 'Include hidden files and directories, including .git; default false.' },
  include_ignored: { type: 'boolean', description: 'Include dependency and cache directories such as node_modules, virtualenvs, and tool caches; default false.' },
  max_files: { type: 'integer', minimum: 1, maximum: 50000, description: 'Maximum candidate files to examine; default 5000.' },
  timeout_ms: { type: 'integer', minimum: 1, maximum: 120000, description: 'Remote search deadline; default 30000. Per-file regex work is also bounded.' },
}

export function makeSshGlobTool(target) {
  const validate = args => {
    const a = checkArgs('ssh_glob', args, { pattern: 'string', path: '?string', head_limit: '?integer', include_hidden: '?boolean', include_ignored: '?boolean', max_files: '?integer', timeout_ms: '?integer' })
    validateText(a.pattern, 'pattern')
    validateText(a.path ?? '.', 'path', 4096)
    return {
      ...a,
      head_limit: bounded(a.head_limit, 200, 1000, 'head_limit'),
      max_files: bounded(a.max_files, 5000, 50000, 'max_files'),
      timeout_ms: bounded(a.timeout_ms, 30000, 120000, 'timeout_ms'),
      include_hidden: a.include_hidden === true,
      include_ignored: a.include_ignored === true,
    }
  }
  return defTextTool({
    name: 'ssh_glob',
    description: 'Use to find files by name on a remote SSH target. Patterns use Python glob syntax, including ** for recursive matches. Returns absolute paths that can be passed directly to ssh_read.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        pattern: { type: 'string', minLength: 1, maxLength: 65536, description: 'Relative glob such as **/*.js or src/*.py. Absolute patterns and .. segments are rejected.' },
        ...common,
      },
      required: ['pattern'],
    },
    output: {
      path: { type: 'string' }, pattern: { type: 'string' }, matches: { type: 'array', items: { type: 'string' } },
      count: { type: 'integer' }, truncated: { type: 'boolean' }, scanned_files: { type: 'integer' },
      scan_truncated: { type: 'boolean' }, timed_out: { type: 'boolean' }, result_bytes: { type: 'integer' },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    validate,
    async execute(args, { signal }) {
      const a = validate(args)
      const path = resolveRemote(a.path ?? '.', target.workdir)
      const result = await remoteSearch(target, 'glob', path, {
        pattern: a.pattern, head_limit: a.head_limit, include_hidden: a.include_hidden,
        include_ignored: a.include_ignored, max_files: a.max_files, timeout_ms: a.timeout_ms,
      }, signal)
      const lines = [result.matches.length ? result.matches.join('\n') : 'No matches.']
      if (result.truncated) lines.push(`[truncated at ${result.count} matches or the serialized result budget]`)
      if (result.scan_truncated) lines.push(`[scan stopped at ${result.scanned_files} files; narrow path or pattern]`)
      if (result.timed_out) lines.push('[remote search deadline reached; partial results returned]')
      return structured(result, lines.join('\n'))
    },
  })
}

export function makeSshGrepTool(target) {
  const validate = args => {
    const a = checkArgs('ssh_grep', args, {
      pattern: 'string', path: '?string', glob: '?string', head_limit: '?integer', include_hidden: '?boolean', include_ignored: '?boolean',
      ignore_case: '?boolean', fixed_strings: '?boolean', max_file_bytes: '?integer', max_files: '?integer', timeout_ms: '?integer',
    })
    validateText(a.pattern, 'pattern')
    validateText(a.path ?? '.', 'path', 4096)
    if (a.glob !== undefined) validateText(a.glob, 'glob')
    return {
      ...a,
      head_limit: bounded(a.head_limit, 200, 1000, 'head_limit'),
      max_file_bytes: bounded(a.max_file_bytes, 1048576, 16777216, 'max_file_bytes'),
      max_files: bounded(a.max_files, 5000, 50000, 'max_files'),
      timeout_ms: bounded(a.timeout_ms, 30000, 120000, 'timeout_ms'),
      include_hidden: a.include_hidden === true,
      include_ignored: a.include_ignored === true,
      ignore_case: a.ignore_case === true,
      fixed_strings: a.fixed_strings === true,
    }
  }
  return defTextTool({
    name: 'ssh_grep',
    description: 'Use to search UTF-8 file contents on a remote SSH target with a POSIX Extended Regular Expression. Set fixed_strings for a literal search and glob to limit files. Binary, invalid UTF-8, oversized, and hidden files are skipped by default; a path that names a hidden file is searched. Remote deadlines and result budgets return explicit partial-result flags.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        pattern: { type: 'string', minLength: 1, maxLength: 65536, description: 'POSIX Extended Regular Expression, or literal text when fixed_strings is true.' },
        glob: { type: 'string', maxLength: 65536, description: 'Optional filename or relative-path glob such as *.js or src/**/*.py.' },
        ignore_case: { type: 'boolean', description: 'Case-insensitive matching; default false.' },
        fixed_strings: { type: 'boolean', description: 'Treat pattern as literal text; default false.' },
        max_file_bytes: { type: 'integer', minimum: 1, maximum: 16777216, description: 'Skip larger files; default 1048576.' },
        ...common,
      },
      required: ['pattern'],
    },
    output: {
      path: { type: 'string' }, pattern: { type: 'string' },
      matches: { type: 'array', items: { type: 'object', properties: {
        path: { type: 'string' }, line: { type: 'integer' }, text: { type: 'string' }, line_truncated: { type: 'boolean' },
      }, required: ['path', 'line', 'text', 'line_truncated'] } },
      count: { type: 'integer' }, truncated: { type: 'boolean' }, scanned_files: { type: 'integer' }, scan_truncated: { type: 'boolean' },
      timed_out: { type: 'boolean' }, result_bytes: { type: 'integer' },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    validate,
    async execute(args, { signal }) {
      const a = validate(args)
      const path = resolveRemote(a.path ?? '.', target.workdir)
      const result = await remoteSearch(target, 'grep', path, {
        pattern: a.pattern, glob: a.glob, head_limit: a.head_limit,
        ignore_case: a.ignore_case, fixed_strings: a.fixed_strings,
        max_file_bytes: a.max_file_bytes, max_files: a.max_files, include_hidden: a.include_hidden,
        include_ignored: a.include_ignored, timeout_ms: a.timeout_ms,
      }, signal)
      const lines = result.matches.map(match => `${match.path}:${match.line}:${match.text}${match.line_truncated ? '…' : ''}`)
      if (!lines.length) lines.push('No matches.')
      if (result.truncated) lines.push(`[match output truncated at ${result.count} matches or the serialized result budget]`)
      if (result.scan_truncated) lines.push(`[scan stopped at ${result.scanned_files} files; narrow path or glob]`)
      if (result.timed_out) lines.push('[remote search deadline reached; partial results returned]')
      return structured(result, lines.join('\n'))
    },
  })
}
