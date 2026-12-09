---
name: remote-ssh
description: Work on remote Linux servers, VMs, SSH hosts, and Tailscale nodes through the remote-ssh MCP. Use for remote file discovery, search, reads, edits, shell commands, builds, tests, persistent jobs, and explicitly authorized root operations.
---

# Remote SSH

Use `remote-ssh` tools for every operation on a remote workspace. Use local filesystem and shell tools only for the local workspace.

## Workflow

1. Call `ssh_targets` when the target is unknown. Use `action: "discover"` to list Tailscale nodes and `action: "status"` for diagnostics.
2. Pass the configured `target` name explicitly to every remote operation.
3. Use `ssh_glob` for filename discovery and `ssh_grep` for content search. Dependency and cache directories (`node_modules`, virtualenvs, tool caches) are skipped by default; pass `include_ignored: true` only when you need them.
4. Use `ssh_read` before `ssh_edit`. Use `ssh_write` for complete file replacement.
5. Use `ssh_bash` for builds, tests, and other non-interactive commands. `action: "run"` waits for completion up to `timeout_ms` (default 50 s); a finished run returns the tail of its log. `action: "start"` detaches.
6. Use `ssh_root` only when root privileges are required. Tailscale targets use the root Tailscale identity. OpenSSH targets use a direct root account or a root sudo worker. When sudo needs a password, enter it once in the local terminal; the in-memory cache lasts 20 minutes.
7. Every command returns a persistent job. Use `ssh_job` with the same `target` and `principal`:
   - `wait` for completion (`until: "exit"`, the default) or for new output (`until: "output"`);
   - `output` with `next_offset` for pagination;
   - `kill` to terminate;
   - `cleanup` only after a finished job has been fully read.
8. Check both `status` and `exit_code`. `has_more: false` only describes the current output page.
9. Root is enabled unless a target sets `allow_root: false`. With `allow_root: false`, `ssh_root` returns `ROOT_DISABLED` and a target that logs in as `root@...` is refused for every tool.
10. If a job reports `output_detached`, a descendant left the job session but still holds the output pipe. The job is finished and cleanable; later output was not captured.

## Recovery

- For important side effects, generate a fresh UUID and pass it as `job_id` before `run` or `start`. After a lost response, query that job instead of rerunning.
- Follow the structured error's `recovery` hint when present.
- For `AUTH_REQUIRED`, open the Tailscale authorization URL and retry after completing authorization. For `SUDO_AUTH_REQUIRED`, complete the local terminal password prompt and retry; the credential remains cached for 20 minutes.
- Re-read a file after `STALE_EDIT` or any uncertain write outcome.
- `EDIT_NO_MATCH` and `EDIT_AMBIGUOUS` changed nothing: re-read and correct `old_string`; `EDIT_TOO_LARGE`, `HARD_LINKED`, `FILE_NOT_UTF8`, and `NOT_A_FILE` are also retry-safe request errors.
- `SUDO_TICKET_UNAVAILABLE` means the host accepted the password but cannot keep a sudo ticket; configure a NOPASSWD rule for the helper or run root commands another way.
- A timeout leaves a persistent job available for inspection. Check remote state before repeating side effects.
