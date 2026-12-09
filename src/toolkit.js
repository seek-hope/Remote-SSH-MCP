import { ToolError } from './errors.js'

/**
 * toolkit.js — shared definitions for the remote workspace tools.
 *
 * The MCP adapter (server.js) publishes the JSON schemas through Zod.
 * checkArgs only backstops DIRECT callers (tests import the make*Tool
 * factories); on the MCP path Zod has already validated every argument.
 */

/**
 * Validate args against a tiny spec: { field: 'string'|'number'|'boolean'|'?string'|... }.
 * '?' prefix = optional. Returns a normalized args object. Throws Error on violation.
 */
export function checkArgs(toolName, args, spec) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${toolName}: arguments must be an object`)
  }
  const out = {}
  for (const [key, rule] of Object.entries(spec)) {
    const optional = rule.startsWith('?')
    const type = optional ? rule.slice(1) : rule
    const v = args[key]
    if (v === undefined || v === null) {
      if (!optional) throw new Error(`${toolName}: missing required argument "${key}"`)
      continue
    }
    if (type === 'integer') {
      if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error(`${toolName}: "${key}" must be an integer`)
    } else if (typeof v !== type) {
      throw new Error(`${toolName}: "${key}" must be a ${type}`)
    }
    out[key] = v
  }
  return out
}

/** Build the tool definition consumed by the MCP adapter in server.js. */
export function defTextTool({ name, description, parameters, output, annotations, validate, execute }) {
  return { name, description, parameters, output, annotations, validate, execute }
}

const STRUCTURED_RESULT = Symbol('structuredResult')

export function structured(value, text) {
  return {
    [STRUCTURED_RESULT]: true,
    value,
    text: text ?? JSON.stringify(value, null, 2),
  }
}

export function unwrapStructured(result) {
  return result?.[STRUCTURED_RESULT] ? result : structured(result)
}

export function parseRemoteJson(output, helper) {
  try {
    return JSON.parse(output.toString('utf8'))
  } catch (error) {
    throw new ToolError('INVALID_REMOTE_RESPONSE', `The remote ${helper} helper returned invalid JSON. Its operation outcome may be unknown; inspect remote state before retrying.`, {
      retrySafe: false,
      cause: error,
    })
  }
}

/**
 * The remote helpers (src/*.py) report a failure as one marked JSON line on
 * stderr: a stable code, a message and whether the effect was already
 * applied. Node classifies on that code instead of matching free text, so a
 * path or a system message can never masquerade as, say, a sudo refusal.
 */
const HELPER_ERROR_MARK = '__REMOTE_SSH_ERROR__'
/** Bounded the retained stderr while looking for the marker line. */
const MAX_HELPER_STDERR = 256 * 1024

/** Attach a helper failure to the transport error without mutating it. */
const helperFailures = new WeakMap()

export function rememberHelperFailure(error, failure) {
  if (error !== null && typeof error === 'object') helperFailures.set(error, failure)
}

/** The helper failure that caused this transport error, if any. */
export function helperFailure(error) {
  return error !== null && typeof error === 'object' ? helperFailures.get(error) : undefined
}

/** Last complete marker line, validated as an object with a string code. */
export function parseHelperError(text) {
  const lines = String(text).split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]
    if (!line.startsWith(HELPER_ERROR_MARK)) continue
    try {
      const value = JSON.parse(line.slice(HELPER_ERROR_MARK.length))
      if (value && typeof value.code === 'string' && typeof value.message === 'string') {
        return { code: value.code, message: value.message, committed: value.committed === true }
      }
    } catch { /* truncated or foreign line: keep looking */ }
  }
  return undefined
}

/**
 * A stateful stderr collector for one ssh call. It keeps a bounded tail for
 * the error text and remembers the helper's structured failure if one
 * appears, while running any other per-chunk handler first.
 */
export function helperStderr(onChunk) {
  let text = ''
  let failure
  const collect = chunk => {
    const early = onChunk?.(chunk)
    if (early instanceof Error) return early
    text += chunk.toString('utf8')
    if (text.length > MAX_HELPER_STDERR) text = text.slice(-MAX_HELPER_STDERR)
    if (failure === undefined && text.includes(HELPER_ERROR_MARK)) failure = parseHelperError(text)
    return undefined
  }
  return { collect, get failure() { return failure } }
}
