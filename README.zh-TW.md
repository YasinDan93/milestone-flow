# Milestone Flow

[English](README.md) · [简体中文](README.zh-CN.md) · [變更日誌](CHANGELOG.md) · [架構決策紀錄 (ADR)](docs/adr/001-dual-db-budget-and-side-effect-fences.md) · [安全政策](SECURITY.md) · [開源授權 (Apache-2.0)](LICENSE)

**Milestone Flow** 是專為 AI-native 軟體交付打造的本機優先高可靠執行層，支援 **Claude Code**、**Codex CLI**、**Antigravity（AGY）**、**OpenCode** 與 **Cursor / Grok Build**。

它位於開發代理底層，提供可恢復的 SQLite 狀態機、雙帳本預算閘門與防竄改交付機制：

- **純本機執行與權限邊界**：零遙測、不上傳專案內容；CLI 與本機 `stdio` MCP 無網路監聽，按需啟動的獨立 Web UI 控制台（`milestone-flow serve`）僅繫結本機迴圈（`127.0.0.1`）並啟用依連接埠隔離的雙因子工作階段；絕不自動初始化或自動核准空白工作區；計畫核准與最終里程碑驗收始終保留給 Owner 於本機正式入口簽署。
- **雙帳本預算閘門與副作用圍欄**：專案帳本（`budget_reservations`）與控制面帳本（`account_reservations`）成對預留，搭配持久化 outbox 與外部效應義務圍欄（離線復原階段 **0 次模型呼叫**）。
- **防 TOCTOU SHA-256 與檔案權限綁定**：將已審查候選版本的檔案位元組與 POSIX 權限固化為 `candidate_digest`，若審查後出現任何變動，呈交檢核會立刻攔截並要求重新驗證（`candidate_reverification_required`）。
- **與既有第三方外掛／掛鉤完整隔離共存**：採用獨立指令名稱（`milestone-flow`）、環境變數（`MILESTONE_FLOW_HOME`）、資料目錄（`~/.milestone-flow`）、Codex 標記區塊（`# >>> milestone-flow <ns> >>>`）與 AGY 掛鉤群組（`milestone-flow`），在同一宿主下互不干擾。

---

## 快速上手（3 步驟）

需要 **Node.js ≥ 22.18**（建議 Node 24 LTS）或 **Bun ≥ 1.3.14**——零原生編譯相依、零 `postinstall` 腳本：

```sh
# 1. 透過 npm 全域安裝
npm install -g milestone-flow

# 2. 在目標專案目錄下先預覽、再套用自動偵測的 MCP + 宿主掛鉤設定
cd /絕對路徑/專案目錄
milestone-flow setup
milestone-flow setup --apply

# 3. 依輸出提示在宿主中登記 MCP（OpenCode 2.x 可直接於專案目錄下執行輸出的 `opencode mcp add ...` 指令，若僅裝桌面版會自動印出內建 `opencode-cli` 路徑），
#    再啟動本機 Web UI 控制台：
milestone-flow serve --workspace /絕對路徑/專案目錄 --open
```

`milestone-flow setup` 會離線自動偵測本機已安裝宿主與版本（含 macOS `OpenCode.app` 內建 `opencode-cli`），若工作區已繫結主體則自動沿用（僅於確認空白工作區時預設 `owner:local`），預設僅執行零寫入空跑預覽，`--apply` 嚴格委託既有 `install` 依序執行，不擅自修改使用者的 `opencode.json` 或 `AGENTS.md`。若將 OpenCode 由 `1.x` 升級至 `2.x`，請重跑 `milestone-flow setup --host opencode --apply` 將工作區外掛升級為 v2 API（OpenCode 2.x 中逾時後轉背景 `shellID` 之前景指令依 `background_command` 失敗關閉，不記入已完成觀測）。提示：`milestone-flow serve` 啟動的獨立控制台透過 Web UI 自主編排交付；薄宿主掛鉤（上下文注入與指令觀測落庫）僅在包含 `project_meta` 的正式／手動模式專案庫（例如 `milestone-flow init --apply` 初始化的工作區）上啟用，對獨立控制台工作區執行 `setup` 時 `notes` 會附帶 `standalone_console_hooks_require_project_meta`。

---

## 支援的宿主與版本區間矩陣

薄掛鉤採用**受限版本區間比對**（下表分別列出接受區間與實測版本）。若宣告的宿主版本超出接受區間，掛鉤會靜默停用（退出碼恆為 `0`、`stderr` 為空）。**注意**：掛鉤信任安裝時透過 `--host-version` 宣告的版本（`milestone-flow setup` 會自動偵測並填入），執行掛鉤時不會探測宿主實際版本。

| 宿主 | 矩陣修訂版 | 接受版本區間 | 實測版本 |
| --- | --- | --- | --- |
| Claude Code | `mf-claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` 且 `< 3.0.0` | `2.1.340` |
| Codex CLI | `mf-codex-cli-matrix-2026-12-10-v2` | `>= 0.174.0-alpha.17` 且 `< 0.175.0`（僅接受 `-alpha.N` 後綴） | `0.174.0-alpha.17` |
| Antigravity / AGY | `mf-agy-matrix-2026-12-10-v2` | `>= 1.4.10` 且 `< 2.0.0`，或 `>= 2.39.0` 且 `< 3.0.0` | `1.4.10`, `2.39.0` |
| OpenCode | `mf-opencode-matrix-2026-12-26-v2` | `>= 1.0.0` 且 `< 3.0.0`（macOS / Linux / Windows 原生支援） | `1.0.0`, `2.6.7` |
| Cursor / Grok Build | `mf-grokbuild-matrix-2026-12-20-v1` | `>= 1.0.0` 且 `< 2.0.0`（macOS / Linux / Windows 原生支援） | `1.0.67` |

執行 `milestone-flow --version` 可檢視內建版本矩陣。

---

## 安裝與安全設定

### 1. 透過 npm 安裝、下載單檔二進位檔或由原始碼執行

推薦使用 npm 全域安裝（需 **Node.js ≥ 22.18** 或 **Bun ≥ 1.3.14**，零原生編譯相依、零 `postinstall` 腳本）：

```sh
npm install -g milestone-flow
milestone-flow --version
```

亦可臨時體驗控制台（注意：持久化 `install` 與 `install-launcher` 會拒絕寫入臨時 `npx` 快取路徑，請先全域安裝或顯式指定 `--bin`）：

```sh
npx milestone-flow serve --open
```

升級既有 npm 安裝（先停服再升級重啟，避免 Windows 檔案鎖定或背景殘留舊版）：

```sh
milestone-flow stop
npm install -g milestone-flow@latest
milestone-flow restart
```

或自 GitHub Releases 下載零執行期相依的單檔二進位檔放置於 `~/.milestone-flow/bin/milestone-flow`（Windows 為 `%USERPROFILE%\.milestone-flow\bin\milestone-flow.exe`，macOS/Linux 請設定 `chmod +x`），亦可直接透過 **Bun ≥ 1.3.14** / **Node.js ≥ 22.18**（建議 Node 24 LTS）執行原始碼。

### 2. 先空跑檢視計畫，再加 `--apply` 寫入

`install`、`uninstall` 與 `trim` **預設僅輸出格式化 JSON 計畫，不寫入任何檔案**；確認無誤後再加上 `--apply`：

```sh
# 僅設定 MCP（Windows 或不需掛鉤的宿主建議使用；僅寫入 <MILESTONE_FLOW_HOME>/config/mcp.json 並輸出可直接貼上的 clientConfigs）
milestone-flow install --host mcp --workspace /絕對路徑/專案目錄 --principal owner:local
milestone-flow install --host mcp --workspace /絕對路徑/專案目錄 --principal owner:local --apply

# Claude Code（macOS/Linux；合併寫入 $CLAUDE_CONFIG_DIR/settings.json 或 ~/.claude/settings.json）
milestone-flow install --host claude-code --workspace /絕對路徑/專案目錄 --principal owner:local --host-version 2.1.340
milestone-flow install --host claude-code --workspace /絕對路徑/專案目錄 --principal owner:local --host-version 2.1.340 --apply

# Codex CLI（macOS/Linux；逐行維護 $CODEX_HOME/config.toml 或 ~/.codex/config.toml，逐位元組保留區塊外內容與 \r\n）
milestone-flow install --host codex --workspace /絕對路徑/專案目錄 --principal owner:local --host-version 0.174.0-alpha.17 --apply

# Antigravity / AGY（macOS/Linux；於 <工作區>/.agents/hooks.json 寫入獨立 "milestone-flow" 群組）
milestone-flow install --host agy --workspace /絕對路徑/專案目錄 --principal owner:local --host-version 1.4.10 --apply

# OpenCode（macOS/Linux/Windows；於 <工作區>/.opencode/plugins/milestone-flow.js 產生非同步零相依 ESM 外掛；2.x 輸出 v2 外掛 API，1.x 維持 v1 相容）
milestone-flow install --host opencode --workspace /絕對路徑/專案目錄 --principal owner:local --host-version 2.6.7 --apply

# Cursor / Grok Build（macOS/Linux/Windows；預設寫入 <工作區>/.grok/hooks/milestone-flow.json 記錄指令觀測，支援別名 `--host cursor`；加 `--legacy-cursor` 寫入 <工作區>/.cursor/hooks.json）
milestone-flow install --host grokbuild --workspace /絕對路徑/專案目錄 --principal owner:local --host-version 1.0.67 --apply
milestone-flow install --host cursor --workspace /絕對路徑/專案目錄 --principal owner:local --host-version 1.0.67 --legacy-cursor --apply
```

`--apply` 的安全保證：
- 掛鉤安裝、MCP 安裝與解除安裝共用 `<MILESTONE_FLOW_HOME>/config/install.lock`，於鎖內重讀並合併 `mcp.json`（上限 64 個工作區、65,536 位元組）。
- 修改既有宿主設定檔前，先建立 `0600` 權限時間戳備份（`<原路徑>.milestone-flow-backup-<UTC時間>`，同秒重名依序加 `-2`、`-3`）。
- 所有檔案寫入皆採同目錄 `O_EXCL | O_NOFOLLOW` 原子寫入（拒絕符號連結），並在寫入掛鉤設定後立即以對應宿主載入器自檢，失敗則自動回滾，不碰宿主設定檔。
- 僅產生獨立的 `<MILESTONE_FLOW_HOME>/config/mcp.json` 並印出 `mcpServerCommand`（`install --host mcp` 亦輸出 `clientConfigs`），**不會自動修改宿主的 MCP 清單**。
- **Windows 提醒**：**OpenCode**（`--host opencode`）與 **Cursor / Grok Build**（`--host grokbuild` / `--host cursor`，可選 `--legacy-cursor`）薄掛鉤原生支援 Windows、macOS 與 Linux；舊三端（`claude-code`、`codex`、`agy`）於 Windows 仍會於檢核與寫入前直接以退出碼 `2` 回傳 `hooks_unsupported_on_windows`，請對該三端改用 `milestone-flow install --host mcp`（已於 Windows 11 與持續 GitHub Actions Windows CI 驗證）。
- **Codex CLI、Grok Build 與舊版 Cursor 提醒**：
  - 安裝 Codex 或預設 Grok Build 專案掛鉤後，須於對應宿主內手動確認專案掛鉤信任（`codex_trust_required` / `grokbuild_trust_required`）。
  - 預設 **Grok Build** 掛鉤透過 `PostToolUse` 與 `PostToolUseFailure` 冪等記錄 `run_terminal_command` / `Bash` / `Shell` 指令觀測；因 Grok Build 目前會丟棄放行態 `UserPromptSubmit` 掛鉤的標準輸出，請搭配 `stdio` MCP（`mf_status`）讀取交付上下文（`grokbuild_context_via_mcp`）。
  - `--legacy-cursor` 寫入 `.cursor/hooks.json`（`sessionStart` 注入 `additional_context`，`afterShellExecution` 採失敗關閉原則記錄指令觀測）。若舊版 Cursor 的 `afterShellExecution` 載荷未提供整數退出碼，Milestone Flow 會失敗關閉（`exit_code_unavailable`）而不會猜測退出碼 0（`legacy_cursor_exit_code_caveat`），請搭配 `stdio` MCP 使用。

### 3. 手動登記本機 `stdio` MCP（6 個核心工具）

將 `install` 印出的 `mcpServerCommand` 依 [templates/mcp-configs/](templates/mcp-configs/) 範本登記到你的開發工具（OpenCode 2.x 使用 `opencode-v2.json` 或直接執行輸出的 `opencode mcp add` 指令，OpenCode 1.x 使用 `opencode.json`），並將通用代理規則（[templates/UNIVERSAL-AGENT-RULE.md](templates/UNIVERSAL-AGENT-RULE.md)）加入專案規則檔。針對從零設計或複雜交付，亦可選擇性附加 5 階段漸進式架構設計範本（[templates/DESIGN-ARCHITECT-SKILL.md](templates/DESIGN-ARCHITECT-SKILL.md)／[zh-CN](templates/DESIGN-ARCHITECT-SKILL.zh-CN.md)，於目標、技術棧／資料庫、UI 偏好、驗證指令與拆卡提供 3 項附優缺點之方案，並可選接唯讀記憶 MCP），透過 `milestone-flow plan validate` 預檢後再交由真人核准：

| 工具名稱 | 用途 | 是否寫入 | 模型呼叫 |
| --- | --- | --- | --- |
| `mf_status` | 檢視里程碑、卡片狀態、雙帳本剩餘額度、待人類決策與未決圍欄。 | 唯讀 | `0` |
| `mf_claim_card` | 在已核准執行與預算閘門內依 `idempotency_key` 領取下一張就緒卡。 | 是 | `0` |
| `mf_submit_candidate` | 檢核 `allowed_paths`、拒絕符號連結與內嵌密鑰、固化 SHA-256 與權限 `candidate_digest`。 | 是 | `0` |
| `mf_request_review` | 複驗磁碟未漂移、預留雙帳本 `overhead` 預算並寫入 D13 持久化 `review_outbox`。 | 是 | `0` |
| `mf_get_presentation` | 逐位元組與權限驗證已審查 `candidate_digest`（防 TOCTOU）後輸出待人類驗收清單。 | 唯讀 / 漂移圍欄 | `0` |
| `mf_recover` | 離線對帳復原未完成晉升、發送中 outbox、未決義務與跨庫孤兒預算鎖。 | 復原 | `0` |

### 4. 手動模式（無需安裝背景服務）

無需常駐背景服務，也無需在 Milestone Flow 內配置模型金鑰，僅透過統一 CLI 與本機 `stdio` MCP 即可完成完整交付流程：

```sh
# 1. 初始化獨立手動模式工作區（預設唯讀預覽，確認後於真實終端加上 --apply）
milestone-flow init --workspace /絕對路徑/專案目錄 --principal owner:local
milestone-flow init --workspace /絕對路徑/專案目錄 --principal owner:local --apply

# 2. 驗證里程碑計畫 JSON（嚴格唯讀：檢核結構、check_runtime 映像摘要與寫入範圍不重疊，代理可直接呼叫）
milestone-flow plan validate --plan /絕對路徑/plan.json --workspace /絕對路徑/專案目錄

# 3. 核准里程碑計畫 JSON（檢核寫入範圍不重疊；先預覽，再 --apply）
milestone-flow approve --workspace /絕對路徑/專案目錄 --principal owner:local --plan /絕對路徑/plan.json --apply

# 4. 編碼代理透過 stdio MCP 領卡、提交候選並請求人工審查
#    （mf_status / mf_claim_card / mf_submit_candidate / mf_request_review / mf_get_presentation / mf_recover）

# 5. 人類於真實終端審查待審卡片（預設零寫入預覽；--apply 於隔離快照中執行確定性檢查）
#    macOS 預設走 Seatbelt；Linux（Docker/Podman）與 Windows（WSL2 Docker/Podman）使用 plan.check_runtime.container_image 或 --check-image <repo>@sha256:...
milestone-flow review --workspace /絕對路徑/專案目錄 --principal owner:local --pass
milestone-flow review --workspace /絕對路徑/專案目錄 --principal owner:local --pass --apply
milestone-flow review --workspace /絕對路徑/專案目錄 --principal owner:local --pass --check-image node@sha256:<64位十六進位> --apply
milestone-flow review --workspace /絕對路徑/專案目錄 --principal owner:local --changes "請補齊邊界測試" --apply

# 6. 使用呈交回傳的完整 challenge_id（UUID）與終端提示的 8 位小寫十六進位摘要前綴簽收或退回重開指定卡片
milestone-flow accept --workspace /絕對路徑/專案目錄 --principal owner:local --accept
milestone-flow accept --workspace /絕對路徑/專案目錄 --principal owner:local --accept --challenge-id <完整UUID> --apply
milestone-flow accept --workspace /絕對路徑/專案目錄 --principal owner:local --changes "需返修" --reopen <card_id> --challenge-id <完整UUID> --apply

# 7. 隨時撤銷該工作區的 MCP 寫入授權
milestone-flow revoke --workspace /絕對路徑/專案目錄 --principal owner:local --apply
```

手動模式核心保證：
- **僅限真人終端裁決**：`init`、`approve`、`review`、`accept`、`revoke` 皆拒絕編碼代理環境變數標記與非 TTY 呼叫，將拒絕紀錄寫入稽核日誌，且必須人工輸入確認字詞（`yes`，最終驗收 `accept` 須輸入 `candidate_digest` 前 8 位小寫十六進位）。
- **凍結快照與多平台隔離檢查**：`review --pass --apply` 於由記憶體凍結位元組物化的暫存唯讀快照中執行卡片與套件檢查（含純記憶體 POSIX 符號連結鏈驗證）。macOS 預設透過 **Seatbelt**（`/usr/bin/sandbox-exec`、`network_policy: "none"`）執行；Linux（Docker/Podman）、Windows（WSL2 Docker/Podman）或顯式啟用時的 macOS 則依 `plan.check_runtime.container_image` 或 `--check-image <repo>@sha256:...` 於加固無特權容器（UID `65534`、`--pull=never`、`--network=none`、`--read-only`、`.milestone-flow` tmpfs 遮蔽、`noexec` `/tmp`，單次容器檢查逾時上限夾緊為 300 秒）中執行。絕不退回無沙箱執行；未設定映像摘要的 Linux／Windows 審查維持 fail-closed 回傳 `check_isolation_unavailable`。
- **不可變模式與跨庫對帳**：工作區模式登記於使用者級佔用庫（`~/.milestone-flow/control-occupancy/occupancy.sqlite`），與背景服務嚴格互斥；跨庫預算結算透過 `manual_settlement_journal` 持久化並可由 `mf_recover` 對帳復原。詳見 [ADR 005](docs/adr/005-manual-mode-and-human-review-boundaries.md)。

### 5. 獨立本機多專案 Web UI 控制台（`serve` / `open` / `status` / `stop` / `restart` / `upgrade` / `install-launcher`）

跨 macOS、Linux、Windows 啟動並管理零原生相依的本機迴圈控制台（基於內建 `node:http` 與內建 SQLite，無需額外執行期套件）：

```sh
# 1. 啟動獨立控制台（預設僅繫結 127.0.0.1:55556；加 --open 啟動後自動免貼上配對開啟）
milestone-flow serve --workspace /絕對路徑/專案目錄 --open

# 2. 隨時重新開啟 Web UI（免貼上自動配對；加 --autostart 於未啟動時自動背景拉起服務）
milestone-flow open --autostart

# 3. 檢視執行狀態與版本漂移、優雅停服、升級後重啟或檢視對應管道升級指引
milestone-flow status
milestone-flow stop
milestone-flow restart --open
milestone-flow upgrade

# 4. 選用：安裝一鍵桌面啟動器（雙擊自動執行 `milestone-flow open --autostart`，未執行時自動拉起服務；可用 `--app-dir` 自訂路徑；預設空跑預覽）
milestone-flow install-launcher
milestone-flow install-launcher --apply
```

獨立控制台核心特性：
- **雙語介面與三態主題**：支援**跟隨系統 / 亮色 / 暗色**即時切換（保留未儲存草稿與配對輸入）及中英文切換。
- **依連接埠雙因子持久工作階段與 HMAC 服務端身分驗證**：`HttpOnly; SameSite=Strict` Cookie 搭配依連接埠隔離的 `localStorage` `X-MF-Origin-Key` 標頭（防禦同機其他連接埠竊取 Cookie）、14 天滑動 / 30 天絕對效期、跨重啟嚴格 FIFO 32 工作階段上限、磁碟零明文密鑰、資料目錄獨佔單實例鎖（`console.lock`）、`milestone-flow open` 傳送憑證前零明文 HMAC-SHA256 服務端身分挑戰應答，以及零指令列參數喚起瀏覽器。
- **全域與專案分層設定及常駐內審**：區分本機全域預設（總並行數、語言、宿主席位範本、外審 CLI 目錄、審查標籤、本機 CLI 診斷）與稀疏專案覆寫；宿主獨立唯讀內審常駐開啟；按需疊加跨家族外審 CLI（**Claude Code**、**Codex CLI**、**Grok CLI**、**Antigravity** 或通用沙箱 CLI）並支援 0 token 本機模型自動發現；手動模式工作區嚴格隔離並拒接（`MANUAL_PROJECT_NOT_MANAGEABLE`）。
- **資料目錄優先順序**：`--data-dir` > `MILESTONE_FLOW_STANDALONE_DIR` > `$MILESTONE_FLOW_HOME/standalone`（預設 `~/.milestone-flow/standalone`）。

---

## 日常維運：`doctor`、`trim`、`uninstall` 與資料位置

所有 CLI 狀態皆存放於工作區外的 `$MILESTONE_FLOW_HOME`（預設 `~/.milestone-flow`）：
- `bin/milestone-flow` — 二進位檔位置
- `config/<host>-mf-<hash>.json` — 各宿主掛鉤設定
- `config/mcp.json` — 本機 stdio MCP 工作區綁定設定
- `logs/<host>-mf-<hash>.jsonl` — 僅記錄中繼資料的稽核日誌（嚴禁記錄提示詞、指令或輸出原文）
- `state/agy-mf-<hash>/` — AGY 各工作階段指紋與游標狀態
- `standalone/` — 獨立控制台狀態、獨佔 `console.lock`、控制 SQLite 與 `0600` 驗證／工作階段檔（可透過 `MILESTONE_FLOW_STANDALONE_DIR` 或 `--data-dir` 覆寫）

```sh
# 嚴格唯讀健康檢查（零寫入、零自動開通；檢查已裝掛鉤，無掛鉤時回退檢查 mcp.json，混合安裝可顯式傳 --host mcp）
milestone-flow doctor
milestone-flow doctor --host mcp --workspace /絕對路徑/專案目錄
milestone-flow doctor --host claude-code --workspace /絕對路徑/專案目錄

# 輪替超過 5 MiB 的一般稽核日誌並清除逾 30 天的 AGY 狀態檔（預設空跑）
milestone-flow trim
milestone-flow trim --audit-max-bytes 5242880 --agy-state-max-age-days 30 --apply

# 僅移除本工具宿主項目並先建立備份（保留 mcp.json、日誌與專案資料）
milestone-flow uninstall --host claude-code --workspace /絕對路徑/專案目錄 --apply
```

---

## 已知限制

- **版本區間與安裝時宣告信任**：掛鉤依上表區間比對，且信任安裝時宣告的 `--host-version` 而非探測宿主實際版本；宿主跨越區間上限後掛鉤會靜默停用，需待新版矩陣更新。
- **MCP 與 Codex 信任須手動登記**：`install` 僅印出 `mcpServerCommand`（`install --host mcp` 亦輸出 `clientConfigs`），不自動修改宿主 MCP 清單；Codex 掛鉤信任須於 Codex 內手動確認。
- **Windows 不支援掛鉤與 WSL2 Docker 權限前提**：Windows 掛鉤安裝會直接拒絕並回傳 `hooks_unsupported_on_windows`，請改用 `milestone-flow install --host mcp` 與 `milestone-flow doctor --host mcp --workspace <目錄>`。Windows 上的手動模式容器審查透過 WSL2 Docker／Podman 橋接（可選 `--wsl-distro`）執行，請確保預設 WSL2 使用者具備容器守護程序套接字存取權限（例如加入 `docker` 群組）；實體 Windows 11 + WSL2 Docker 端對端審查（純 Node 與編譯 `windows-x64.exe` 單檔，落庫 `isolation_mode: "wsl2_docker"`）已完成實機驗證。
- **AGY 掛鉤設定位於工作區內**：AGY 讀取 `<工作區>/.agents/hooks.json`，位於模型可寫目錄內。
- **無沙箱宿主風險**：在未啟用容器或沙箱隔離的宿主中，模型仍可能直接改動工作區檔案（`mf_get_presentation` 會於驗收前透過防 TOCTOU 摘要檢核攔截漂移）。
- **公開套件與單檔二進位檔覆蓋範圍**：本公開倉庫（含 npm 發行套件）與編譯產出的 `milestone-flow` 單檔二進位檔皆覆蓋統一 CLI（`version`/`setup`/`hook`/`install`/`uninstall`/`doctor`/`trim`/`mcp`/`plan validate`/`init`/`approve`/`review`/`accept`/`revoke`/`serve`/`open`/`status`/`stop`/`restart`/`upgrade`/`install-launcher`）、獨立本機多專案 Web UI 控制台、五端薄掛鉤、手動模式人工審查／驗收、跨平台多 CLI 審查方言、漸進式架構設計範本、本機 `stdio` MCP 服務與容器隔離模組。
- **手動模式檢查隔離平台範圍**：`milestone-flow review --pass --apply` 於 macOS 預設透過 Seatbelt（`/usr/bin/sandbox-exec`、`network_policy: "none"`）執行；於 Linux（Docker/Podman）與 Windows（WSL2 Docker/Podman）要求顯式指定本機已預先拉取之 `@sha256:` 固定摘要映像（`plan.check_runtime.container_image` 或 `--check-image`，強制 `--pull=never`），未設定時 fail-closed 回傳 `check_isolation_unavailable`。Linux Docker 與實體 Windows 11 + WSL2 Docker 均已完成真實容器端對端驗證。
- **macOS 未公證測試版**：早期測試版二進位檔未經 Apple Developer ID 簽章與公證；執行前請核對 `SHA256SUMS`，建議自原始碼本機建置或僅對已驗證目錄執行 `xattr -dr com.apple.quarantine <目錄>`，請勿關閉 SIP 或全域 Gatekeeper。

---

## 建置、匯出與防外洩門禁

```sh
npm ci
npm run typecheck
npm run verify:export
npm run build:npm
npm run test:node
npm test

# 白名單匯出、零回顯外洩掃描與 5 平台單檔建置（目標目錄須為空且位於倉庫外）
bun src/release/export.ts --out /絕對路徑/匯出目錄
bun src/release/leak-scan.ts /絕對路徑/匯出目錄
bun src/release/build.ts --out /絕對路徑/建置目錄 --targets all
```

本專案採 [Apache License, Version 2.0](LICENSE) 授權，詳見 [NOTICE](NOTICE) 與 [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)。
