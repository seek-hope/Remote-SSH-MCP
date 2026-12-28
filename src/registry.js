import { readTargetStoreStrict } from './store.js'
import { ensureControlMaster, resolveSshIdentity, sshControl } from './ssh.js'
import { parseTargets, principalTarget, publicTarget } from './targets.js'
import { classifyRemoteError, diagnoseTailscale, discoverTailscale, tailscaleStatus, verifyTailscaleEndpoint } from './tailscale.js'
import { ToolError } from './errors.js'
import { clearCachedSudoPassword, sudoCacheKey } from './sudocache.js'

async function configuredTargets(storeFile) {
  try {
    return await readTargetStoreStrict(storeFile, parseTargets)
  } catch (error) {
    throw new ToolError('CONFIG_INVALID', `Cannot load remote targets from ${storeFile}: ${error.message}`, {
      retrySafe: true,
      details: { store_file: storeFile },
      cause: error,
    })
  }
}

export async function resolveTarget(storeFile, name, principal = 'user') {
  const targets = await configuredTargets(storeFile)
  const wanted = typeof name === 'string' ? name.trim() : ''
  if (!wanted) throw new ToolError('TARGET_REQUIRED', 'target is required. Call ssh_targets and pass one of the returned names.', {
    retrySafe: true,
    recovery: { tool: 'ssh_targets', arguments: {} },
  })
  const target = targets.find(entry => entry.name === wanted)
  if (!target) {
    throw new ToolError('TARGET_NOT_FOUND', targets.length
      ? `No target named "${wanted}". Available targets: ${targets.map(entry => entry.name).join(', ')}.`
      : `No target named "${wanted}". The target configuration is empty. Add a Tailscale or OpenSSH target to the local configuration file.`, {
      retrySafe: true,
      recovery: { tool: 'ssh_targets', arguments: { action: targets.length ? 'list' : 'discover' } },
    })
  }
  return principalTarget(target, principal)
}

function verifyOpenSshIdentity(target, identity) {
  if (!identity) {
    throw new ToolError('SSH_CONFIG_INVALID', `OpenSSH could not resolve target "${target.name}" from ${target.ssh}. Check the alias, user, port, identity, and proxy configuration.`, { retrySafe: true })
  }
  const [host, user, port] = identity.split('\0')
  // allow_root gates root execution. A destination that logs in as root would
  // give every tool root implicitly, so it is refused until the operator opts
  // in explicitly.
  if (user === 'root' && target.allow_root !== true) {
    throw new ToolError('ROOT_DISABLED', `Target "${target.name}" resolves to a root login (${target.ssh}) but allow_root is false. Set allow_root: true (the default) to permit root operations on it, or point the target at a non-root account.`, { retrySafe: true })
  }
  return { ...target, resolved_host: host, remote_user: user, resolved_port: Number(port), root_mode: user === 'root' ? 'direct' : 'sudo' }
}

export async function verifyOpenSshEndpoint(target, { signal } = {}) {
  if (signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
  const identity = await resolveSshIdentity(target, { signal })
  if (!identity && signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
  return verifyOpenSshIdentity(target, identity)
}

export function verifyTargetEndpoint(target, options) {
  return target.backend === 'openssh' ? verifyOpenSshEndpoint(target, options) : verifyTailscaleEndpoint(target, options)
}

export async function readyTarget(target, signal, verifyEndpoint = verifyTargetEndpoint) {
  signal?.throwIfAborted()
  // Verify tailnet membership before any SSH process can use ordinary
  // credentials or SSH-config routing outside the tailnet.
  const endpoint = await verifyEndpoint(target, { signal })
  const result = await ensureControlMaster(endpoint, { signal })
  if (!result.ok) {
    if (result.mode === 'aborted' || signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
    throw await remoteFailure(result.cause ?? new Error(result.error), endpoint, signal, true)
  }
  signal?.throwIfAborted()
  return result.mode === 'bypass' ? { ...endpoint, controlPersist: 0 } : endpoint
}

export async function remoteFailure(error, target, signal, beforeStart = false) {
  if (error?.code === 'SSH_TIMEOUT') {
    return new ToolError('SSH_TIMEOUT', error.message, { retrySafe: beforeStart, details: error.details, cause: error })
  }
  if (target.backend === 'openssh') {
    if (error instanceof ToolError) return error
    const message = error?.message ?? String(error)
    if (message === 'aborted' || signal?.aborted) return new ToolError('ABORTED', 'aborted', { retrySafe: beforeStart, cause: error })
    if (error?.code === 'HOST_KEY_VERIFICATION_FAILED' || /host key verification failed|remote host identification has changed/i.test(message)) {
      clearCachedSudoPassword(sudoCacheKey(target))
      return new ToolError('HOST_KEY_VERIFICATION_FAILED', `OpenSSH host-key verification failed for "${target.name}". Review the host key and known_hosts entry before retrying.`, { retrySafe: true, cause: error })
    }
    if (/\/proc\/self\/stat|No such file or directory: '\/proc\//.test(message)) {
      return new ToolError('REMOTE_PLATFORM_UNSUPPORTED', `Target "${target.name}" is not a supported Linux remote. Job management requires Linux /proc; the user command was not started.`, { retrySafe: true, cause: error })
    }
    if (error?.code === 'REMOTE_HELPER_FAILED') return new ToolError('REMOTE_HELPER_FAILED', message, { retrySafe: false, cause: error })
    if ((beforeStart || error?.code === 'SSH_TRANSPORT_FAILED') && /permission denied|authentication failed|publickey/i.test(message)) {
      return new ToolError('SSH_AUTH_FAILED', `OpenSSH authentication failed for "${target.name}" (${target.ssh}). Check the configured identity and authorized keys.`, { retrySafe: true, cause: error })
    }
    return new ToolError('SSH_CONNECTION_FAILED', message, { retrySafe: beforeStart, cause: error })
  }
  return classifyRemoteError(error, target, { signal, beforeStart })
}

export async function listTargets(storeFile) {
  const targets = await configuredTargets(storeFile)
  return { targets: targets.map(publicTarget), store_file: storeFile }
}

export async function inspectTargets(storeFile, name, signal) {
  const targets = name === undefined
    ? await configuredTargets(storeFile)
    : [(await resolveTarget(storeFile, name))]
  const statusResult = targets.some(target => target.backend === 'tailscale')
    ? tailscaleStatus({ signal }).then(status => ({ status }), error => ({ error }))
    : Promise.resolve({})
  // Deduplicate per request only: sharing raw ssh -G output (not per-target
  // verdicts) keeps allow_root and error messages specific to each target.
  const keyOf = target => JSON.stringify([target.ssh, target.port ?? null])
  const identities = new Map()
  const controls = new Map()
  const identityFor = (target) => {
    const key = keyOf(target)
    if (!identities.has(key)) identities.set(key, resolveSshIdentity(target, { signal }))
    return identities.get(key)
  }
  const controlFor = (endpoint) => {
    const key = keyOf(endpoint)
    if (!controls.has(key)) controls.set(key, sshControl(endpoint, 'check', 10_000, { fresh: true, signal }))
    return controls.get(key)
  }
  const results = new Array(targets.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      if (signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
      const index = next++
      if (index >= targets.length) return
      const target = targets[index]
      let endpoint
      let tailscale
      let endpointError
      let resolved
      if (target.backend === 'openssh') {
        try {
          const identity = await identityFor(target)
          if (signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
          endpoint = verifyOpenSshIdentity(target, identity)
          resolved = {
            host: endpoint.resolved_host, user: endpoint.remote_user,
            port: endpoint.resolved_port, root_mode: endpoint.root_mode,
          }
        } catch (error) {
          if (error?.code === 'ABORTED') throw error
          // Status must agree with execution: a target refused for every other
          // tool (for example a root login with allow_root:false) is not healthy.
          endpointError = { code: error.code ?? 'SSH_CONFIG_INVALID', message: error.message }
        }
        tailscale = { required: false }
      } else {
        try {
          const discovered = await statusResult
          if (discovered.error) throw discovered.error
          endpoint = await verifyTailscaleEndpoint(target, { signal, status: discovered.status })
          tailscale = { available: true, required: true, node: endpoint.tailscale_node }
        } catch (error) {
          if (error?.code === 'ABORTED') throw error
          tailscale = { available: false, required: true, error: error.message, code: error.code ?? 'TAILSCALE_UNAVAILABLE' }
        }
      }
      const control = !endpoint
        ? { code: null, stdout: '', stderr: 'ControlMaster was not checked because endpoint verification failed' }
        : target.backend === 'openssh'
          ? await controlFor(endpoint)
          : await sshControl(endpoint, 'check', 10_000, { fresh: true, signal })
      if (control.aborted || signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
      results[index] = {
        ...publicTarget(target),
        // A client-side ControlMaster only: false is normal for an idle target.
        control_master_active: control.code === 0,
        connection_detail: (control.stderr || control.stdout).trim(),
        tailscale,
        ...(resolved ? { resolved } : {}),
        ...(endpointError ? { endpoint_error: endpointError } : {}),
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, targets.length) }, worker))
  if (signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
  return { targets: results }
}

export async function discoverTargets(storeFile, signal) {
  try {
    const [configured, discovered] = await Promise.all([
      configuredTargets(storeFile),
      discoverTailscale({ signal }),
    ])
    if (signal?.aborted) throw new ToolError('ABORTED', 'aborted', { retrySafe: true })
    return {
      ...discovered,
      configured_targets: configured.map(publicTarget),
      store_file: storeFile,
    }
  } catch (error) {
    if (error instanceof ToolError) throw error
    throw new ToolError('TAILSCALE_UNAVAILABLE', `Cannot discover Tailscale nodes: ${error.message}. Install and start Tailscale, then sign in.`, {
      retrySafe: true,
      cause: error,
    })
  }
}
