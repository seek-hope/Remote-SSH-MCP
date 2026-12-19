import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod/v4'
import { discoverTargets, inspectTargets, listTargets, readyTarget, resolveTarget, verifyTargetEndpoint } from './registry.js'
import { makeSshReadTool, makeSshWriteTool, makeSshEditTool } from './tools/workspace.js'
import { makeSshGlobTool, makeSshGrepTool } from './tools/search.js'
import { JOB_RPC_MS, makeSshCommandTool, makeSshJobTool } from './tools/commands.js'
import { checkArgs, defTextTool, structured, unwrapStructured } from './toolkit.js'
import { errorResult, invalidArguments, ToolError } from './errors.js'

const targetArg = { type: 'string', minLength: 1, description: 'Configured target name returned by ssh_targets. Required for every remote operation.' }
const errorSchema = {
  type: 'object',
  properties: {
    code: { type: 'string' }, message: { type: 'string' }, retry_safe: { type: 'boolean' },
    recovery: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' } } },
    details: { type: 'object' },
  },
  required: ['code', 'message', 'retry_safe'],
}

function makeSshTargetsTool(storeFile) {
  const validate = args => {
    const a = checkArgs('ssh_targets', args, { action: '?string', target: '?string' })
    const action = a.action ?? 'list'
    if (!['list', 'discover', 'status'].includes(action)) throw new Error('ssh_targets: action must be list, discover, or status')
    if (action !== 'status' && a.target !== undefined) throw new Error(`ssh_targets: target applies only to action status`)
    return { ...a, action }
  }
  return defTextTool({
    name: 'ssh_targets',
    description: 'Use first to list configured remote targets, discover Tailscale nodes, or inspect connection state. list reads local configuration without network access; discover reads tailscale status; status checks configured targets and applies the same endpoint verification as execution tools, reporting resolved for OpenSSH or endpoint_error when a target would be refused. Target management is performed in the local configuration file.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { enum: ['list', 'discover', 'status'], description: 'list (default), discover Tailscale nodes, or check connection/Tailscale status.' },
        target: { type: 'string', description: 'Optional for status to inspect one configured target. Required by all other remote tools.' },
      },
      required: [],
    },
    output: {
      store_file: { type: 'string' }, backend_state: { type: 'string' },
      targets: { type: 'array', items: { type: 'object' } },
      nodes: { type: 'array', items: { type: 'object' } },
      configured_targets: { type: 'array', items: { type: 'object' } },
      self: { type: 'object' },
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
    validate,
    async execute(args, { signal }) {
      const a = validate(args)
      const result = a.action === 'discover'
        ? await discoverTargets(storeFile, signal)
        : a.action === 'status'
          ? await inspectTargets(storeFile, a.target, signal)
          : await listTargets(storeFile)
      return structured(result)
    },
  })
}

class RemoteSshServer extends McpServer {
  createToolError(message) {
    const value = /^(?:Input validation error|Invalid arguments)/.test(message)
      ? errorResult(invalidArguments(message))
      : errorResult(new Error(message))
    return {
      content: [{ type: 'text', text: JSON.stringify(value.error, null, 2) }],
      structuredContent: value,
      isError: true,
    }
  }
}

const instructions = [
  'Use remote-ssh tools for every operation on a remote server, VM, SSH host, or Tailscale node, including discovery, search, file access, builds, tests, and jobs. Use local tools only for the local workspace.',
  'Call ssh_targets when the target is unknown. Pass the returned target name explicitly to every remote call. Use ssh_glob/ssh_grep for discovery, ssh_read before ssh_edit, and ssh_bash for shell commands. Paths and commands execute remotely; each command starts a fresh non-interactive shell.',
  'ssh_bash/ssh_root action="run" waits for completion up to timeout_ms (default 50000; the 55 s request budget may shorten the wait) and returns the tail of the log when the command finishes; action="start" detaches. Every command returns a persistent job: use ssh_job wait (default until="exit"; until="output" returns on new output) or output with next_offset, and check status and exit_code because has_more=false does not prove completion. If a run result reports read_offset below next_offset, page from read_offset before cleanup. Pass the same target and principal. Pre-generate a fresh UUID job_id for important side effects so a lost response can be recovered without rerunning.',
  'Search skips dependency and cache directories such as node_modules and virtualenvs unless include_ignored is true.',
  'Use ssh_root only when root privileges are required. Tailscale targets use the root Tailscale SSH identity; OpenSSH targets use a direct root account or non-interactive sudo -n. Root access is enabled unless a target sets allow_root: false; with it disabled, a target that logs in as root is refused for every tool. OpenSSH sudo passwords are entered once in a local terminal, verified, and cached in memory for 2 hours by default after each successful sudo authentication. Complete the Tailscale authorization URL for AUTH_REQUIRED or the local terminal prompt for SUDO_AUTH_REQUIRED. Inspect job or file state before retrying uncertain side effects.',
].join('\n')

export function createServer({ storeFile = process.env.REMOTE_SSH_TARGETS_FILE || join(homedir(), '.config', 'remote-ssh', 'targets.json'), verifyEndpoint = verifyTargetEndpoint } = {}) {
  storeFile = resolve(storeFile)
  const server = new RemoteSshServer({ name: 'remote-ssh', version: '3.2.1' }, { instructions })

  const register = (def, execute, { injectTarget = true } = {}) => {
    const properties = { ...def.parameters.properties }
    const required = [...(def.parameters.required ?? [])]
    if (injectTarget) {
      properties.target = targetArg
      if (!required.includes('target')) required.push('target')
      if (def.name === 'ssh_job') properties.principal = { enum: ['user', 'root'], description: 'Command identity returned in the job result; default user.' }
    }
    const parameters = { ...def.parameters, properties, required }
    const output = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, ...def.output, error: errorSchema },
      required: ['ok'],
    }
    server.registerTool(def.name, {
      title: def.name.replaceAll('_', ' '),
      description: def.description,
      inputSchema: z.fromJSONSchema(parameters),
      outputSchema: z.fromJSONSchema(output),
      annotations: { openWorldHint: true, ...(def.annotations ?? { readOnlyHint: false, destructiveHint: true }) },
    }, async (args, context) => {
      try {
        const result = unwrapStructured(await execute(args, context.mcpReq.signal))
        const value = { ok: true, ...result.value }
        return { content: [{ type: 'text', text: result.text }], structuredContent: value }
      } catch (error) {
        const value = errorResult(error)
        return {
          content: [{ type: 'text', text: JSON.stringify(value.error, null, 2) }],
          structuredContent: value,
          isError: true,
        }
      }
    })
  }

  const targets = makeSshTargetsTool(storeFile)
  register(targets, (args, signal) => {
    try { targets.validate(args) } catch (error) { throw invalidArguments(error.message) }
    return targets.execute(args, { signal })
  }, { injectTarget: false })

  const factories = [
    makeSshGlobTool, makeSshGrepTool, makeSshReadTool, makeSshWriteTool, makeSshEditTool,
    target => makeSshCommandTool(target, 'user'), target => makeSshCommandTool(target, 'root'), makeSshJobTool,
  ]
  for (const make of factories) {
    const base = make({})
    register(base, async (args, signal) => {
      const { target: name, principal: requestedPrincipal, ...toolArgs } = args
      const principal = base.name === 'ssh_root' ? 'root' : requestedPrincipal ?? 'user'
      try { base.validate?.(toolArgs) } catch (error) { throw invalidArguments(error.message) }
      const job = ['ssh_bash', 'ssh_root', 'ssh_job'].includes(base.name)
      const deadline = job ? performance.now() + JOB_RPC_MS : undefined
      const timer = job ? AbortSignal.timeout(JOB_RPC_MS) : undefined
      const requestSignal = timer ? AbortSignal.any([signal, timer]) : signal
      const target = await resolveTarget(storeFile, name, principal)
      let endpoint
      try {
        endpoint = await readyTarget(target, requestSignal, verifyEndpoint)
      } catch (error) {
        if (timer?.aborted) throw new ToolError('REQUEST_DEADLINE', 'Connection setup timed out before starting the helper.', { retrySafe: true })
        throw error
      }
      return make(endpoint).execute(toolArgs, { signal: requestSignal, deadline })
    })
  }
  return server
}
