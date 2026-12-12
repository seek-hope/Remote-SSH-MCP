#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createServer } from './server.js'
import { clearAllSudoPasswords } from './sudocache.js'
import { shutdownSsh } from './ssh.js'

try {
  const { values } = parseArgs({ options: { targets: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) {
    process.stdout.write('Usage: remote-ssh-mcp [--targets /path/to/targets.json]\n\nTransport: stdio. Targets: Tailscale SSH or OpenSSH, with optional root via Tailscale or non-interactive sudo.\nEnvironment: REMOTE_SSH_TARGETS_FILE, REMOTE_SSH_SSH_CONFIG_FILE, REMOTE_SSH_CONTROL_DIR, REMOTE_SSH_HEALTH_CACHE_MS, REMOTE_SSH_SERVER_ALIVE_INTERVAL, REMOTE_SSH_SERVER_ALIVE_COUNT_MAX, REMOTE_SSH_LOCK_TIMEOUT_MS, REMOTE_SSH_LOCK_GRACE_MS, REMOTE_SSH_LOCK_RETRY_MS, REMOTE_SSH_SUDO_CACHE_MS, REMOTE_SSH_TERMINAL (details in README.md)\n')
  } else {
    if (values.targets !== undefined && !values.targets.trim()) {
      throw new Error('--targets requires a non-empty file path')
    }
    const handle = serveStdio(() => createServer({ storeFile: values.targets }), { onerror: error => console.error('remote-ssh:', error.message) })
    let closing = false
    const close = async () => {
      if (closing) return
      closing = true
      clearAllSudoPasswords()
      await Promise.allSettled([shutdownSsh(), handle.close()])
      process.exit(0)
    }
    process.on('SIGINT', close)
    process.on('SIGTERM', close)
    process.stdin.once('end', close)
  }
} catch (error) {
  console.error('remote-ssh:', error.message)
  process.exitCode = 1
}
