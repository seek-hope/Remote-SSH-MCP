export class ToolError extends Error {
  constructor(code, message, { recovery, retrySafe = false, details, cause } = {}) {
    super(message, { cause })
    this.name = 'ToolError'
    this.code = code
    this.recovery = recovery
    this.retrySafe = retrySafe
    this.details = details
  }
}

export function errorResult(error, fallbackCode = 'REMOTE_OPERATION_FAILED') {
  const known = error instanceof ToolError
  return {
    ok: false,
    error: {
      code: known ? error.code : fallbackCode,
      message: error?.message ?? String(error),
      retry_safe: known ? error.retrySafe : false,
      ...(known && error.recovery ? { recovery: error.recovery } : {}),
      ...(known && error.details !== undefined ? { details: error.details } : {}),
    },
  }
}

export function invalidArguments(message, details) {
  return new ToolError('INVALID_ARGUMENTS', message, { details, retrySafe: true })
}

/**
 * Turn a helper failure into a ToolError. `codes` maps the helper's own code
 * onto the MCP code an agent branches on; `committed: false` proves the
 * requested effect was not applied, so the call is safe to retry.
 */
export function helperFailureError(failure, { codes = {}, fallback = 'REMOTE_HELPER_FAILED', context = '', recovery } = {}) {
  return new ToolError(codes[failure.code] ?? fallback, `${failure.message}${context}`, {
    retrySafe: failure.committed === false,
    ...(recovery ? { recovery } : {}),
    details: { remote_code: failure.code },
  })
}
