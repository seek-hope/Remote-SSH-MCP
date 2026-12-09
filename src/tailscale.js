import { spawn } from 'node:child_process'
import { ToolError } from './errors.js'

const MAX_OUTPUT = 2 * 1024 * 1024
const normalize = value => String(value ?? '').trim().toLowerCase().replace(/\.$/, '')

export function tailscaleAuthorizationUrl(text) {
  return String(text).match(/https:\/\/login\.tailscale\.com\/[^\s<>"']+/)?.[0].replace(/[).,]+$/, '')
}

function runTailscale(args, { signal, timeoutMs = 10_000 } = {}) {
  if (signal?.aborted) return Promise.reject(new ToolError('ABORTED', 'aborted', { retrySafe: true }))
  return new Promise((resolve, reject) => {
    const child = spawn('tailscale', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout = []
    const stderr = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn(value)
    }
    const onAbort = () => {
      child.kill('SIGKILL')
      finish(reject, new ToolError('ABORTED', 'aborted', { retrySafe: true }))
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(reject, new Error(`tailscale ${args.join(' ')} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', chunk => {
      outBytes += chunk.length
      if (outBytes <= MAX_OUTPUT) stdout.push(chunk)
    })
    child.stderr.on('data', chunk => {
      errBytes += chunk.length
      if (errBytes <= 64 * 1024) stderr.push(chunk)
    })
    child.on('error', error => finish(reject, error))
    child.on('close', code => {
      if (outBytes > MAX_OUTPUT) return finish(reject, new Error('tailscale status output exceeded 2 MiB'))
      const detail = Buffer.concat(stderr).toString('utf8').trim()
      if (code !== 0) return finish(reject, new Error(detail || `tailscale exited with code ${code ?? 'unknown'}`))
      finish(resolve, Buffer.concat(stdout).toString('utf8'))
    })
  })
}

export async function tailscaleStatus(options = {}) {
  const text = await runTailscale(['status', '--json'], options)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('tailscale status --json returned invalid JSON')
  }
}

function nodeView(node) {
  return {
    node: node.DNSName?.replace(/\.$/, '') || node.HostName,
    host_name: node.HostName,
    dns_name: node.DNSName?.replace(/\.$/, ''),
    os: node.OS,
    online: node.Online !== false,
    tailscale_ips: node.TailscaleIPs ?? [],
    ...(node.Tags?.length ? { tags: node.Tags } : {}),
  }
}

/**
 * Resolve `wanted` to exactly one node. A full MagicDNS name or a Tailscale IP
 * is exact. A short name matches the first DNS label first, so two machines
 * whose OS hostname is the same (both called "ubuntu") never collapse onto
 * whichever peer happens to come first. Any remaining tie is an explicit
 * ambiguity error, not a silent choice.
 */
function findNode(status, wanted) {
  const needle = normalize(wanted)
  const candidates = [status.Self, ...Object.values(status.Peer ?? {})].filter(Boolean)
  const matches = (node, rank) => ({ node, rank })
  let best
  let tied = []
  for (const node of candidates) {
    const dns = normalize(node.DNSName)
    const label = normalize(dns.split('.')[0])
    const names = (node.TailscaleIPs ?? []).map(normalize)
    let rank = 0
    if (normalize(node.DNSName) === needle || names.includes(needle)) rank = 3
    else if (label === needle) rank = 2
    else if (normalize(node.HostName) === needle) rank = 1
    if (rank === 0) continue
    if (best === undefined || rank > best.rank) {
      best = matches(node, rank)
      tied = [node]
    } else if (rank === best.rank) {
      tied.push(node)
    }
  }
  if (best === undefined) return undefined
  if (tied.length > 1) {
    const names = tied.map(node => node.DNSName?.replace(/\.$/, '') ?? node.HostName)
    throw new ToolError('TAILSCALE_NODE_AMBIGUOUS', `"${wanted}" matches ${tied.length} Tailscale nodes (${names.join(', ')}). Use the full MagicDNS name or a Tailscale IP address.`, {
      retrySafe: true,
      recovery: { tool: 'ssh_targets', arguments: { action: 'discover' } },
    })
  }
  return tied[0]
}

export async function discoverTailscale(options = {}) {
  const status = await tailscaleStatus(options)
  const nodes = [status.Self, ...Object.values(status.Peer ?? {})].filter(Boolean).map(nodeView)
  nodes.sort((a, b) => String(a.node).localeCompare(String(b.node)))
  return {
    backend_state: status.BackendState ?? 'unknown',
    ...(status.Self ? { self: nodeView(status.Self) } : {}),
    nodes,
  }
}

function tailscaleUnavailable(error) {
  return new ToolError('TAILSCALE_UNAVAILABLE', `Tailscale is required for this target. Start Tailscale and sign in, then retry. Diagnostic: ${error.message}`, {
    retrySafe: true,
    recovery: { tool: 'ssh_targets', arguments: { action: 'discover' } },
    cause: error,
  })
}

export async function diagnoseTailscale(target, options = {}) {
  let status
  try {
    status = options.status ?? await tailscaleStatus(options)
  } catch (error) {
    if (error?.code === 'ABORTED') throw error
    throw tailscaleUnavailable(error)
  }
  if (status.BackendState && status.BackendState !== 'Running') {
    throw new ToolError('TAILSCALE_OFFLINE', `Tailscale is not running (state ${status.BackendState}). Sign in or reconnect Tailscale, then retry.`, { retrySafe: true })
  }
  // diagnoseTailscale rethrows its own ToolError (ambiguity, offline) as is.
  const node = findNode(status, target.node)
  if (!node) {
    throw new ToolError('TAILSCALE_NODE_NOT_FOUND', `Tailscale node "${target.node}" was not found in this tailnet. Check the MagicDNS name or use ssh_targets action="discover".`, {
      retrySafe: true,
      recovery: { tool: 'ssh_targets', arguments: { action: 'discover' } },
    })
  }
  if (node.Online === false) {
    throw new ToolError('TAILSCALE_NODE_OFFLINE', `Tailscale node "${target.node}" is offline. Start or reconnect the destination, then retry.`, { retrySafe: true })
  }
  return nodeView(node)
}

/** Bind OpenSSH to the canonical Tailscale endpoint, not an SSH alias. */
export async function verifyTailscaleEndpoint(target, { signal, status } = {}) {
  const node = await diagnoseTailscale(target, { signal, status })
  const canonical = node.dns_name ?? node.tailscale_ips[0]
  if (!canonical || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(canonical)) {
    throw new ToolError('TAILSCALE_NODE_INVALID', `Tailscale returned no usable DNS name or IP for "${target.node}".`, { retrySafe: true })
  }
  const account = target.principal === 'root' ? 'root' : target.user
  return {
    ...target,
    ssh: `${account}@${canonical}`,
    hostName: canonical,
    port: 22,
    tailscale_node: node,
  }
}

/** Convert transport failures into safe, actionable MCP errors. */
export async function classifyRemoteError(error, target, { signal, beforeStart = false } = {}) {
  if (error instanceof ToolError) return error
  const message = error?.message ?? String(error)
  if (message === 'aborted' || signal?.aborted) return new ToolError('ABORTED', 'aborted', { retrySafe: beforeStart, cause: error })
  if (/\/proc\/self\/stat|No such file or directory: '\/proc\//.test(message)) {
    return new ToolError('REMOTE_PLATFORM_UNSUPPORTED', `Target "${target.name}" is not a supported Linux remote. Job management requires Linux /proc; the user command was not started.`, { retrySafe: true, cause: error })
  }
  if (error?.code === 'REMOTE_HELPER_FAILED') {
    return new ToolError('REMOTE_HELPER_FAILED', message, { retrySafe: false, cause: error })
  }
  const authUrl = tailscaleAuthorizationUrl(message)
  if (authUrl || error?.code === 'AUTH_REQUIRED') {
    const authorizationUrl = error?.details?.authorization_url ?? authUrl
    return new ToolError('AUTH_REQUIRED', `Tailscale requires interactive authorization for "${target.name}". Open the authorization URL, complete the check, and retry the same command.`, {
      retrySafe: true,
      details: { authorization_url: authorizationUrl },
      cause: error,
    })
  }
  if (error?.code === 'HOST_KEY_VERIFICATION_FAILED' || /host key verification failed|remote host identification has changed/i.test(message)) {
    return new ToolError('HOST_KEY_VERIFICATION_FAILED', `Tailscale SSH host-key verification failed for "${target.name}". Restore Tailscale host-key distribution or repair the affected known_hosts entry; do not disable host-key checking.`, { retrySafe: true, cause: error })
  }
  if ((beforeStart || error?.code === 'SSH_TRANSPORT_FAILED') && /permission denied|access denied|not allowed|ssh access/i.test(message)) {
    return new ToolError('ACL_DENIED', `Tailscale SSH policy denied ${target.principal === 'root' ? 'root' : target.user} access to "${target.node}". Update the tailnet SSH rule for this source, destination, and remote user.`, { retrySafe: true, cause: error })
  }
  try {
    await diagnoseTailscale(target, { signal })
  } catch (diagnostic) {
    // A post-start transport failure remains uncertain even when a later
    // Tailscale status check reports an offline or unavailable node.
    if (!beforeStart) diagnostic.retrySafe = false
    return diagnostic
  }
  return new ToolError('SSH_CONNECTION_FAILED', message, { retrySafe: beforeStart, cause: error })
}
