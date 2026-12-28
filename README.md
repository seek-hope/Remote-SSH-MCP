# remote-ssh MCP

remote-ssh MCP 是一个面向 coding agent 的远程 Linux 工作区服务。v3.2 支持 **Tailscale SSH** 与 **OpenSSH** 两种目标后端，通过本机 OpenSSH 执行远端命令，并提供结构化文件、搜索、持久任务和特权执行工具。

普通命令通过 ControlMaster 复用连接。`ssh_root` 在 Tailscale 目标上使用独立的 `root@node` 身份，在 OpenSSH 目标上使用直接 root 账户，或在使用 `sudo -n` 票据成功时直接执行；需要密码时由本机终端输入一次。SSH 密码和私钥口令仍由 OpenSSH/Tailscale 处理；OpenSSH sudo 密码由本机终端安全采集，仅在本进程内存中缓存，默认空闲 2 小时后失效。

## 特性

- **九种单一职责工具**：目标发现、文件名搜索、内容搜索、读取、写入、编辑、普通命令、root 命令和任务管理。
- **agent-first 接口**：所有远程操作显式传入 `target`，统一 `snake_case` 参数、结构化结果、输出 schema 和机器可读恢复信息。
- **双连接后端**：Tailscale 提供 MagicDNS、ACL 和 check mode；OpenSSH 保留现有别名、端口、密钥和代理配置。
- **明确的特权路径**：Tailscale root 身份、直接 root SSH 账户或 sudo worker。
- **安全密码通道**：本机终端 `read -s`、私有 Unix socket、2 小时滑动内存缓存；密码不进入工具参数、日志或磁盘。
- **可靠文本操作**：上传大小与 SHA-256 校验、原子替换、并发编辑检测和准确分页。
- **持久任务**：普通与 root 命令使用同一任务协议，支持输出分页、等待、终止和清理。
- **随包 skill**：`skills/remote-ssh/SKILL.md` 为 coding agent 提供工具选择和恢复流程。

## 运行要求

### 本机

- Node.js 22、24 或 26
- OpenSSH 6.8 或更高版本
- 使用 Tailscale 后端时，本机需安装并登录 Tailscale，`tailscale status --json` 可用
- Linux 或 macOS；Windows 需在 WSL 中运行

### 远端

- Linux
- Tailscale 后端要求远端运行 Tailscale、启用 Tailscale SSH 且策略允许访问；OpenSSH 后端复用现有 sshd 配置
- bash、POSIX `sh`、Python 3.9+、`base64` 和标准 POSIX/GNU 工具
- 任务管理依赖 Linux `/proc`

## 一次性 Tailscale 配置

在远端启用 Tailscale SSH：

```sh
tailscale set --ssh
```

该操作会接管来自 tailnet、发往目标 Tailscale IP 端口 22 的 SSH 流量，现有此类连接可能中断，应在可维护的时间执行。非 Tailscale 网络中的既有 sshd 配置不会被修改。

个人开发设备可采用以下策略。生产或共享设备应把 `src`、`dst` 和 `users` 限定到明确的用户组、设备标签和远端账户。

```json
"ssh": [
  {
    "action": "accept",
    "src": ["autogroup:member"],
    "dst": ["autogroup:self"],
    "users": ["autogroup:nonroot"]
  },
  {
    "action": "check",
    "checkPeriod": "always",
    "src": ["autogroup:member"],
    "dst": ["autogroup:self"],
    "users": ["root"]
  }
]
```

同时配置允许源到目标通信的网络 `grants` 或 ACL。`checkPeriod: "always"` 适合显式、低频的 root 操作；高频自动化应为 root 选择适当的检查周期，或禁用 root 能力。

先验证：

```sh
ssh developer@gpu.example.ts.net
```

Tailscale 负责分发 SSH 主机密钥。本服务始终启用 `StrictHostKeyChecking=yes`，不要通过关闭主机密钥校验绕过错误。

## 安装

```sh
cd remote-ssh
npm ci
node src/cli.js --help
```

MCP 客户端配置：

```json
{
  "mcpServers": {
    "remote-ssh": {
      "command": "node",
      "args": ["/absolute/path/to/remote-ssh/src/cli.js"]
    }
  }
}
```

支持 skills 的客户端可安装仓库中的 `skills/remote-ssh`。服务自身的 `instructions` 和工具描述也包含相同的核心选择规则。

## 目标配置

默认文件为 `~/.config/remote-ssh/targets.json`，可通过 `--targets` 或 `REMOTE_SSH_TARGETS_FILE` 指定。运行期间只读，不提供通过 MCP 添加、修改或删除目标的操作。

```json
[
  {
    "name": "gpu",
    "backend": "tailscale",
    "node": "gpu.example.ts.net",
    "user": "developer",
    "workdir": "/home/developer/project",
    "allow_root": true
  },
  {
    "name": "build",
    "backend": "openssh",
    "ssh": "build-alias",
    "workdir": "/home/developer/project",
    "allow_root": true
  }
]
```

- `name`：目标的稳定名称。所有远程工具都必须显式传入该名称。
- `backend`：必填，`tailscale` 或 `openssh`。
- `node`：Tailscale 后端的 MagicDNS 短名、完整 `ts.net` 名称或 Tailscale IP。每次操作都会先验证在线 tailnet 节点，再绑定规范 DNS/IP、端口 22 并禁用代理。
- `user`：Tailscale 后端的远端非 root Linux 账户。
- `ssh`：OpenSSH 后端的 `~/.ssh/config` 别名或 `user@host`，保留其密钥、端口和代理配置；可用可选 `port` 覆盖端口。
- `workdir`：远端绝对工作目录，不是文件系统沙箱。
- `allow_root`：是否向 MCP 暴露 root 执行，默认 `true`。Tailscale 由 SSH 策略授权；OpenSSH 由直接 root 账户或 sudo 规则授权。显式设为 `false` 后，`ssh_root` 返回 `ROOT_DISABLED`；OpenSSH 目标如果 `ssh`/`User` 解析为 `root` 登录，此时整个目标都会被拒绝，不会让普通工具隐式获得 root。

`ssh_targets` 的工作方式：

```json
{}
```

```json
{"action":"discover"}
```

```json
{"action":"status","target":"gpu"}
```

同一次 `status` 查询内，SSH 别名与端口配置相同的 OpenSSH 目标共享身份解析和连接复用检查，各自执行 `allow_root` 校验。下次查询重新检查。

`list` 仅读取本地配置；`discover` 列出 tailnet 节点，不会自动添加目标；`status` 报告 `control_master_active`（本机是否已有可复用的 ControlMaster；空闲主机的 `false` 是正常状态），并对 OpenSSH 目标执行与其它工具相同的 `ssh -G` 解析与 root 登录门禁，返回 `resolved`（解析后的 host/user/port/root_mode）或 `endpoint_error`。这样被拒绝的目标不会在 status 里显示为健康；Tailscale 目标还报告 tailnet 状态，OpenSSH 目标不需要 Tailscale。

## 工具

| 工具 | 用途 |
| --- | --- |
| `ssh_targets` | `list` / `discover` / `status` |
| `ssh_glob` | 按 glob 查找远端文件 |
| `ssh_grep` | 用正则或字面量搜索远端 UTF-8 内容 |
| `ssh_read` | 分页读取远端文本 |
| `ssh_write` | 创建或完整覆盖远端文本 |
| `ssh_edit` | 字面量替换并检测并发修改 |
| `ssh_bash` | 以目标普通身份运行或启动命令 |
| `ssh_root` | 通过 Tailscale root 身份、直接 root 账户或 sudo worker 执行 |
| `ssh_job` | `output` / `wait` / `kill` / `cleanup` |

除 `ssh_targets` 外，所有工具都要求 `target`。`ssh_job` 还接受 `principal: "user" | "root"`，默认 `user`；必须与创建任务的命令身份一致。

### 搜索

`ssh_glob` 使用 Python glob 语法，`**` 表示递归。模式必须相对于 `path`，默认目录为目标 `workdir`：

```json
{"target":"gpu","pattern":"src/**/*.js","head_limit":200}
```

`ssh_grep` 默认使用 POSIX Extended Regular Expression。`fixed_strings: true` 切换为字面量，`glob` 限制候选文件：

```json
{"target":"gpu","path":"src","pattern":"connect\\(","glob":"*.js","head_limit":100}
```

两个搜索工具默认跳过隐藏路径，以及依赖和缓存目录（`node_modules`、`bower_components`、`__pycache__`、`site-packages`、`.venv`、`venv`、`.tox`、`.gradle`、`.next`、`target` 等，以及带 `pyvenv.cfg` 或 `CACHEDIR.TAG` 的目录）。需要搜索这些目录时传入 `include_ignored: true`。显式把 `path` 指向一个隐藏文件时（例如 `.env`）会照常搜索，因为点名文件即视为同意。文件名含 `:` 或换行时不会进入 `grep` 批次（其输出按位置解析），改由进程内匹配器处理，不会静默漏报。搜索通过 `max_files`、`timeout_ms` 和 4 MiB 序列化结果预算限制远端工作；`ssh_grep` 还跳过二进制、非法 UTF-8 和超过 `max_file_bytes` 的文件，正则由无 shell 的 `grep -E` 批量执行，一个批次只启动一次 grep，路径参数另按 64 KiB 分批以避开 `execve` 的 argv 上限。`truncated` 表示匹配数或结果字节预算达到上限，`scan_truncated` 表示候选文件数达到上限，`timed_out` 表示远端 deadline 到期，`result_bytes` 记录实际结构化结果大小。行号与 `ssh_read` 一致。`grep` 的运行时失败（例如 `E2BIG`、文件消失）返回 `SEARCH_FAILED`，只有模式本身非法才返回 `REGEX_INVALID`。

### 读取与编辑

```json
{"target":"gpu","file_path":"README.md","offset":1,"limit":200}
```

`ssh_read` 的结构化结果包含原始 `content`、`next_offset`、`total_lines`、`byte_limited` 和 `has_more`；文本内容带准确行号。`has_more` 由「本页是否已到文件末尾」决定，偏移落在中间时为 `true`，只有读到最后一个完整页才为 `false`。默认读取 500 行、128 KiB，最多 2000 行、1 MiB。

`ssh_write` 使用原始 stdin 上传，远端校验字节数与 SHA-256 后在同目录原子替换。新文件权限为 `0600`，已有文件保留普通权限位和可读取的扩展元数据，并清除 setuid/setgid 与提权能力。符号链接写入真实目标，硬链接和非普通文件会被拒绝。

`ssh_edit` 默认要求 `old_string` 具有唯一匹配起点：

```json
{"target":"gpu","file_path":"src/config.js","old_string":"debug: false","new_string":"debug: true"}
```

写回前核对 inode、mtime、ctime 和大小。并发变化返回 `STALE_EDIT`，应重新 `ssh_read`。该检查不是跨进程文件锁。

### 普通与 root 命令

```json
{"target":"gpu","command":"npm test","timeout_ms":120000}
```

`action` 为 `run`（默认）或 `start`：

- `run` 的前台等待上限为 `timeout_ms`（默认 50000）。`ssh_bash`、`ssh_root` 和 `ssh_job` 每次调用共用 55 秒的请求预算，包含连接准备、认证、启动、等待和回传；即使指定更大的 `timeout_ms` 也可能提前返回 `running`。任务继续执行，使用 `ssh_job wait` 续查。任务结束时同一次 helper 请求默认返回日志末尾 `limit` 字节（失败诊断通常在末尾）；`tail: false` 返回开头。若剩余未读内容不超过 `limit`，末尾页从连续读取位置开始，因此仍可直接 `cleanup`；内容更多时返回最后 `limit` 字节并附带 `read_offset`，表示中间有未读区间，需从该偏移继续分页。
- `start` 立即返回。
- 两者都返回 `job_id`、`principal`、`root_mode`、`status`、`exit_code`、`output`、`next_offset`、`read_offset` 和 `has_more`。
- `stdin` 是可选 UTF-8 文本，最大 4 MiB；命令不提供交互式 TTY。
- 对重要副作用，调用前生成全新 UUID 并传入 `job_id`，响应丢失后先查询该任务。

root 命令只需要把工具换成 `ssh_root`：

```json
{"target":"gpu","command":"apt-get update"}
```

Tailscale root 连接不复用 ControlMaster，额外认证返回 `AUTH_REQUIRED` 和授权 URL。

OpenSSH 先通过 `ssh -G` 解析账户：直接 root 账户无需 sudo；其他账户在同一个远端 shell 中先尝试现有 sudo 票据，认证不足时用缓存的密码执行 `sudo -S -p '' -v`，成功后通过 `sudo -n -H -- python3 ...` 启动 root 任务 helper 和 worker。这样工作目录、进程组终止和初始化清理都由同一特权身份处理。

首次认证会在运行 MCP 的本机打开终端，用不回显的 `read -s` 读取一次密码，经 `0700` 私有 Unix socket 交给 MCP 进程。密码仅保留在内存和 SSH/sudo stdin 中，验证通过后默认缓存 2 小时。每次 `ssh_root` 或 `ssh_job`（`principal: "root"`）通过 sudo 启动 helper，都会将对应缓存的有效期重置为 2 小时，包括使用已有 sudo 票据的情况。普通 SSH 操作和认证失败不会续期。认证失败不会创建任务，错误密码会立即失效。远端密码在缓存有效期内被修改时，该次调用会在缓存凭据被拒绝后自动丢弃并重新提示一次，不需要用户手动重试；票据在预检与执行之间失效（并发 `sudo -k`、极短 `timestamp_timeout`）按认证请求处理并自动重试一次，命令尚未启动，因此不会误报为传输失败。无图形环境时需设置 `REMOTE_SSH_TERMINAL` 为可打开的终端命令，例如 `x-terminal-emulator -- bash -lc`。

### 任务管理

等待新输出或完成：

```json
{"target":"gpu","principal":"user","action":"wait","job_id":"<uuid>","offset":0,"timeout_ms":50000}
```

读取下一页：

```json
{"target":"gpu","principal":"user","action":"output","job_id":"<uuid>","offset":32768,"limit":16384}
```

有待续读的输出或任务仍在运行时，结构化结果提供 `next_call`。将 `next_call.arguments` 直接传给 `ssh_job` 即可继续读取或等待；即使尾页显示 `has_more: false`，仍可能需要回到未读区间。运行中日志末尾的残缺 UTF-8 字符会保留到下次读取；任务结束或 worker 已丢失时，末尾残缺字节按替换字符显示，偏移量按原始字节数推进。任务结束且日志已连续读完时，结果改为提供 `cleanup_offset`（可能为 0）。需要删除任务记录时，将该值作为 `cleanup` 的 `offset`。

`wait` 默认等到任务结束（`until: "exit"`）；`until: "output"` 在出现新输出时立即返回，适合连续跟踪日志。它在等待期间不持有全局任务预算锁，其他任务仍可启动、读取或清理。`has_more: false` 只表示当前没有更多输出；必须同时检查 `status` 和 `exit_code`。

`kill` 向任务进程组、同一会话成员以及仍持有任务输出管道的进程发送 TERM，随后按既有协议升级 KILL。若命令用 `setsid` 等方式让后代脱离会话并继续持有输出管道，任务会在宽限期后标记 `output_detached` 并结束，日志不再增长；`kill` 仍会尝试终止该后代。服务端记录连续读取高水位 `read_offset`；跳读不会推进该进度，越过 EOF 的 offset 会报错。`cleanup` 要求显式传入最终 `offset`，且任务必须结束并从 `read_offset` 连续读至日志末尾；运行中、跳过未读内容或仍有未读输出时拒绝删除，拒绝消息会给出应从哪个偏移继续读。worker 已消失的 `lost` 任务不会再写入日志，完整读取后允许清理，并在结果中附带警告，避免一条丢失记录永久占用全局预算。只有 `reservation.json`、没有 `state.json` 的记录（helper 在启动 worker 前退出）在 60 秒宽限期后由 `cleanup` 删除，下一次启动任务时也会自动回收：

```json
{"target":"gpu","principal":"user","action":"cleanup","job_id":"<uuid>","offset":32768}
```

任务记录默认位于各 SSH 用户的 `~/.cache/remote-ssh/jobs/<uuid>/`，普通与 root 任务自然隔离。单任务日志默认上限 16 MiB，总预留 256 MiB，完成任务默认保留 30 天。远端 helper 为准入核算设置 12 秒期限，创建任务记录和启动 worker 另有最多 10 秒，两段都受本次请求剩余时间限制。预算锁和单任务读取进度锁各最多等待 2 秒。等待单任务锁、同步读取进度及等待终止期间均释放全局预算锁。

`.budget` 最多缓存 5 分钟的已完成日志大小合计。启动、正常清理和撤销启动失败的预留时增量更新缓存，每次启动仍会核算未完成任务的预留。缓存过期、保留策略变更或任务目录在协议外增删时，helper 分批重新核算，每批最多 64 条记录，最多用 16 个线程并行读取元数据。额度统计和过期记录删除由持锁线程串行完成。

**超时恢复**：对有副作用的命令，调用前生成 UUID 并传入 `job_id`。收到 `JOB_LOCK_TIMEOUT`、`JOB_ADMISSION_TIMEOUT` 或 `REQUEST_DEADLINE` 时检查 `retry_safe`。SSH 超时后，`SSH_TIMEOUT` 的 `details.phase` 标记最后观察到的阶段；服务在 30 秒内绕开可疑复用连接，随后通过远端探测才恢复复用。客户端取消或丢失响应时，使用原 UUID、目标和身份查询 `ssh_job`。首次查询返回 `JOB_NOT_FOUND` 时仍需核实远端状态，避免以新 UUID 重复执行。

## 结构化结果与错误

成功结果包含文本摘要和 `structuredContent`：

```json
{
  "ok": true,
  "target": "gpu",
  "principal": "user",
  "job_id": "<uuid>",
  "status": "completed",
  "exit_code": 0,
  "output": "...",
  "next_offset": 42,
  "has_more": false
}
```

错误结果使用 `isError: true`，并提供：

```json
{
  "ok": false,
  "error": {
    "code": "TARGET_NOT_FOUND",
    "message": "...",
    "retry_safe": true,
    "recovery": {
      "tool": "ssh_targets",
      "arguments": {"action":"list"}
    }
  }
}
```

远端 helper 用结构化错误行报告失败（稳定 `code`、消息、是否已生效），服务据此分类，`details.remote_code` 保留原始代码。常见错误包括 `INVALID_ARGUMENTS`、`TARGET_NOT_FOUND`、`ROOT_DISABLED`、`AUTH_REQUIRED`、`ACL_DENIED`、`TAILSCALE_OFFLINE`、`TAILSCALE_NODE_OFFLINE`、`TAILSCALE_NODE_AMBIGUOUS`、`HOST_KEY_VERIFICATION_FAILED`、`REMOTE_PLATFORM_UNSUPPORTED`、`SUDO_AUTH_REQUIRED`、`SUDO_DENIED`、`SUDO_TICKET_UNAVAILABLE`、`FILE_NOT_FOUND`、`FILE_NOT_UTF8`、`NOT_A_FILE`、`EDIT_NO_MATCH`、`EDIT_AMBIGUOUS`、`EDIT_TOO_LARGE`、`HARD_LINKED`、`STALE_EDIT`、`EDIT_OUTCOME_UNKNOWN`、`PATH_NOT_FOUND`、`NOT_A_DIRECTORY`、`REGEX_INVALID`、`JOB_EXISTS`、`JOB_NOT_FOUND`、`JOB_BUDGET_EXHAUSTED`、`JOB_STATE_UNAVAILABLE`、`JOB_NOT_CLEANABLE`、`SEARCH_FAILED` 和 `WORKDIR_INVALID`。

`retry_safe` 只在服务能确定操作尚未执行或操作只读时为 `true`。写回、任务启动或传输结果不确定时，先读取文件或查询任务。

## 并发与安全

- 普通用户 ControlMaster 默认保留 12 小时，多进程连接预热使用跨进程锁去重。预热用 `ssh -G` 解析一次 ControlPath，后续检查、建立和命令都使用这同一个 socket，`ssh_config` 中的通配 `ProxyJump` 不会造成路径不一致。
- 每个任务使用 UUID 和持久日志，服务不会自动重试可能产生副作用的命令。
- `ssh_write` 的最后一次写入生效；`ssh_edit` 的并发检测不能替代文件锁或合并。
- `workdir` 只决定相对路径的默认位置，SSH 用户和 root 身份的操作权限不受该目录限制。
- Tailscale SSH 权限属于本机 Tailscale 身份。能够使用该身份的本地用户或进程也可能获得相同远端权限，因此应使用专用开发设备、非 root 账户和最小权限策略。
- root 能力会扩大 coding agent 的影响范围。`allow_root` 默认为 `true`；不需要 root 的目标应显式设为 `false`，并对 root 使用 Tailscale check mode。sudo 规则实际允许执行的是 `python3` helper，无法表达"只允许某些命令"；需要逐命令授权时应在远端用包装脚本实现。
- sudo 密码缓存默认空闲 2 小时后过期，按解析后的主机、用户和端口隔离；替换、清除、错误认证和过期都会覆盖清零。MCP 退出时清除全部缓存。密码在写入缓存前先用 `sudo -k -S -p '' -v` 验证一次：输错只产生一次失败认证，不会让每个并发调用各重试一次而触发 `pam_faillock`。验证后若主机无法保留 sudo 票据（例如 `timestamp_timeout=0`），返回 `SUDO_TICKET_UNAVAILABLE`，不创建任务。启动 helper 时使用 `sudo -n -H`，任务目录归属 root；sudo 不接受 `-H` 与 `-v` 组合，因此票据检查不带 `-H`。
- ACL 与 Tailscale 配置的变更属于管理操作，由用户在本机或 tailnet 管理控制台完成，MCP 不自动修改它们。

## 环境变量

| 变量 | 默认值 / 用途 |
| --- | --- |
| `REMOTE_SSH_TARGETS_FILE` | `~/.config/remote-ssh/targets.json`；`--targets` 优先 |
| `REMOTE_SSH_SSH_CONFIG_FILE` | 可选隔离 OpenSSH 客户端配置 |
| `REMOTE_SSH_CONTROL_DIR` | `~/.cache/remote-ssh/control-v3`，权限 `0700`；与旧版本连接隔离。展开后的 socket 路径必须小于 108 字节（macOS 104），否则连接前即报错，因为 OpenSSH 对过长的 `ControlPath` 直接 fatal |
| `REMOTE_SSH_HEALTH_CACHE_MS` | 普通连接健康提示，默认 `30000`，范围 0–60000 |
| `REMOTE_SSH_SERVER_ALIVE_INTERVAL` | `30` 秒；`0` 禁用 |
| `REMOTE_SSH_SERVER_ALIVE_COUNT_MAX` | `3` |
| `REMOTE_SSH_LOCK_TIMEOUT_MS` | 连接预热锁等待，默认 `150000` |
| `REMOTE_SSH_LOCK_GRACE_MS` | 锁恢复宽限，默认 `5000` |
| `REMOTE_SSH_LOCK_RETRY_MS` | 锁重试间隔，默认 `50` |
| `REMOTE_SSH_SUDO_CACHE_MS` | sudo 密码缓存的空闲超时，默认 `7200000`（2 小时）；`0` 禁用缓存 |
| `REMOTE_SSH_TERMINAL` | 可选终端启动命令，用于 sudo 密码输入；默认自动检测本机终端 |
| `REMOTE_SSH_JOB_DIR` | 远端任务目录，默认 `~/.cache/remote-ssh/jobs` |
| `REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES` | 单任务日志上限，默认 `16777216` |
| `REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES` | 总日志预留，默认 `268435456` |
| `REMOTE_SSH_JOB_RETENTION_DAYS` | 已完成任务保留天数，默认 `30`；`0` 禁用年龄回收 |

远端 `REMOTE_SSH_JOB_*` 变量由远端非交互环境提供。MCP 进程中的同名变量不会自动经 SSH 转发。

## 测试与性能

```sh
npm test
npm run bench
npm run verify
npm audit --omit=dev
```

当前兼容性矩阵使用 Node.js 22.23.5、24.23.0、26.14.0 与 MCP SDK 2.5.0 运行完整测试。

测试覆盖九工具注册、结构化输出、目标解析、Tailscale 故障与节点名歧义、root 身份与 root 登录门禁、sudo 密码通道（验证后才缓存、无票据诊断）与滑动续期、搜索边界与依赖目录剪枝、真实文件操作、任务生命周期（含脱离会话的后代）、前台等待语义、取消、并发与真实回环 OpenSSH。Tailscale 测试使用可控的 `tailscale status --json` 和 SSH fixture；实际 tailnet 的 ACL、check mode、MagicDNS 与断链恢复仍应在部署前做双节点验证。

`npm run bench` 使用本地 fake SSH，报告元数据、结果大小、SSH 进程数和辅助脚本上传量，不代表真实网络延迟。

`npm run verify` 需要 Java 11+ 与 `tla2tools.jar`：

```sh
TLA2TOOLS_JAR=/path/to/tla2tools.jar npm run verify
```

形式化模型保留连接锁和任务生命周期的不变量检查；无交互连接预热与取消隔离由测试覆盖，详见 [`formal/README.md`](formal/README.md)。

## 许可证

[MIT](LICENSE)
