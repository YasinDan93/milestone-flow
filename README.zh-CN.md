# Milestone Flow

[English](README.md) · [繁體中文](README.zh-TW.md) · [变更日志](CHANGELOG.md) · [架构决策记录 (ADR)](docs/adr/001-dual-db-budget-and-side-effect-fences.md) · [安全策略](SECURITY.md) · [开源协议 (Apache-2.0)](LICENSE)

**Milestone Flow** 是面向 AI-native 软件交付的本地优先高可靠执行运行时，支持 **Claude Code**、**Codex CLI**、**Antigravity（AGY）**、**OpenCode** 与 **Cursor / Grok Build**。

它位于编码代理底层，提供确定性的状态机、预算闸门与验收防线：

- **纯本机运行与权限边界**：零遥测、零内容上传；CLI 与本地 `stdio` MCP 零网络监听，按需启动的独立 Web UI 控制台（`milestone-flow serve`）仅绑定本机回环（`127.0.0.1`）并启用按端口隔离的双因子会话；不自动初始化或批准空白工作区；计划批准与最终里程碑验收始终仅由 Owner 在本机正式入口完成，AI 工具无法越权自批或自签。
- **双账本预算闸门与副作用围栏**：项目账本（`budget_reservations`）与控制面账本（`account_reservations`）成对预留，配合持久化 outbox 与外部效应义务围栏（恢复阶段 **0 次模型调用**）。
- **防 TOCTOU SHA-256 与文件权限绑定**：固化受审候选的字节与 POSIX 权限摘要（`candidate_digest`），任何审核后的静默修改都会在呈交时立即拦截并转入 `candidate_reverification_required`。
- **与已有第三方插件/钩子完全独立共存**：使用独立命令名（`milestone-flow`）、环境变量（`MILESTONE_FLOW_HOME`）、数据目录（`~/.milestone-flow`）、Codex 标记块（`# >>> milestone-flow <ns> >>>`）与 AGY 钩子组名（`milestone-flow`），同一宿主下互不干扰。

---

## 快速上手（3 步）

需要 **Node.js ≥ 22.18**（推荐 Node 24 LTS）或 **Bun ≥ 1.3.14**——零原生编译依赖、零 `postinstall` 脚本：

```sh
# 1. 通过 npm 全局安装
npm install -g milestone-flow

# 2. 在目标项目目录下先预览、再应用自动探测的 MCP + 宿主钩子配置
cd /绝对路径/项目目录
milestone-flow setup
milestone-flow setup --apply

# 3. 按输出提示在宿主中登记 MCP（OpenCode 2.x 可直接在项目目录下运行输出的 `opencode mcp add ...` 命令，若仅装桌面端则会自动打印内置 `opencode-cli` 路径），
#    然后启动本机 Web UI 控制台：
milestone-flow serve --workspace /绝对路径/项目目录 --open
```

`milestone-flow setup` 会离线自动探测本机已安装宿主及版本（含 macOS `OpenCode.app` 内置 `opencode-cli`），若工作区已绑定主体则自动沿用（仅在确认空白工作区时默认 `owner:local`），默认只做零写入空跑预览，`--apply` 严格委托现有 `install` 顺序执行，不擅自改写用户的 `opencode.json` 或 `AGENTS.md`。若将 OpenCode 从 `1.x` 升级到 `2.x`，请重跑 `milestone-flow setup --host opencode --apply` 将工作区插件升级为 v2 API（OpenCode 2.x 中超时后转后台 `shellID` 的前台命令按 `background_command` 失败关闭，不记为已完成观测）。提示：`milestone-flow serve` 启动的独立控制台通过 Web UI 自主编排交付；薄宿主钩子（上下文注入与命令观测落库）仅在包含 `project_meta` 的正式/手动模式项目库（例如 `milestone-flow init --apply` 初始化的工作区）上激活，对独立控制台工作区运行 `setup` 时 `notes` 会附带 `standalone_console_hooks_require_project_meta`。

---

## 支持的宿主与版本区间矩阵

钩子采用**受限版本区间匹配**（下表分别列出接受区间与实测版本）。若声明的宿主版本超出接受区间，钩子将静默停用（退出码恒为 `0`、空 `stderr`）。**注意**：钩子信任安装时通过 `--host-version` 声明的版本（`milestone-flow setup` 会自动探测并填入），运行钩子时不会探测宿主实际版本。

| 宿主 | 矩阵修订号 | 接受版本区间 | 实测版本 |
| --- | --- | --- | --- |
| Claude Code | `mf-claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` 且 `< 3.0.0` | `2.1.340` |
| Codex CLI | `mf-codex-cli-matrix-2026-12-10-v2` | `>= 0.174.0-alpha.17` 且 `< 0.175.0`（仅接受 `-alpha.N` 后缀） | `0.174.0-alpha.17` |
| Antigravity / AGY | `mf-agy-matrix-2026-12-10-v2` | `>= 1.4.10` 且 `< 2.0.0`，或 `>= 2.39.0` 且 `< 3.0.0` | `1.4.10`, `2.39.0` |
| OpenCode | `mf-opencode-matrix-2026-12-26-v2` | `>= 1.0.0` 且 `< 3.0.0`（macOS / Linux / Windows 原生支持） | `1.0.0`, `2.6.7` |
| Cursor / Grok Build | `mf-grokbuild-matrix-2026-12-20-v1` | `>= 1.0.0` 且 `< 2.0.0`（macOS / Linux / Windows 原生支持） | `1.0.67` |

运行 `milestone-flow --version` 可查看内置版本矩阵。

---

## 安装与安全配置

### 1. 通过 npm 安装、下载单文件二进制或源码直跑

推荐使用 npm 全局安装（需 **Node.js ≥ 22.18** 或 **Bun ≥ 1.3.14**，零原生编译依赖、零 `postinstall` 脚本）：

```sh
npm install -g milestone-flow
milestone-flow --version
```

也可以临时体验控制台（注意：持久化 `install` 与 `install-launcher` 会拒绝写入临时 `npx` 缓存路径，需全局安装或显式传 `--bin`）：

```sh
npx milestone-flow serve --open
```

升级已有 npm 安装（先停服再升级重启，避免 Windows 文件锁或后台残留旧版本）：

```sh
milestone-flow stop
npm install -g milestone-flow@latest
milestone-flow restart
```

或从 GitHub Releases 下载零运行时依赖的单文件二进制放到 `~/.milestone-flow/bin/milestone-flow`（Windows 为 `%USERPROFILE%\.milestone-flow\bin\milestone-flow.exe`，macOS/Linux 执行 `chmod +x`），也可直接用 **Bun ≥ 1.3.14** / **Node.js ≥ 22.18**（推荐 Node 24 LTS）运行源码。

### 2. 先空跑确认计划，再加 `--apply` 写入

`install`、`uninstall`、`trim` **默认只输出格式化 JSON 计划，零文件写入**；核对无误后再加 `--apply`：

```sh
# 仅配置 MCP（Windows 或无需钩子的宿主推荐；仅写入 <MILESTONE_FLOW_HOME>/config/mcp.json 并输出可直接粘贴的 clientConfigs）
milestone-flow install --host mcp --workspace /绝对路径/项目目录 --principal owner:local
milestone-flow install --host mcp --workspace /绝对路径/项目目录 --principal owner:local --apply

# Claude Code（macOS/Linux；合并写入 $CLAUDE_CONFIG_DIR/settings.json 或 ~/.claude/settings.json）
milestone-flow install --host claude-code --workspace /绝对路径/项目目录 --principal owner:local --host-version 2.1.340
milestone-flow install --host claude-code --workspace /绝对路径/项目目录 --principal owner:local --host-version 2.1.340 --apply

# Codex CLI（macOS/Linux；按行写入 $CODEX_HOME/config.toml 或 ~/.codex/config.toml，逐字节保留块外内容与 \r\n）
milestone-flow install --host codex --workspace /绝对路径/项目目录 --principal owner:local --host-version 0.174.0-alpha.17 --apply

# Antigravity / AGY（macOS/Linux；在 <工作区>/.agents/hooks.json 中写入独立 "milestone-flow" 组）
milestone-flow install --host agy --workspace /绝对路径/项目目录 --principal owner:local --host-version 1.4.10 --apply

# OpenCode（macOS/Linux/Windows；在 <工作区>/.opencode/plugins/milestone-flow.js 生成异步零依赖 ESM 插件；2.x 输出 v2 插件 API，1.x 保持 v1 兼容）
milestone-flow install --host opencode --workspace /绝对路径/项目目录 --principal owner:local --host-version 2.6.7 --apply

# Cursor / Grok Build（macOS/Linux/Windows；默认写入 <工作区>/.grok/hooks/milestone-flow.json 记录命令观测，支持别名 `--host cursor`；加 `--legacy-cursor` 写入 <工作区>/.cursor/hooks.json）
milestone-flow install --host grokbuild --workspace /绝对路径/项目目录 --principal owner:local --host-version 1.0.67 --apply
milestone-flow install --host cursor --workspace /绝对路径/项目目录 --principal owner:local --host-version 1.0.67 --legacy-cursor --apply
```

`--apply` 的安全写入机制：
- 钩子安装、MCP 安装与卸载共用 `<MILESTONE_FLOW_HOME>/config/install.lock`，在锁内重读并合并 `mcp.json`（上限 64 个工作区、65,536 字节）。
- 修改已有宿主配置前，先写入 `0600` 权限时间戳备份（`<原路径>.milestone-flow-backup-<UTC时间>`，同秒重名依次加 `-2`、`-3`）。
- 全部写入走同目录 `O_EXCL | O_NOFOLLOW` 原子临时文件（拒绝符号链接），且钩子配置落盘后立即用对应宿主加载器自检，不通过则自动回滚、不改动宿主配置。
- 自动生成独立的 `<MILESTONE_FLOW_HOME>/config/mcp.json` 并打印 `mcpServerCommand`（`install --host mcp` 同时输出 `clientConfigs`），**不自动改写宿主的 MCP 列表**。
- **Windows 提示**：**OpenCode**（`--host opencode`）与 **Cursor / Grok Build**（`--host grokbuild` / `--host cursor`，可选 `--legacy-cursor`）薄钩子原生支持 Windows、macOS 与 Linux；旧三端（`claude-code`、`codex`、`agy`）在 Windows 上仍会在校验与写入前直接以退出码 `2` 返回 `hooks_unsupported_on_windows`，请对这三端改用 `milestone-flow install --host mcp`（已在 Windows 11 与持续 GitHub Actions Windows CI 覆盖验证）。
- **Codex CLI、Grok Build 与旧版 Cursor 提示**：
  - 安装 Codex 或默认 Grok Build 项目钩子后，须在对应宿主内手动确认项目钩子信任（`codex_trust_required` / `grokbuild_trust_required`）。
  - 默认 **Grok Build** 钩子通过 `PostToolUse` 与 `PostToolUseFailure` 幂等记录 `run_terminal_command` / `Bash` / `Shell` 命令观测；因 Grok Build 当前会丢弃放行态 `UserPromptSubmit` 钩子的标准输出，请配合 `stdio` MCP（`mf_status`）读取交付上下文（`grokbuild_context_via_mcp`）。
  - `--legacy-cursor` 写入 `.cursor/hooks.json`（`sessionStart` 注入 `additional_context`，`afterShellExecution` 按失败关闭原则记录命令观测）。若旧版 Cursor 的 `afterShellExecution` 载荷未提供整数退出码，Milestone Flow 会失败关闭（`exit_code_unavailable`）而不会猜测退出码 0（`legacy_cursor_exit_code_caveat`），请配合 `stdio` MCP 使用。

### 3. 手动登记本地 `stdio` MCP（6 个核心工具）

将 `install` 打印的 `mcpServerCommand` 填入对应工具配置（模板见 [templates/mcp-configs/](templates/mcp-configs/)，OpenCode 2.x 使用 `opencode-v2.json` 或直接运行输出的 `opencode mcp add` 命令，OpenCode 1.x 使用 `opencode.json`），并将 [templates/UNIVERSAL-AGENT-RULE.zh-CN.md](templates/UNIVERSAL-AGENT-RULE.zh-CN.md) 附加到项目规则文件。针对从零设计或复杂交付场景，还可按需附加 5 阶段渐进式设计模板 [templates/DESIGN-ARCHITECT-SKILL.zh-CN.md](templates/DESIGN-ARCHITECT-SKILL.zh-CN.md)（围绕目标、技术栈/数据库、UI/视觉偏好、验证命令与拆卡给出 3 项带优缺点的精选方案，并可选接入任意只读记忆 MCP 辅助推荐），再通过 `milestone-flow plan validate` 自检后提交人工批准：

| 工具名 | 作用 | 是否写入 | 模型调用 |
| --- | --- | --- | --- |
| `mf_status` | 查看里程碑、卡片状态、双账本剩余额度、待人类决定事项与未决围栏。 | 只读 | `0` |
| `mf_claim_card` | 在已批准运行与预算闸门内按 `idempotency_key` 领取下一张就绪卡。 | 是 | `0` |
| `mf_submit_candidate` | 校验 `allowed_paths`、拒绝符号链接与原始密钥、固化 SHA-256 + 权限 `candidate_digest`。 | 是 | `0` |
| `mf_request_review` | 复核磁盘未漂移、预留双账本 `overhead` 预算并写入 D13 持久化 `review_outbox`。 | 是 | `0` |
| `mf_get_presentation` | 逐字节/逐权限核验受审 `candidate_digest`（防 TOCTOU）后输出待人类验收清单。 | 只读 / 漂移围栏 | `0` |
| `mf_recover` | 离线对账恢复未完晋升、发送中 outbox、未决义务与跨库孤儿预算锁。 | 恢复 | `0` |

### 4. 手动模式（无需安装后台服务）

无需后台守护进程，也无需在 Milestone Flow 内配置任何模型密钥，仅用统一 CLI 与本地 `stdio` MCP 即可走完完整交付闭环：

```sh
# 1. 初始化独立手动模式工作区（默认只读预览，确认后再在真实终端加 --apply）
milestone-flow init --workspace /绝对路径/项目目录 --principal owner:local
milestone-flow init --workspace /绝对路径/项目目录 --principal owner:local --apply

# 2. 校验里程碑计划 JSON（严格只读：检查结构、check_runtime 镜像摘要与写范围不重叠，代理可直接调用）
milestone-flow plan validate --plan /绝对路径/plan.json --workspace /绝对路径/项目目录

# 3. 批准里程碑计划 JSON（校验写范围不重叠；先预览，再 --apply）
milestone-flow approve --workspace /绝对路径/项目目录 --principal owner:local --plan /绝对路径/plan.json --apply

# 4. 编码代理通过 stdio MCP 领卡、提交候选并请求人工审核
#    （mf_status / mf_claim_card / mf_submit_candidate / mf_request_review / mf_get_presentation / mf_recover）

# 5. 人类在真实终端审核待审卡片（默认零写入预览；--apply 在隔离快照中执行确定性检查）
#    macOS 默认走 Seatbelt；Linux（Docker/Podman）与 Windows（WSL2 Docker/Podman）使用 plan.check_runtime.container_image 或 --check-image <repo>@sha256:...
milestone-flow review --workspace /绝对路径/项目目录 --principal owner:local --pass
milestone-flow review --workspace /绝对路径/项目目录 --principal owner:local --pass --apply
milestone-flow review --workspace /绝对路径/项目目录 --principal owner:local --pass --check-image node@sha256:<64位十六进制> --apply
milestone-flow review --workspace /绝对路径/项目目录 --principal owner:local --changes "请补充边界测试" --apply

# 6. 使用呈交返回的完整 challenge_id（UUID）与终端提示的 8 位小写十六进制摘要前缀签收或打回重开指定卡片
milestone-flow accept --workspace /绝对路径/项目目录 --principal owner:local --accept
milestone-flow accept --workspace /绝对路径/项目目录 --principal owner:local --accept --challenge-id <完整UUID> --apply
milestone-flow accept --workspace /绝对路径/项目目录 --principal owner:local --changes "需返修" --reopen <card_id> --challenge-id <完整UUID> --apply

# 7. 随时撤销该工作区的 MCP 写入授权
milestone-flow revoke --workspace /绝对路径/项目目录 --principal owner:local --apply
```

手动模式核心边界：
- **仅限真人终端裁决**：`init`、`approve`、`review`、`accept`、`revoke` 均拒绝编码代理环境变量标记与非 TTY 调用，拒绝写入审计日志，且须人工逐字确认（`yes`，终验 `accept` 须输入 `candidate_digest` 前 8 位小写十六进制）。
- **冻结快照与多平台隔离检查**：`review --pass --apply` 在从内存冻结字节物化的临时只读快照中执行卡片与包检查（含纯内存 POSIX 符号链接链校验）。macOS 默认使用 **Seatbelt**（`/usr/bin/sandbox-exec`、`network_policy: "none"`）；Linux（Docker/Podman）、Windows（WSL2 Docker/Podman）或显式指定时的 macOS 通过 `plan.check_runtime.container_image` 或 `--check-image <repo>@sha256:...` 在加固无特权容器（UID `65534`、`--pull=never`、`--network=none`、`--read-only`、`.milestone-flow` tmpfs 掩蔽、`noexec` `/tmp`，单次容器检查超时上限夹紧为 300 秒）中执行。绝不提供无沙箱回退；未配置镜像摘要的 Linux/Windows 审核将 fail-closed 返回 `check_isolation_unavailable`。
- **不可变模式与跨库对账**：工作区模式登记于用户级占用库（`~/.milestone-flow/control-occupancy/occupancy.sqlite`），与后台服务严格互斥；跨库预算结算由 `manual_settlement_journal` 持久化并可由 `mf_recover` 对账恢复。详见 [ADR 005](docs/adr/005-manual-mode-and-human-review-boundaries.md)。

### 5. 独立本地多项目 Web UI 控制台（`serve` / `open` / `status` / `stop` / `restart` / `upgrade` / `install-launcher`）

跨 macOS、Linux、Windows 启动并管理零原生依赖的本机回环控制台（基于内置 `node:http` 与内置 SQLite，无需额外运行库）：

```sh
# 1. 启动独立控制台（默认仅绑定 127.0.0.1:55556；加 --open 启动后自动免粘贴配对打开）
milestone-flow serve --workspace /绝对路径/项目目录 --open

# 2. 随时重新打开 Web UI（免粘贴自动配对；加 --autostart 在未启动时自动后台拉起服务）
milestone-flow open --autostart

# 3. 查看运行状态与版本漂移、优雅停服、升级后重启或查看对应渠道升级指引
milestone-flow status
milestone-flow stop
milestone-flow restart --open
milestone-flow upgrade

# 4. 可选：安装一键桌面启动器（双击自动执行 `milestone-flow open --autostart`，未运行则自动拉起服务；可用 `--app-dir` 自定义路径；默认空跑预览）
milestone-flow install-launcher
milestone-flow install-launcher --apply
```

独立控制台核心特性：
- **双语界面与三态主题**：支持**跟随系统 / 亮色 / 暗色**即时切换（保留未保存草稿与配对输入）及中英文切换。
- **按端口双因子持久会话与 HMAC 服务端身份核验**：`HttpOnly; SameSite=Strict` Cookie 叠加按端口隔离的 `localStorage` `X-MF-Origin-Key` 请求头（防御同机其他端口窃取 Cookie）、14 天滑动 / 30 天绝对有效期、跨重启严格 FIFO 32 会话上限、磁盘零明文密钥、数据目录独占单实例锁（`console.lock`）、`milestone-flow open` 发送凭据前零明文 HMAC-SHA256 服务端身份挑战应答，以及零命令行参数唤起浏览器。
- **全局与项目分层设置及常驻内审**：区分本机全局默认配置（总并发、语言、宿主席位模板、外审 CLI 目录、审核标签、本机 CLI 检测）与稀疏项目覆盖；宿主独立只读内审常驻开启；按需叠加跨家族外审 CLI（**Claude Code**、**Codex CLI**、**Grok CLI**、**Antigravity** 或通用沙箱 CLI）并支持 0 token 本地模型自动发现；手动模式工作区严格隔离并拒接（`MANUAL_PROJECT_NOT_MANAGEABLE`）。
- **数据目录优先级**：`--data-dir` > `MILESTONE_FLOW_STANDALONE_DIR` > `$MILESTONE_FLOW_HOME/standalone`（默认 `~/.milestone-flow/standalone`）。

---

## 日常运维：`doctor`、`trim`、`uninstall` 与数据位置

全部 CLI 状态存放在工作区之外的 `$MILESTONE_FLOW_HOME`（默认 `~/.milestone-flow`）：
- `bin/milestone-flow` — 二进制位置
- `config/<host>-mf-<hash>.json` — 三端钩子配置
- `config/mcp.json` — 本地 stdio MCP 工作区绑定配置
- `logs/<host>-mf-<hash>.jsonl` — 仅含元数据的审计日志（严禁记录提示词、命令或输出原文）
- `state/agy-mf-<hash>/` — AGY 每会话指纹与游标状态
- `standalone/` — 独立控制台状态、独占 `console.lock`、控制 SQLite 与 `0600` 鉴权/会话文件（可通过 `MILESTONE_FLOW_STANDALONE_DIR` 或 `--data-dir` 覆盖）

```sh
# 严格只读自检（零写入、零自动开通；检查已装钩子，无钩子时回退检查 mcp.json，混合安装可显式传 --host mcp）
milestone-flow doctor
milestone-flow doctor --host mcp --workspace /绝对路径/项目目录
milestone-flow doctor --host claude-code --workspace /绝对路径/项目目录

# 轮转超过 5 MiB 的普通审计日志并清理超过 30 天的 AGY 会话状态（默认空跑）
milestone-flow trim
milestone-flow trim --audit-max-bytes 5242880 --agy-state-max-age-days 30 --apply

# 仅移除本工具宿主条目并先做备份（保留 mcp.json、日志与项目数据）
milestone-flow uninstall --host claude-code --workspace /绝对路径/项目目录 --apply
```

---

## 已知限制

- **版本区间与安装时声明信任**：钩子按上表区间匹配，且信任安装时声明的 `--host-version` 而不探测宿主实际版本；宿主跨越主/次版本上限后钩子将静默停用，需待新版矩阵更新。
- **MCP 与 Codex 信任需手动登记**：`install` 只打印 `mcpServerCommand`（`install --host mcp` 同时输出 `clientConfigs`），不自动改写宿主 MCP 列表；Codex 钩子信任须在 Codex 内手动确认。
- **Windows 不支持钩子与 WSL2 Docker 权限前提**：Windows 钩子安装会直接拒装并返回 `hooks_unsupported_on_windows`，请改用 `milestone-flow install --host mcp` 与 `milestone-flow doctor --host mcp --workspace <目录>`。Windows 上的手动模式容器审核通过 WSL2 Docker/Podman 桥接（可选 `--wsl-distro`）执行，请确保默认 WSL2 用户具备容器守护进程套接字访问权限（如加入 `docker` 组）；物理 Windows 11 + WSL2 Docker 端到端审核（纯 Node 与编译 `windows-x64.exe` 单文件，落库 `isolation_mode: "wsl2_docker"`）已完成真机实测。
- **AGY 钩子配置位于工作区内**：AGY 仅读取 `<工作区>/.agents/hooks.json`，处于模型可写目录内。
- **无沙箱宿主风险**：在未启用容器/沙箱隔离的宿主中，模型仍可能直接修改工作区文件（`mf_get_presentation` 会在验收前通过防 TOCTOU 摘要校验拦截漂移）。
- **公开包与单文件二进制覆盖范围**：本公开仓库（含 npm 发行包）与编译出的 `milestone-flow` 单文件二进制均覆盖统一 CLI（`version`/`setup`/`hook`/`install`/`uninstall`/`doctor`/`trim`/`mcp`/`plan validate`/`init`/`approve`/`review`/`accept`/`revoke`/`serve`/`open`/`status`/`stop`/`restart`/`upgrade`/`install-launcher`）、独立本地多项目 Web UI 控制台、五端薄钩子、手动模式人工审核/验收、跨平台多 CLI 审核方言、渐进式架构设计模板、本地 `stdio` MCP 服务与容器隔离模块。
- **手动模式检查隔离平台范围**：`milestone-flow review --pass --apply` 在 macOS 默认走 Seatbelt（`/usr/bin/sandbox-exec`、`network_policy: "none"`）；在 Linux（Docker/Podman）与 Windows（WSL2 Docker/Podman）上要求显式配置本地已预拉取的 `@sha256:` 固定摘要镜像（`plan.check_runtime.container_image` 或 `--check-image`，强制 `--pull=never`），未配置时 fail-closed 返回 `check_isolation_unavailable`。Linux Docker 与物理 Windows 11 + WSL2 Docker 均已完成真实容器端到端实测。
- **macOS 未公证内测包**：早期公测二进制未经 Apple Developer ID 签名公证；运行前请核对 `SHA256SUMS`，推荐本地源码构建或仅对已核验目录执行 `xattr -dr com.apple.quarantine <目录>`，切勿关闭 SIP 或全局 Gatekeeper。

---

## 本地校验、白名单导出与多平台构建

```sh
npm ci
npm run typecheck
npm run verify:export
npm run build:npm
npm run test:node
npm test

# 白名单导出、零回显泄漏扫描与 5 平台单文件构建（目标目录须为空且位于仓库外）
bun src/release/export.ts --out /绝对路径/导出目录
bun src/release/leak-scan.ts /绝对路径/导出目录
bun src/release/build.ts --out /绝对路径/构建目录 --targets all
```

本软件基于 [Apache License, Version 2.0](LICENSE) 开源。另见 [NOTICE](NOTICE) 与 [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)。
