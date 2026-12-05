# remote-ssh MCP

remote-ssh MCP 是基于 OpenSSH 的 Model Context Protocol（MCP）服务，通过 stdio 提供远端 Linux 主机的文件读写、内容检索、命令执行和任务管理功能，方便 MCP 客户端直接把远端主机当成工作区使用。

服务不依赖预装远端 agent：前台操作由每次本机 `ssh` 调用完成，连接复用与认证由本机 OpenSSH 处理；每条 bash 命令会在远端启动一次性 worker 进程，任务结束或清理后退出。SSH 密码与私钥口令仅在新开的终端窗口中输入，既不经过 MCP 参数，也不写入配置文件。sudo 密码同样在终端中输入，随后只在 MCP 进程内存中保留有限时间（默认 20 分钟），用于避免重复提示。

## 主要特性

- **多目标**：支持配置多个 SSH 目标；工作区与任务工具通过 `target` 选择主机。只有一个目标或设置了 `REMOTE_SSH_DEFAULT_TARGET` 时可省略 `target`，多个目标时必须显式指定；不存在会被调用悄悄改变的全局“当前主机”。
- **精简的完整执行接口**：提供 `ssh_target`、`read`、`write`、`edit`、`bash`、`sudo` 六个工具。bash 可执行 SSH 用户权限范围内的任意命令，包括 find、grep、git 与 sudo；文件工具是安全文本捷径。
- **连接复用**：默认复用 OpenSSH ControlMaster 连接，认证一次后可在连接保留期内复用。
- **远端免安装**：远端只需标准 Linux 环境，无需部署任何服务组件。
- **后台任务持久化**：前后台任务都有持久日志，MCP 进程重启后仍可查询与管理；默认单任务 16 MiB、总预留 256 MiB，已完成任务默认保留 30 天，之后在下次启动任务时自动回收。超限明确终止，不静默丢弃正在使用或较新的日志。
- **可提权执行**：`sudo` 工具以 root 运行单条命令；优先使用免密 sudo 或远端票据，否则在本机新终端输入一次密码，并在内存中缓存 20 分钟（可配置），不会反复弹窗，也不会把密码写入磁盘、日志或工具参数。

## 架构

```mermaid
flowchart TB
    Client["MCP 客户端"]
    User["用户"]

    subgraph Local["本机"]
        CLI["cli.js · stdio 入口"]
        Server["server.js · 注册 6 个工具<br/>参数校验、target 路由（唯一/默认目标可省略）、错误与取消处理"]
        Manage["manage.js · 目标管理与连接准备"]
        Store["store.js / lock.js / target.js<br/>配置校验、原子保存、跨进程锁"]
        Targets[("targets.json · 目标配置")]
        Tools["tools/files.js · read / write / edit<br/>tools/bash.js · bash 与任务操作<br/>tools/sudo.js · sudo"]
        SSH["ssh.js · 调用本机 OpenSSH<br/>连接预热、命令执行、超时与输出处理"]
        SudoCache[("sudocache.js · sudo 密码缓存<br/>sudo.js 经本机 socket 接收")]
        Terminal["新终端窗口 · 标准 ssh / sudo 认证"]
        Master["ControlMaster · 本地 socket / 连接复用"]

        CLI --> Server
        Server --> Manage
        Manage --> Store
        Store <--> Targets
        Server --> Tools
        Manage --> SSH
        Tools --> SSH
        SSH -. "需要交互认证时打开" .-> Terminal
        Terminal -. "sudo 密码（sudo.js 的本机 Unix socket）" .-> SudoCache
        SudoCache -. "sudo -S stdin" .-> SSH
        Terminal -->|认证后建立连接| Master
        SSH <-->|默认复用| Master
    end

    subgraph Remote["远端 Linux 主机"]
        SSHD["SSH 服务"]
        Commands["bash / Python 3 / GNU 工具"]
        Files[("远端文件与工作目录")]
        Jobs["jobs.py · 经 SSH 传入 Python 执行<br/>启动、查询、终止任务进程组"]
        Logs[("~/.cache/remote-ssh/jobs/UUID/<br/>任务状态、退出码与输出")]

        SSHD --> Commands
        Commands --> Files
        Commands --> Jobs
        Jobs --> Logs
    end

    Client <-->|MCP 请求与结果 / stdio| CLI
    User -->|直接输入密码或私钥口令| Terminal
    SSH <-->|SSH 命令与结果| SSHD
```

MCP 客户端通过 stdio 调用 `cli.js`。`server.js` 注册工具、校验参数并按 `target` 路由；`manage.js` 负责目标管理与连接准备；`store.js`、`lock.js` 与 `target.js` 负责配置校验、原子保存与跨进程互斥；`tools/` 生成远端命令；`ssh.js` 调用本机 OpenSSH。远端由 SSH 服务、bash、Python 3 与 GNU 工具执行命令，bash 前后台任务由 `jobs.py` 管理。

普通工具先解析目标并准备连接，再执行远端操作。SSH 密码与私钥口令只交给终端中的 OpenSSH，不经过 MCP。sudo 密码由终端经 `src/sudo.js` 的本机 Unix socket 交给服务，并存入 `sudocache.js`，只在进程内存中保留到缓存到期（默认 20 分钟），不会写入文件、日志、工具结果或 argv。默认启用连接复用；`controlPersist: 0` 时每次调用建立独立连接，仅支持免交互认证。任务记录与日志保存在远端，独立于本机 MCP 进程的生命周期。

## 运行要求

### 本机

- Node.js 22、24 或 26
- OpenSSH 6.8 或更高版本（`ssh -G`；共享 ControlMaster 使用 `ControlPath %C`）
- 用于交互式认证的图形会话（无图形会话时需配置免交互认证）
- 本机 `bash`（终端认证命令与 sudo 密码提示脚本使用；macOS 自带的 3.2 即可）
- Linux 桌面或 macOS；Windows 需在 WSL 中运行，并配置可用的终端启动命令

### 远端

- Linux
- bash 与 POSIX `sh`
- Python 3.9 或更高版本
- `base64` 与标准 POSIX/GNU 工具；搜索、构建等命令由 bash 按任务需要自行调用，不再依赖专用 grep 管道
- 任务管理依赖 Linux `/proc`
- `sudo` 工具要求远端允许无 tty 执行 sudo（sudoers 未启用 `requiretty`）；密码路径要求 `timestamp_timeout` 非 0，免密路径要求 `NOPASSWD` 覆盖 `sudo -n -v` 与包装命令 `bash`（通常是 `NOPASSWD: ALL`）

### 兼容性说明

本服务使用 SSH 的非交互命令通道。远端账户必须允许执行命令，并能够访问 `sh`、`base64` 与目标目录。仅支持 SFTP、仅允许交互式 TTY，或强制菜单/受限命令的账户不能用作通用远程工作区；服务不会绕过服务端的权限限制。原生 Windows 与 macOS 远端不在支持范围内。

## 安装

```sh
cd remote-ssh
npm ci
node src/cli.js --help
```

服务没有构建步骤。运行期间，stdout 仅用于 MCP 协议，日志与错误输出到 stderr。

在支持 stdio 的 MCP 客户端中，将启动命令设为 `node`，参数设为 `src/cli.js` 的绝对路径：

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

使用自定义配置文件时，追加 `--targets /absolute/path/to/targets.json`。SDK 接入方式参见[官方 stdio 文档](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/get-started/first-server.md)。

## 核心概念

### 目标与 root

目标（target）是一条命名的 SSH 连接配置。工作区与任务工具通过 `target` 字段选择目标；相对路径基于该目标的 `root` 解析，绝对路径直接指向远端。`root` 是默认工作目录，不是访问沙箱；命令以 SSH 账户的权限执行。

`target` 在以下两种情况下可以省略：配置中只有一个目标，或环境变量 `REMOTE_SSH_DEFAULT_TARGET` 指定了现有目标。多个目标且未设置默认目标时，省略 `target` 会报错并列出可用目标，不会猜测或沿用上一次调用；显式传入的 `target` 始终优先。目标管理操作（`update`、`remove`、`connect`、`disconnect`、`status`）仍然必须显式指定目标。

### 目标配置

默认配置文件为 `~/.config/remote-ssh/targets.json`，文件不存在时目标列表为空。配置可手工编辑，也可通过 `ssh_target` 工具维护。服务在每次调用时重新读取配置；文件损坏时会报错，并保持原文件不变。配置文件必须是普通文件且不超过 8 MiB；FIFO、设备、目录或更大的文件会被拒绝读取（`O_NONBLOCK`），保存超过上限会报错且不改动原文件，过大文件需手工编辑或删除。写入采用临时文件加原子替换，并受跨进程锁保护，文件权限为 `0600`。配置路径可以是符号链接，保存和锁会作用于其真实目标而保留链接；指向缺失目标的悬空链接会明确报错，不会被当成空配置或被普通文件替换。配置严格接受以下五个字段：

```json
[
  {
    "name": "gpu",
    "ssh": "user@gpu.example.com",
    "port": 22,
    "root": "/home/user/project",
    "controlPersist": 43200
  }
]
```

- `name`（可选）：目标名称，必须唯一；省略时使用规范化后的 SSH 目标。
- `ssh`（必填）：`~/.ssh/config` 中的别名或 `user@host`。支持 `user@host:2222` 与 `user@[::1]:2222`；裸 IPv6 地址的端口用 `port` 指定。该字段不接受整条 shell 命令，也不接受密码。
- `port`（可选）：SSH 端口覆盖；`port: null` 会清除它。更新时重复传入相同的 `ssh` 不会丢弃已有端口；改变 `ssh` 且未显式提供端口时，旧端口覆盖会被清除，避免把旧主机的端口带到新别名。若同一次更新中 `ssh` 自带内联端口而 `port` 为 `null`，以内联端口为准。
- `root`（必填）：远端绝对路径，不接受 NUL、`..` 路径段或不成对的 UTF-16 代理项（`name` 同样不接受后者）。未指定 `create: true` 时，`add`/`update` 要求 root 已存在、是目录且可搜索/执行；`create: true` 仅创建缺失的组件（权限 `0700`），不会修复已存在但不可搜索的目录。
- `controlPersist`（可选）：连接复用保留时间，单位为秒，默认 43200（12 小时），上限 31536000；`0` 或 `null` 禁用连接复用。

### 连接复用

服务使用 OpenSSH 的 ControlMaster 与 ControlPersist 复用连接。同一 SSH 目的地（包括指向同一连接的不同别名）共享一条连接与一次认证结果，连接默认保留 12 小时。

连接复用沿用本机 OpenSSH 配置，包括 `Host` 别名、`HostName`、`User`、端口、`IdentityFile`、证书、`IdentityAgent`、`ProxyJump`、`ProxyCommand` 与认证方式。若日常使用 `ssh -i ... -J ... -p ...` 登录，应将这些参数写入 `~/.ssh/config` 的独立别名，再将该别名作为目标的 `ssh` 字段。需要隔离配置时，可设置 `REMOTE_SSH_SSH_CONFIG_FILE`，让命令通道、控制检查与认证终端统一使用指定的客户端配置文件；未设置时不改变 OpenSSH 默认查找规则。修改客户端配置不会刷新已有 ControlMaster，应显式 `disconnect` 后重新连接。

进程异常退出可能留下无人监听的 ControlPath Unix socket，导致 `ControlMaster=auto` 禁用连接复用。服务会在该目标的跨进程预热锁内重新执行 `ssh -O check`；仅当 OpenSSH 明确报告 socket 连接被拒绝或不存在、且路径仍是 Unix socket 时才移除它并重连。控制检查固定使用 `LC_ALL=C`，避免用户区域设置影响本地诊断。健康检查超时、权限问题等不确定状态不会触发清理；普通文件或符号链接占用路径时会明确报错并要求人工检查，不会跟随或删除它。

命令通道与终端认证连接使用相同的服务端保活策略（默认 `ServerAliveInterval=30`、`ServerAliveCountMax=3`），可用 `REMOTE_SSH_SERVER_ALIVE_INTERVAL` 与 `REMOTE_SSH_SERVER_ALIVE_COUNT_MAX` 调整；经过跳板机或 NAT 时保持一致，避免两种认证路径出现不同的断链表现。保活只能发现失联，不能证明远端命令健康，因此失败的、可能有副作用的命令仍不自动重试。

已验证健康的 ControlMaster 在本进程内保留 30 秒健康提示（`REMOTE_SSH_HEALTH_CACHE_MS`，可设为 `0` 关闭，最大 60000）。这期间普通工具调用省去重复的 `ssh -O check` 进程；并发的正常命令调用会保留该提示，仅在 TTL 到期、传输失败/超时/取消或 `disconnect` 后才失效并重新验证。该提示不替代真实命令通道，也不会重放失败命令；多 MCP 进程之间不共享提示。显式 `ssh_target status` 总是执行实时检查，不受提示影响。

MCP 命令通道会关闭 `RemoteCommand`、TTY、`StdinNull` 与自动后台化，清除端口转发，并禁用 agent/X11 转发与本地命令（`ForwardAgent`、`ForwardX11`、`ForwardX11Trusted`、`PermitLocalCommand`），同时保留 `ProxyJump`、`ProxyCommand` 路由与身份配置。服务不会修改用户的 SSH 配置文件或既有转发。若原先通过 `RemoteCommand` 进入容器或另一台主机，应为目标配置直接到达该环境的 SSH 别名。

远端命令编码为单行后由 POSIX `sh` 解码执行，不依赖登录 shell 的多行语法、引号或历史展开规则；文件内容通过标准输入传输。非交互 shell 的启动脚本不应向 stdout 输出内容，以免干扰结构化结果。

### 认证

连接准备按以下顺序进行：

1. 检查目标是否已有可复用的 ControlMaster 连接。
2. 尝试已配置的密钥或 ssh-agent。主机密钥必须已知。
3. 当需要确认主机指纹、输入密码或解锁私钥时，在 MCP 进程所在本机的新终端中运行标准 `ssh`。用户直接与 OpenSSH 交互，服务不接收也不保存这些输入。
4. 认证成功后，SSH 连接转入后台，终端中的命令结束；后续调用复用该连接。

目标的 `add`、`update`、`connect` 以及所有远程工具均使用此流程。并发调用共享同一次连接准备，取消单次调用不会破坏其他调用正在等待的认证。主机密钥验证保持开启，服务不会自动接受未知或变化的主机密钥，也不会自动启用旧算法。

终端在新窗口打开，需要图形会话及相应环境变量（例如 `DISPLAY`、`WAYLAND_DISPLAY`、`DBUS_SESSION_BUS_ADDRESS`）。服务会自动探测常见 Linux 终端，也可通过 `REMOTE_SSH_TERMINAL` 显式指定：

```json
{
  "mcpServers": {
    "remote-ssh": {
      "command": "node",
      "args": ["/absolute/path/to/remote-ssh/src/cli.js"],
      "env": {
        "REMOTE_SSH_TERMINAL": "gnome-terminal --window -- bash -lc"
      }
    }
  }
}
```

`REMOTE_SSH_TERMINAL` 指定终端可执行文件及其参数，服务会把要运行的完整命令（SSH 命令或 shell 脚本）作为最后一个参数追加；其中不应包含密码。默认等待输入 150 秒；多个 MCP 进程争用同一预热锁时，连接准备最多再等待 200 秒。客户端的单次工具超时应覆盖连接准备与认证（建议不低于 400 秒），或改用后台模式。禁用连接复用或缺少图形终端时，需预先配置可用的免交互密钥或 ssh-agent 认证。认证终端中的 SSH 若在 ControlMaster 建立前退出，或关闭窗口/按下 Ctrl+C 中断认证，服务会立即报告认证失败，而不是继续等待并把它误报为输入超时；临时状态文件以原子替换仅记录退出码，完成后删除，不记录终端输出或密码。

## 工具

服务只公开六个工具：`ssh_target`、`read`、`write`、`edit`、`bash`、`sudo`。除 `ssh_target` 外，工具接受可选 `target`；省略规则见上一节。设计目标是让 coding agent 能迁移**非交互**编码工作流：bash 执行用户权限范围内的任意命令，read/write/edit 提供可靠文本捷径，sudo 提供安全的密码认证捷径。不提供交互式 TTY、GUI 或通用二进制文件编辑。

`ssh_target` 与 `bash` 同时包含只读和破坏性操作，因此静态 MCP 标注保持保守，不会在调用期间按 action 动态放宽。工具标注是客户端的全局元数据，不是每次请求的授权；动态切换会让并发调用相互影响，也不能可靠地取消当前请求已经产生的确认。

`ssh_target` 的 `action` 决定所需字段：`list` 不接受其他字段，`add` 需要 `ssh` 与 `root`（可选 `name`、`port`、`controlPersist`、`create`，不接受 `target`），`update` 需要 `target` 与至少一个要修改的字段，其余操作仅接受 `target`。

| 工具 | 作用 |
| --- | --- |
| `ssh_target` | 目标的 `list` / `add` / `update` / `remove` / `connect` / `disconnect` / `status` |
| `read` | 默认 500 行 / 128 KiB；最多 2000 行 / 1 MiB，准确续读 |
| `write` | 创建或完整覆盖文本文件，采用原子替换 |
| `edit` | 字面量替换；文件大小上限 4 MiB，写回前校验 inode/mtime/ctime/size |
| `bash` | 任意命令、stdin、前后台执行、日志分页与任务终止 |
| `sudo` | 安全认证后以 root 执行单条前台命令；密码内存缓存 20 分钟 |

### 目标管理

`ssh_target` 通过 `action` 字段执行操作。`add` 与 `update` 会验证远端连通性与 `root` 目录（必须是可搜索/执行的目录），并在需要时触发交互式认证；仅当 `create: true` 时创建缺失的路径组件（权限 `0700`），已存在的目录不会被修复：

```json
{"action":"add","name":"gpu","ssh":"gpu-alias","root":"/data/project","create":true}
```

`update` 与 `connect` 通过 `target` 指定现有名称。更新时可通过 `name` 改名，通过 `port: null` 清除端口覆盖；仅重复传入相同的 `ssh` 不会丢弃已有端口。删除配置不会删除远端文件，也不会终止正在运行的任务。指向同一 SSH 目的地的多个目标共享连接，因此 `disconnect` 会影响它们的连接复用。`status` 和 `disconnect` 操作的是已存在的 ControlMaster，即使目标当前 `controlPersist: 0` 也可以查询或关闭此前建立的连接。

```json
{"action":"connect","target":"gpu"}
```

### 文件

`read` 分页读取 UTF-8 文本，返回带行号的内容，默认从第 1 行开始、500 行、128 KiB；`limit` 最大 2000，`max_bytes` 最大 1048576：

```json
{"target":"gpu","file_path":"README.md","offset":1,"limit":100}
```

`read` 默认最多返回 500 个完整行和 128 KiB，可显式提高到 2000 行和 1 MiB。文件不超过 8 MiB 时返回精确总行数；更大的文件通常只扫描到请求窗口结束并返回 `total_lines: null`，若请求窗口已到达文件末尾则仍返回精确总数。因字节上限提前结束时，末尾会提示截断并给出准确的续读 `offset`，不会把截断后的首个完整行标成错误的行号；如果窗口第一行超过当前 `max_bytes` 则拒绝读取并提示改用 `bash` 或提高上限，否则窗口在该行前停止。FIFO/设备/目录等非普通文件以 `O_NONBLOCK` 打开并立即 `fstat` 拒绝，不会阻塞。若远端输出超过传输上限而被截断，该调用会以明确错误返回，不会把截断内容当作完整文件内容。

`write` 创建或完整覆盖文件，缺失的父目录会自动创建（新建目录权限 `0700`）。内容以原始字节经 stdin 上传，远端在替换前校验字节数与 SHA-256；提前 EOF、多余字节或等长损坏都会失败，原文件保持不变。替换时先写同目录临时文件再原子改名，新文件权限为 `0600`；已有文件会保留普通权限位、owner/group 与全部可读 xattr（含 SELinux 标签、`user.*` 和 POSIX ACL；不支持 xattr 的文件系统会自动跳过），但替换后的文件会清除 setuid/setgid 位及 `security.capability` 提权能力，避免修改内容继承特权执行语义；临时文件已继承相同元数据时不会重设，否则尝试复制，任何一项无法保留都会中止并保留原文件。符号链接会被跟随（写入真实目标，链接本身保留）；已存在的非普通文件或硬链接会被拒绝，应改用 bash 中的原位工具。若替换后响应丢失或超时，工具会提示提交结果未知，应重新读取文件再决定是否重试。内容上限为 8 MiB 的 JSON 编码请求（MCP stdio 单条消息上限 10 MiB）。这只是原子替换与上传完整性校验，不是文件锁，也不保证掉电后的持久性；时间戳、稀疏属性和其他文件系统特性不承诺保留。

`edit` 按字面量替换文本，`replace_all` 为 `false` 时 `old_string` 必须唯一。匹配、替换和原子写回在远端一次 SSH 调用内完成，只上传新旧字符串，不用整文件往返传输；文件与结果不得超过 4 MiB，新旧字符串合计不得超过 8 MiB 的 JSON 请求。符号链接同样会被跟随。写回前会核对 inode、mtime、ctime 与文件大小，检测到并发修改时拒绝覆盖并要求重新读取。这项检查不是锁，不遵守此协议的写入进程仍可能造成竞争。`read` 只校验返回窗口内的字节，`edit` 校验整个文件；两者都拒绝 NUL 与无法解码的内容。

### 搜索

独立 glob/grep 工具已合并为 bash 的原生命令能力。由 agent 根据任务自行限制目录、文件类型和结果大小，例如：

```json
{"target":"gpu","command":"find src -type f -name '*.js' | head -n 100","limit":16384}
```

```json
{"target":"gpu","command":"grep -RInE --exclude-dir=.git --exclude-dir=node_modules 'pattern' src | head -n 100","limit":16384}
```

`grep` 无匹配时通常退出 1，这不是传输失败；应结合输出与退出码判断。输出窗口截断不等于检索停止在可续传位置，必要时缩小目录/模式，或把完整结果写入远端文件后分页读取。

### 命令执行

`bash` 在远端执行任意命令，每次调用启动新的 shell，命令以 SSH 账户权限运行，包括 `find`、`grep`、`git`、`sudo`、`su` 等程序。`stdin` 是可选 UTF-8 文本，由独立 feeder 异步写入后关闭，默认 `/dev/null`，最大 4 MiB；更大的输入应先写入远端文件或分块处理。命令即使从不读取大输入也不会阻塞启动，但首屏返回不保证输入已全部送达。提供的输入会随任务记录保存在远端账户私有目录，敏感内容应使用其他渠道。不提供交互式 TTY，也不允许通过参数传密码。

`action` 为 `run`（默认）、`start`、`output` 或 `kill`：

- `run` 默认等待 120 秒，最长 600 秒（不含连接准备），返回 `job_id`、状态、退出码及首页日志，默认首页 32 KiB。产生至少一页所需输出后会提前返回并标记仍在运行；等待预算耗尽也不会停止任务。
- `start` 立即返回，任务持续运行；`run_in_background: true` 是兼容写法。
- `output` 按 `job_id` 读取合并 stdout/stderr，默认 16 KiB，最大 64 KiB。
- `kill` 向任务进程组/会话发送 TERM，3 秒后由 worker 升级 KILL。

前台与后台使用同一持久日志；超时不会杀掉任务，可用 `output` 或 `kill` 继续管理。首页截断不会丢弃完整日志，使用返回的 `next_offset` 续读。启动/查询的 SSH 请求上限为 120 秒，不包括连接准备；本地请求超时/取消不会保证远端停止。

对响应丢失后必须恢复的任务，`run`/`start` 可在调用前生成一个全新 UUID 并传入 `job_id`。若客户端取消或传输失败，agent 可用同一 ID 调用 `output` 查询，而不是盲目重跑。只要该任务记录仍存在，远端会在预算锁内拒绝重复创建，第二条命令不会执行；`cleanup` 或年龄回收删除记录后，同一 UUID 不再是永久幂等键，应另用新 UUID。若任务已经启动但工作目录无效等初始化失败，应先 `output` 查询原 ID，再换新 ID 重试。

### 提权执行（sudo）

`sudo` 在远端以 root 权限执行单条前台命令。执行顺序：

1. **免密探测**：先单独运行 `sudo -n -v`，不执行任何用户命令。成功（`NOPASSWD` 或仍有效的全局 sudo 票据）时，命令在第二次 SSH 调用中以 `sudo -n` 执行，不需要密码，也不会打开终端。探测不跑用户代码，因此其结果无法被命令伪造，也不会造成重复执行。
2. **内存缓存**：需要密码时，按 SSH 目的地复用最近一次输入的密码。默认从输入时刻起保留 20 分钟（绝对值，不使用滑动续期）；到期后不再可读，并由定时器或下一次访问清零（`REMOTE_SSH_SUDO_CACHE_MS` 超过约 24.8 天时只有惰性清零）。设为 `0` 关闭缓存。
3. **终端提示**：缓存未命中时，在运行 MCP 服务的本机新开终端。提示会显示目标名与配置的 SSH 目的地（别名或 `user@host`）及其端口，控制字符会被替换。密码用 `read -s` 静默读入，经 `src/sudo.js` 的本机私有 Unix socket（0700 临时目录，socket 权限 `0700`，owner-only）交给 MCP 进程；若关闭终端或按下 Ctrl+C，脚本会恢复回显并向 socket 报告失败，使调用及时结束而不是等满输入超时。

密码只发送给 `sudo -S -v` 做认证，该调用同样不执行用户命令；随后 `sudo -n -v` 复核票据。如果 sudo 因票据或 `NOPASSWD` 没有读取密码，SSH stdin 上残留的一行会由短生命周期的 `bash` 在命令启动前消费掉（drain 自身失败会中止，不运行命令）。命令在同一个远端 shell 中通过 `sudo -n` 执行，stdin 为 `/dev/null`；认证调用与命令是同一个子 shell 的子进程，因此默认的 ppid 票据仍然有效。因此：

- 用户命令无法从祖先进程的 stdin 管道读回密码；
- 认证阶段只运行 `-v`，命令每次调用最多执行一次，且认证失败时不会自动重试；
- 命令的语法错误、信号退出或非零退出码都是普通结果，不会被误判为认证失败（START 标记证明命令确实启动过）。

密码不会写入文件、日志、工具参数、工具结果或 argv，也不会被回显；MCP 进程只在缓存有效期内持有内存副本（TTL 超过约 24.8 天时只有惰性清零，见上），单次调用的临时副本在 SSH 接受 stdin 后立即清零。提示显示配置的目标名、SSH 目的地与端口（不展示 `ssh -G` 解析后的实际主机名），让用户能确认密码将发往哪个配置目标。

```json
{"target":"gpu","command":"apt-get update","workdir":"/"}
```

远端 sudo 不分配 tty（`sudo -S` 从 stdin 读取密码），因此 sudoers 必须未启用 `requiretty`。密码路径还要求 sudo 保留认证票据（`timestamp_timeout` 非 0）；密码路径下 `timestamp_timeout=0` 的主机会明确报错而不是降级。若要使用免密探测，`NOPASSWD` 必须让 `sudo -n -v` 成功，并且覆盖工具实际执行的包装命令 `bash`（通常是 `NOPASSWD: ALL`）；只对目标命令授予的 `NOPASSWD` 不能授权这个包装，此时仍走密码路径并受 `timestamp_timeout=0` 限制，会报票据复核失败而不是降级。

密码被拒绝后会立即从缓存清除并返回认证失败；下一次调用会重新提示，不会在同一次调用里自动重试（避免命令被二次执行）。同一 MCP 进程内、缓存启用时，同一目的地且解析身份相同的并发调用共享一个终端；身份不同（例如某次 `ssh -G` 失败）时各自提示（关闭缓存或使用多个 MCP 进程时也各自提示）。`ssh_target` 的 `remove`、改变 `ssh`/`port` 的 `update` 以及 `disconnect` 会清除**当前 MCP 进程**中该目的地的缓存密码；其他进程的缓存按 TTL 自然到期。MCP 进程退出时也会清零。缓存按目的地（别名 + 端口）与 `ssh -G` 解析出的 host/user/port 分槽保存：修改 `~/.ssh/config` 的 HostName/User/Port 后，旧槽不再命中并会重新提示（旧槽随 TTL 到期）；若本次无法解析身份，也不会命中已绑定身份的槽；反过来，在无法解析身份时写入的条目只按别名 + 端口匹配，因此不受后续 HostName/User/Port 变化约束。同一目的地的不同身份并发时各自使用独立槽，互不覆盖。缓存最多保留 32 个目的地/身份槽，超出时优先淘汰最接近到期的条目（可能提前重新提示）。管理操作按别名 + 端口清除全部槽；ssh 客户端因 host-key 校验失败以 255 退出时会自动清除。若本地超时/取消先结束了本次调用，迟到的失败输出不再触发清除，下一次实际连接会重新校验主机密钥。

**安全边界**：密码会短暂经过远端 `sudo -v` 进程与 drain `bash` 的内存。目标主机上已有的 root 进程（包括之前以 root 运行并留下的守护进程）可以读取这些内存、替换 `sudo`/`bash`，从而捕获后续密码；这是“可以向该主机执行 root 命令”的固有后果。**同一远端账户下的任何进程**（包括通过本服务的 `bash`/后台任务启动的进程）也可以读取该 SSH 会话 stdin 管道中的密码、杀死或干扰 sudo 包装脚本；远端账户本身必须是可信的，不要在该账户上同时运行不可信任务。不要把重要账户的密码交给一个允许模型任意以 root 运行命令的主机；优先使用 `NOPASSWD`、一次性凭据或隔离账户。若目标指向本机（如 `localhost`），其 root 命令可以直接读取 MCP 进程内存中的缓存。本机同一用户的其他进程可以连接密码提示 socket（0700 目录只隔离其他用户），注入错误密码造成拒绝服务，但不会收到真实密码；它可以读取 socket 路径并抢在真实客户端之前应答。

工具仅支持前台执行，`timeoutMs` 默认 300000 毫秒、上限 600000 毫秒，覆盖探测、密码输入（含终端启动）与命令执行，但不包含前置 SSH 连接准备；密码等待最多 150000 毫秒，并受剩余预算限制。sudo 命令默认 stdout 保留尾部 32 KiB、stderr 保留尾部 8 KiB，可分别用 `max_stdout`（上限 512 KiB）、`max_stderr`（上限 64 KiB）调整，超出时标注截断。已执行但返回非零退出码的 sudo 命令会带 MCP `isError`，同时保留 stdout、stderr 与退出码；bash 的非零退出仍是可查询的任务结果。超时或取消时只会终止本机 SSH 进程，远端命令可能继续运行；仍在读取密码的终端不保证立即关闭。重试有副作用的命令前应先检查远端状态；客户端的请求超时还需覆盖前置连接准备。

## 任务与日志

前台和后台命令都由远端 worker 管理并写入同一份持久日志。后台启动：

```json
{"target":"gpu","command":"python3 train.py","run_in_background":true}
```

查询或继续读取：

```json
{"target":"gpu","action":"output","job_id":"<job_id>","offset":0,"limit":16384}
```

结果包含 `status`、`exit_code`、`output`、`next_offset` 与 `has_more`。`offset` 是从 0 开始的字节偏移，不是行号；`limit` 最小 4、最大 65536，默认 16384。跨页多字节 UTF-8 字符留到下一页；若 running/lost 任务末尾只有不完整字符，`next_offset` 可能暂时不前进。`has_more:false` 只表示当前没有更多输出，并不表示任务结束，必须同时检查 `status` 和 `exit_code`。

终止任务：

```json
{"target":"gpu","action":"kill","job_id":"<job_id>"}
```

worker 向任务进程组和同一会话成员发送 SIGTERM，3 秒后升级 SIGKILL，即使 kill 请求中断也继续收尾。`set -m` 创建的新进程组及忽略 TERM 的子进程也会被处理；主动创建新会话的 daemon 可能脱离。worker 等直接子进程退出、进程组/会话成员结束且日志 EOF 后才写 `done`。v3 及更新 worker 若异常退出且没有 `done`，状态为 `lost`，拒绝 cleanup；v1/v2 旧任务保留原兼容判定。`kill` 是控制操作，只返回状态、退出码和一个最多 4 字节的日志页，不返回调用方未请求的日志窗口。

默认单任务日志上限 16 MiB，所有任务预留总额 256 MiB。新任务在共享锁下预留额度，已结束任务在 cleanup 或达到保留期前仍占额度；预算不足时安全拒绝启动，不会删除仍在运行、lost 或未到保留期的记录。输出超限后保留前缀、持续排空管道并停止生产者，结果带 `output_limit_exceeded` 和 `stop_reason: "output_limit_exceeded"`，不能视为正常成功。日志不循环截断，分页 offset 始终有效。

任务记录位于远端 `~/.cache/remote-ssh/jobs/<job_id>/`，跨 MCP 重启保留；目标改名后使用新名称，改变主机不会迁移任务。任务完成且当前页读至末尾后，可通过 output 的 `cleanup:true` 永久删除记录并释放额度；运行中、lost 或仍有未读输出时拒绝删除。服务不记录此前读取进度，调用方应先消费所需日志。任务目录的类型校验在预算锁内完成，拒绝符号链接与非目录记录；日志通过非阻塞、`O_NOFOLLOW` 打开并要求普通文件，损坏的 FIFO、设备或链接不会被读取。启动失败的清理由本次创建目录的 inode 约束，不会删除被替换的新任务记录。

服务在每次启动新任务时，会在预算锁内回收已经结束且超过 `REMOTE_SSH_JOB_RETENTION_DAYS`（默认 30 天）的任务记录，释放其空间；正在运行、lost、状态不可读或未到期的记录不会被自动删除。该回收与 output/kill/cleanup 使用同一远端锁协调，不会删除正在读取的任务。年龄按 `done`（旧版本为 `exit`）标记时间计算，不跟踪读取进度，因此超过保留期的未读历史输出也可能被回收；需要更久保留时增大该值或使用 `0` 禁用自动年龄回收。需要立即释放空间时，仍可按 job_id 在读完当前页后使用 `cleanup:true`。自动回收数量通过启动结果的 `reclaimed_jobs` 与 `reclaimed_bytes` 报告。

如果需要缩减 30 天保留期内的历史，先只列出已完成任务，确认后再删除；不要删除没有 `done` 的当前/丢失记录：

```sh
J="$HOME/.cache/remote-ssh/jobs"
find "$J" -mindepth 2 -maxdepth 2 -name done -printf '%h\n'
find "$J" -mindepth 2 -maxdepth 2 -name done -printf '%h\0' | xargs -0 -r rm -rf --
```

第二条命令绕过未读日志保护，只应在确认这些历史输出不再需要后执行；活动任务、lost 任务和未完成记录不会被该条件选中。

前台等待超时不等于任务停止，本地取消也不会保证远端停止；始终用同一 target 和 job_id 查询或终止。启动失败提示含 job_id 时，应先查询，避免重复执行副作用命令。

## 并发与一致性

服务支持一个或多个 MCP 进程并发访问同一台或不同主机。每个 MCP 客户端应启动独立的 stdio 服务进程，不应共用同一条 stdin/stdout。每次调用独立解析 `target`（显式传入、`REMOTE_SSH_DEFAULT_TARGET` 或唯一目标）与工作目录，不存在会被上一次调用改变的全局“当前 target”；sudo 凭据缓存、连接预热状态与配置锁队列都是每个 MCP 进程独立的，多进程之间不会共享。

- 在同一操作系统用户下，共用 `REMOTE_SSH_CONTROL_DIR` 的进程会按 OpenSSH 解析后的 ControlPath 协调连接准备；指向同一连接的不同别名共享已完成的认证。连接就绪后命令并行执行。认证失败后的 30 秒终端抑制缓存按目标别名 + 端口记录，因此同一连接的不同别名在该窗口内仍可能各自打开一次认证窗口。不同服务器独立认证。取消单次调用不会取消其他调用，也不会中断共享的连接准备。
- 共用配置文件时，网络检查与用户输入不占用配置锁；保存时会短暂加锁并原子替换。若目标在验证期间被其他进程修改，更新会报告冲突而不覆盖新配置，此时应重新读取后重试。锁目录的 `owner` 文件被外部改成不可读时，存活持有者不会被强行抢占；若持有进程已退出而锁仍在，可手动删除 `<store>.lock` 与 `<store>.lock.recover`。
- 每个 bash 任务使用独立 UUID。修改或删除目标配置不会影响已经开始的任务。

并发访问不提供任意并发写入的保护：多个 `write` 同时覆盖同一文件时，最后一次写入生效；`edit` 的 mtime/size 校验只能尽力检测冲突，不能替代文件锁或内容合并。多个调用方编辑同一项目时，应划分文件或使用独立工作目录。`disconnect` 会关闭共享连接，可能中断其他调用方正在执行的操作；目标改名或删除、任务终止与日志清理同属共享管理操作，需要调用方自行协调。

并发规模仍受 SSH 服务端限制。例如每条复用连接的 `MaxSessions` 默认为 10，此外还有连接数与资源限制（见 [sshd_config](https://man.openbsd.org/sshd_config#MaxSessions)）。高并发任务应由调用方限制同时运行的前台命令数量，或改为启动后台任务后轮询。服务不会自动重试可能产生副作用的命令。

## 环境变量

| 变量 | 默认值 / 用途 |
| --- | --- |
| `REMOTE_SSH_TARGETS_FILE` | `~/.config/remote-ssh/targets.json`；`--targets` 优先 |
| `REMOTE_SSH_DEFAULT_TARGET` | 未传 `target` 时使用的目标名；未设置时仅在只有一个目标时自动选择，多个目标保持必须显式指定 |
| `REMOTE_SSH_SSH_CONFIG_FILE` | 可选的独立 OpenSSH 客户端配置文件；命令、控制操作与认证终端统一使用；未设置时保持 OpenSSH 默认配置查找 |
| `REMOTE_SSH_CONTROL_DIR` | `~/.cache/remote-ssh/control`；目录权限 `0700`；路径不得包含空白、引号、`$`、`%`、`{`、`}` 或连续两个反斜杠（OpenSSH `-o` 解析/展开限制） |
| `REMOTE_SSH_TERMINAL` | 终端启动命令；默认自动探测 |
| `REMOTE_SSH_SUDO_CACHE_MS` | `1200000`（20 分钟）；sudo 密码在内存中的保留时间，`0` 关闭缓存；超过约 24.8 天时只有惰性清零 |
| `REMOTE_SSH_CONNECT_TIMEOUT_MS` | `150000`；终端认证等待时间；正整数会夹取到 1000–150000 毫秒，非整数、`0`、负数或无效值回退到 `150000` |
| `REMOTE_SSH_HEALTH_CACHE_MS` | `30000`；健康 ControlMaster 的本进程短期提示，范围 0–60000；`0` 每次都检查，失败/断开立即使提示失效；`status` 总是实时检查 |
| `REMOTE_SSH_SERVER_ALIVE_INTERVAL` | `30`；SSH 服务端保活间隔（秒），`0` 禁用，命令通道与终端认证共用 |
| `REMOTE_SSH_SERVER_ALIVE_COUNT_MAX` | `3`；连续无响应次数达到后断开，最小 1 |
| `REMOTE_SSH_LOCK_TIMEOUT_MS` | `150000`；等待配置锁的最长时间 |
| `REMOTE_SSH_LOCK_GRACE_MS` | `5000`；空锁被判定为过期前的宽限时间 |
| `REMOTE_SSH_LOCK_RETRY_MS` | `50`；配置锁重试间隔 |
| `REMOTE_SSH_JOB_DIR` | 远端任务记录目录，默认 `~/.cache/remote-ssh/jobs`；由远端 `jobs.py` 读取 |
| `REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES` | 远端单任务合并日志上限，默认 `16777216`（16 MiB），必须为正整数 |
| `REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES` | 远端所有任务日志预留总额，默认 `268435456`（256 MiB），必须为正整数且不小于单任务额度 |
| `REMOTE_SSH_JOB_RETENTION_DAYS` | 远端已完成任务日志保留天数，默认 `30`；`0` 禁用年龄回收；每次 start 在预算锁内执行 |

SSH socket 路径过长时，可将 `REMOTE_SSH_CONTROL_DIR` 设置为较短的用户路径；该路径会作为 OpenSSH `-o ControlPath=` 的值重新解析，因此不能包含空白、引号、`$`、`%`、`{`、`}` 或连续两个反斜杠。`REMOTE_SSH_JOB_DIR`、`REMOTE_SSH_JOB_OUTPUT_LIMIT_BYTES`、`REMOTE_SSH_JOB_TOTAL_OUTPUT_LIMIT_BYTES`、`REMOTE_SSH_JOB_RETENTION_DAYS` 由远端 `jobs.py` 读取，必须在远端账户的非交互环境中设置：例如写入 `~/.ssh/environment` 并在 sshd 中启用 `PermitUserEnvironment yes`，或由 sshd `AcceptEnv` 配合客户端 `SendEnv` 传入。非交互命令不保证读取登录 shell 的 profile。服务本身不转发环境变量；除非另行配置 ssh `SendEnv` 与 sshd `AcceptEnv`，在 MCP 进程环境中设置不会传到远端。

## 测试

```sh
npm test
```

测试使用 Node.js 内置测试运行器，覆盖 MCP 新旧协议握手、六工具注册、bash 四种 action 与参数互斥、目标路由、配置增删改、终端认证复用、取消传递、文件读写和任务生命周期。文件用例在临时目录执行真实远端脚本，覆盖 128 KiB 默认窗口、1 MiB 显式窗口、续读行号、非法 UTF-8、SHA-256、xattr/SELinux 标签保留、硬链接拒绝与并发修改。任务用例覆盖 stdin、前台等待后查询/终止、忽略 SIGTERM 的后代、shell 先退出、lost/清理拒绝、配额边界、总预留释放、年龄回收与跨 MCP 重启。`sudo` 用例继续使用真实包装脚本和伪 sudo，验证认证与内存缓存、错误处理及输出预算。并发用例验证多个 MCP 进程/客户端的调用与取消隔离。

```sh
npm test
npm run verify
npm run bench
npm audit --omit=dev
```

`npm run bench` 使用本地 fake/local SSH，报告工具元数据与结果字节、SSH 调用数、辅助脚本上传量和耗时；它不连接真实远端，不把字节换算成 token，也不代表真实网络延迟。真实终端、服务器认证和高延迟/弱网性能仍需在目标环境验证。Linux 上若存在未受限的 `/usr/sbin/sshd`，测试套件还会用临时密钥、独立主机指纹和随机回环端口启动隔离的 OpenSSH 实例，验证真实 ControlMaster、文件读写编辑、stdin、退出码和后台任务；该实例仅监听 `127.0.0.1`，不接触用户现有 SSH 配置或远端主机。

## 形式化验证

并发与安全关键协议使用 TLA+ 建模，并通过 TLC 穷举所有可达状态进行检查。覆盖目标配置锁、连接预热去重、任务生命周期与 sudo 密码信息流；需要 Java 11+ 与 `tla2tools.jar`：

```sh
TLA2TOOLS_JAR=/path/to/tla2tools.jar npm run verify
```

- `formal/Lock.tla`：修复后的锁协议满足互斥与闸门互斥；协议不创建空壳，遗留空壳（环境注入）始终没有 owner 记录并由恢复路径替换；
- `formal/Warmup.tla`：同一目的地在途预热至多一个，且不会并发打开认证终端或在失败缓存期内重弹终端；
- `formal/Jobs.tla`：进程存活或输出未读尽时不会删除任务目录；唯一例外是模型显式建模的年龄回收，只允许删除已结束且超过保留期的任务。日志有界，超限触发停止且不能视为正常完成；模型内的定义性状态一致性（v3+ 的 `done`/`lost` 派生由测试覆盖）；
- `formal/Sudo.tla`：sudo 密码只出现在终端、本机 Unix socket、MCP 内存缓存、SSH stdin 与远端 sudo stdin；缓存副本有绝对截止时间，密码不进入工具结果、磁盘、日志或 argv。模型覆盖 `TTL >= 1`；每次调用的临时副本、ppid 票据、drain、固定包装标记与“命令读不回未消费密码”由 `test/sudo.test.mjs` 的本地真实包装脚本回归覆盖，不在模型范围内。

同时保留四个“反设计”对照，TLC 必须仍然反证它们，以证明模型对该性质确实敏感：`LockHuskRace.tla`（`MutualExclusion`）、`WarmupNoDedup`（`NoConcurrentTerminals`）、`JobsUnsafe`（`NoUnreadOutputLost`）、`SudoLeak`（`ObservableSecrecy`）。另有 `Lock.tla` + `LockNoHusk.cfg` 的可达性对照：反证 `NoHuskEver`，证明环境确实能注入遗留空壳，避免 `NoOwnedHusk` 变成空洞不变式。其中 `LockHuskRace` 记录了一次真实修复：创建者在 `mkdir` 与写 owner 之间停顿超过宽限期时，其按路径写入可能落入后继进程的锁目录，导致两者同时进入临界区。详见 [`formal/README.md`](formal/README.md)。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
