import { spawn } from 'node:child_process'
import { shq } from './ssh.js'

/** Split a REMOTE_SSH_TERMINAL override into argv (quotes and escapes supported). */
function splitShellWords(s) {
  const words = []
  let cur = ''
  let quote = null
  let escaped = false
  let hasWord = false
  for (const ch of s) {
    if (escaped === 'double') {
      if (ch === '"' || ch === '\\') cur += ch
      else cur += `\\${ch}`
      escaped = false
      continue
    }
    if (escaped) {
      cur += ch
      escaped = false
      hasWord = true
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '\\' && process.platform !== 'win32') {
        escaped = 'double'
        continue
      }
      cur += ch
      continue
    }
    if (ch === '\\' && process.platform !== 'win32') {
      escaped = true
      hasWord = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasWord = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (hasWord) {
        words.push(cur)
        cur = ''
        hasWord = false
      }
      continue
    }
    cur += ch
    hasWord = true
  }
  if (escaped) throw new Error('dangling backslash')
  if (quote !== null) throw new Error('unterminated quote')
  if (hasWord) words.push(cur)
  return words
}

/** Resolve once: an unref'd child that has actually spawned. */
function spawnDetached(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { detached: true, stdio: 'ignore', env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' } })
    let timer
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.unref()
      if (error) reject(error)
      else resolve(bin)
    }
    child.once('error', finish)
    child.once('exit', (code, signal) => finish(code === 0 ? undefined : new Error(`${bin} exited with ${signal ?? `exit code ${code}`}`)))
    child.once('spawn', () => {
      // A GUI launcher often forks and exits immediately; only a spawn error
      // (or an immediate non-zero exit) proves it never opened a window. The
      // password socket remains the real proof that the terminal works.
      timer = setTimeout(() => finish(), 500)
    })
  })
}

const LINUX_TERMINALS = [
  { name: 'gnome-terminal', args: (cmd) => ['--window', '--', 'bash', '-lc', cmd] },
  { name: 'konsole', args: (cmd) => ['--separate', '-e', 'bash', '-lc', cmd] },
  { name: 'xfce4-terminal', args: (cmd) => ['--window', '-x', 'bash', '-lc', cmd] },
  { name: 'mate-terminal', args: (cmd) => ['--window', '--', 'bash', '-lc', cmd] },
  { name: 'x-terminal-emulator', args: (cmd) => ['-e', 'bash', '-lc', cmd] },
  { name: 'xterm', args: (cmd) => ['-e', 'bash', '-lc', cmd] },
  { name: 'kitty', args: (cmd) => ['bash', '-lc', cmd] },
  { name: 'alacritty', args: (cmd) => ['-e', 'bash', '-lc', cmd] },
  { name: 'wezterm', args: (cmd) => ['start', '--', 'bash', '-lc', cmd] },
  { name: 'foot', args: (cmd) => ['bash', '-lc', cmd] },
]

/**
 * Open a local terminal for the sudo password prompt. The command receives no
 * secret in argv; the password is read inside the terminal and delivered over
 * a private socket.
 * @returns {Promise<{ok: true, terminal: string} | {ok: false, error: string}>}
 */
export async function runInTerminal(command) {
  const override = process.env.REMOTE_SSH_TERMINAL
  if (override !== undefined && override.trim() !== '') {
    let parts
    try { parts = splitShellWords(override.trim()) } catch (e) {
      return { ok: false, error: `REMOTE_SSH_TERMINAL: ${e.message}` }
    }
    if (parts.length === 0) return { ok: false, error: 'REMOTE_SSH_TERMINAL is empty' }
    try {
      await spawnDetached(parts[0], [...parts.slice(1), command])
      return { ok: true, terminal: parts[0] }
    } catch (e) {
      return { ok: false, error: `REMOTE_SSH_TERMINAL "${parts[0]}" failed to spawn: ${e.code ?? e.message}` }
    }
  }

  if (process.platform === 'darwin') {
    // Force bash so the command can rely on bash's `read` (the login shell may be zsh).
    const script = `tell application "Terminal" to do script ${JSON.stringify(`bash -lc ${shq(command)}`)}`
    try {
      await spawnDetached('osascript', ['-e', script])
      return { ok: true, terminal: 'Terminal.app' }
    } catch (e) {
      return { ok: false, error: `osascript failed to spawn: ${e.code ?? e.message}` }
    }
  }

  if (process.platform === 'win32') {
    return {
      ok: false,
      error: 'automatic terminal launch is not implemented for Windows — set REMOTE_SSH_TERMINAL to a command that opens a terminal and appends the shell command',
    }
  }

  const tried = []
  for (const term of LINUX_TERMINALS) {
    try {
      await spawnDetached(term.name, term.args(command))
      return { ok: true, terminal: term.name }
    } catch (e) {
      tried.push(`${term.name} (${e.code ?? 'missing'})`)
    }
  }
  return {
    ok: false,
    error: `no terminal emulator found (tried ${tried.join(', ')}). Set REMOTE_SSH_TERMINAL, e.g. REMOTE_SSH_TERMINAL='gnome-terminal -- bash -lc'`,
  }
}
