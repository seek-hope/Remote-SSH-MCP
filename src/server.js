import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod/v4'
import { manageSchema, manageTargets, readyTarget, resolveTarget } from './manage.js'
import { makeReadTool, makeWriteTool, makeEditTool } from './tools/files.js'
import { makeBashTool } from './tools/bash.js'
import { makeSudoTool } from './tools/sudo.js'

const targetArg = z.string().trim().min(1).describe('Target name from ssh_target. Required unless exactly one target is configured or REMOTE_SSH_DEFAULT_TARGET names the default.')
const MCP_RESULT = Symbol('mcpResult')
const resultOf = (value, extra) => {
  if (value && typeof value === 'object' && value[MCP_RESULT]) {
    const { [MCP_RESULT]: _, ...rest } = value
    return rest
  }
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...extra }
}
const toolResult = (value, extra) => ({ ...resultOf(value, extra), [MCP_RESULT]: true })

export function createServer({ storeFile = process.env.REMOTE_SSH_TARGETS_FILE || join(homedir(), '.config', 'remote-ssh', 'targets.json') } = {}) {
  storeFile = resolve(storeFile)
  const server = new McpServer({ name: 'remote-ssh', version: '1.0.0' }, {
    instructions: [
      'Use ssh_target to manage hosts; omit target only for a sole configured target or REMOTE_SSH_DEFAULT_TARGET. Paths are remote, not a sandbox.',
      'bash executes any command with the remote account permissions, including sudo; read/write/edit are reliable UTF-8 text shortcuts. Each command has a fresh shell and optional stdin, not an interactive TTY. Use find/grep through bash.',
      'Every bash run/start returns job_id. For important work, pre-generate a fresh UUID job_id so a lost response can be recovered with output instead of rerunning. Use action output with next_offset for complete logs and action kill to stop a job. Check status and exit_code; has_more:false alone does not prove completion. cleanup:true permanently deletes a fully-read finished job; lost jobs cannot be cleaned up.',
      'Use the sudo tool for password authentication: the password is entered locally, cached in memory at most 20 minutes and never accepted in tool arguments, logs or chat. Connection preparation precedes command timeouts. A bash timeout leaves the job running; a sudo timeout may leave the remote command running. Inspect remote state before retrying side effects.',
    ].join('\n'),
  })
  const register = (name, description, inputSchema, execute, readOnly = false) => {
    server.registerTool(name, {
      description, inputSchema,
      annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true },
    }, async (args, context) => {
      try {
        return resultOf(await execute(args, context.mcpReq.signal))
      } catch (error) {
        return { ...resultOf(error.message ?? String(error)), isError: true }
      }
    })
  }
  register('ssh_target', 'List or manage SSH targets. add/update verify root and may open a terminal for authentication. remove only deletes configuration, not remote files or jobs. Changing ssh/port or disconnect clears cached sudo credentials; disconnect may interrupt other calls sharing its ControlMaster. No passwords are accepted or stored.', manageSchema,
    (args, signal) => manageTargets(args, storeFile, signal))

  for (const make of [makeReadTool, makeWriteTool, makeEditTool, makeBashTool, makeSudoTool]) {
    const def = make({})
    const parameters = { ...def.parameters, additionalProperties: false, properties: { ...def.parameters.properties, target: z.toJSONSchema(targetArg) }, required: def.parameters.required ?? [] }
    for (const key of ['offset', 'limit']) if (parameters.properties[key]) parameters.properties[key] = { ...parameters.properties[key], type: 'integer' }
    const schema = z.fromJSONSchema(parameters)
    register(def.name, def.description, schema, async ({ target: name, ...args }, signal) => {
      // Reject invalid tool arguments before resolving a host or opening a terminal.
      def.validate?.(args)
      const target = await resolveTarget(storeFile, name)
      await readyTarget(target, signal)
      // A sudo command that ran and returned nonzero has no persistent job to
      // inspect later, so the MCP result explicitly marks the failure.
      return make(target).execute(args, { signal }, toolResult)
    }, def.name === 'read')
  }
  return server
}
