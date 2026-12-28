---
name: remote-ssh
description: Work on remote Linux servers, VMs, SSH hosts, and Tailscale nodes through the remote-ssh MCP. Use for remote file discovery, search, reads, edits, shell commands, builds, tests, persistent jobs, and explicitly authorized root operations.
---

# Remote SSH

Use `remote-ssh` tools for every operation on a remote workspace. Use local filesystem and shell tools only for the local workspace.

## Workflow

1. Call `ssh_targets` when the target is unknown. Use `action: "discover"` to list Tailscale nodes and `action: "status"` for diagnostics.
2. Pass the configured `target` name explicitly to every remote operation.
3. Use `ssh_glob` for filename discovery and `ssh_grep` for content search. Dependency and cache directories (`node_modules`, virtualenvs, tool caches) and hidden files are skipped by default; pass `include_ignored: true` or `include_hidden: true` only when you need them. A `path` that names a hidden file (for example `.env`) is searched regardless, because naming it is consent.
4. Use `ssh_read` before `ssh_edit`. Use `ssh_write` for complete file replacement. `has_more` is true whenever the page stops before the end of the file, so keep paging until it is false.
5. Use `ssh_bash` for builds, tests, and other non-interactive commands. `action: "run"` waits for completion up to `timeout_ms` (default 50 s). The 55 s request budget includes connection setup and may shorten a run or wait; a finished run returns the tail of its log. If the result's `read_offset` is below `next_offset`, the tail skipped bytes; page from `read_offset` before `cleanup`. `action: "start"` detaches.
6. Use `ssh_root` only when root privileges are required. Tailscale targets use the root Tailscale identity. OpenSSH targets use a direct root account, an existing `sudo -n` ticket, or a password entered once in the local terminal; each authenticated sudo call resets the in-memory cache timeout (default 2 hours). A rotated password prompts once more automatically.
7. Every command returns a persistent job. Follow `next_call` for the next read or wait. Use `ssh_job` with the same `target` and `principal`:
   - `wait` for completion (`until: "exit"`, the default) or for new output (`until: "output"`);
   - `output` with `next_offset` for pagination;
   - `kill` to terminate;
   - `cleanup` only when you intend to delete a fully read, finished job; pass `cleanup_offset` as `offset`.
8. Check both `status` and `exit_code`. `has_more: false` only describes the current output page.
9. Root is enabled unless a target sets `allow_root: false`. With `allow_root: false`, `ssh_root` returns `ROOT_DISABLED`, a target that logs in as `root@...` is refused for every tool, and `ssh_targets status` reports it as `endpoint_error`.
10. If a job reports `output_detached`, a descendant left the job session but still holds the output pipe. The job is finished and cleanable; later output was not captured. A `lost` job (worker gone, no exit status) is also cleanable once fully read, and a record abandoned before its worker started is removed by `cleanup` after a minute.

## Recovery

- For important side effects, generate a fresh UUID and pass it as `job_id` before `run` or `start`. After a lost response, query that job instead of rerunning.
- Follow the structured error's `recovery` hint when present.
- For `AUTH_REQUIRED`, open the Tailscale authorization URL and retry after completing authorization. For `SUDO_AUTH_REQUIRED`, complete the local terminal password prompt and retry.
- Re-read a file after `STALE_EDIT` or any uncertain write outcome.
- `EDIT_NO_MATCH` and `EDIT_AMBIGUOUS` changed nothing: re-read and correct `old_string`; `EDIT_TOO_LARGE`, `HARD_LINKED`, `FILE_NOT_UTF8`, and `NOT_A_FILE` are also retry-safe request errors.
- `SUDO_TICKET_UNAVAILABLE` means the host accepted the password but cannot keep a sudo ticket; configure a NOPASSWD rule for the helper or run root commands another way.
- On `SSH_TIMEOUT`, use `details.phase` for diagnostics. A first `JOB_NOT_FOUND` can precede admission. Verify remote state before repeating side effects.
