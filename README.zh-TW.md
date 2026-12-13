# Milestone Flow

[English](README.md) · [简体中文](README.zh-CN.md) · [變更日誌](CHANGELOG.md) · [架構決策紀錄 (ADR)](docs/adr/001-dual-db-budget-and-side-effect-fences.md) · [安全政策](SECURITY.md) · [開源授權 (Apache-2.0)](LICENSE)

**Milestone Flow** 是專為 AI-native 軟體交付打造的本機優先高可靠執行層，支援 **Claude Code**、**Codex CLI** 與 **Antigravity（AGY）**。

它位於開發代理底層，提供可恢復的 SQLite 狀態機、雙帳本預算閘門與防竄改交付機制：

- **純本機執行與權限邊界**：CLI 與本機 `stdio` MCP 服務無背景網路監聽、不上傳專案內容；絕不自動初始化或自動核准空白工作區；計畫核准與最終里程碑驗收始終保留給 Owner 於本機正式入口簽署。
- **雙帳本預算閘門與副作用圍欄**：專案帳本（`budget_reservations`）與控制面帳本（`account_reservations`）成對預留，搭配持久化 outbox 與外部效應義務圍欄（離線復原階段 **0 次模型呼叫**）。
- **防 TOCTOU SHA-256 與檔案權限綁定**：將已審查候選版本的檔案位元組與 POSIX 權限固化為 `candidate_digest`，若審查後出現任何變動，呈交檢核會立刻攔截並要求重新驗證（`candidate_reverification_required`）。
- **與既有第三方外掛／掛鉤完整隔離共存**：採用獨立指令名稱（`milestone-flow`）、環境變數（`MILESTONE_FLOW_HOME`）、資料目錄（`~/.milestone-flow`）、Codex 標記區塊（`# >>> milestone-flow <ns> >>>`）與 AGY 掛鉤群組（`milestone-flow`），在同一宿主下互不干擾。

---

## 支援的宿主與版本區間矩陣

薄掛鉤採用**受限版本區間比對**（下表分別列出接受區間與實測版本）。若宣告的宿主版本超出接受區間，掛鉤會靜默停用（退出碼恆為 `0`、`stderr` 為空）。**注意**：掛鉤信任安裝時透過 `--host-version` 宣告的版本，執行掛鉤時不會探測宿主實際版本。

| 宿主 | 矩陣修訂版 | 接受版本區間 | 實測版本 |
| --- | --- | --- | --- |
| Claude Code | `mf-claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` 且 `< 3.0.0` | `2.1.340` |
| Codex CLI | `mf-codex-cli-matrix-2026-12-10-v2` | `>= 0.174.0-alpha.17` 且 `< 0.175.0`（僅接受 `-alpha.N` 後綴） | `0.174.0-alpha.17` |
| Antigravity / AGY | `mf-agy-matrix-2026-12-10-v2` | `>= 1.4.10` 且 `< 2.0.0`，或 `>= 2.39.0` 且 `< 3.0.0` | `1.4.10`, `2.39.0` |

執行 `milestone-flow --version` 可檢視內建版本矩陣。

---

## 安裝與安全設定

### 1. 取得單檔二進位檔（或由原始碼執行）

下載對應平台的單檔二進位檔並放置於 `~/.milestone-flow/bin/milestone-flow`（Windows 為 `%USERPROFILE%\.milestone-flow\bin\milestone-flow.exe`，macOS/Linux 請設定 `chmod +x`），或直接透過 **Bun ≥ 1.3.14** / **Node.js ≥ 22.18**（建議 Node 24 LTS）執行原始碼：

```sh
milestone-flow --version
```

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
```

`--apply` 的安全保證：
- 掛鉤安裝、MCP 安裝與解除安裝共用 `<MILESTONE_FLOW_HOME>/config/install.lock`，於鎖內重讀並合併 `mcp.json`（上限 64 個工作區、65,536 位元組）。
- 修改既有宿主設定檔前，先建立 `0600` 權限時間戳備份（`<原路徑>.milestone-flow-backup-<UTC時間>`，同秒重名依序加 `-2`、`-3`）。
- 所有檔案寫入皆採同目錄 `O_EXCL | O_NOFOLLOW` 原子寫入（拒絕符號連結），並在寫入掛鉤設定後立即以對應宿主載入器自檢，失敗則自動回滾，不碰宿主設定檔。
- 僅產生獨立的 `<MILESTONE_FLOW_HOME>/config/mcp.json` 並印出 `mcpServerCommand`（`install --host mcp` 亦輸出 `clientConfigs`），**不會自動修改宿主的 MCP 清單**。
- **Windows 提醒**：Windows 不支援安裝三端掛鉤，執行掛鉤安裝會於檢核與寫入前直接以退出碼 `2` 回傳 `hooks_unsupported_on_windows`；請改用 `milestone-flow install --host mcp`（已於實體 Windows 11 實機驗證純 Node MCP 安裝、6 工具 stdio 握手與 `windows-x64.exe` 建置；Windows GitHub Actions 冒煙待首推實跑）。
- **Codex CLI 提醒**：安裝完成後需於 Codex 內手動確認掛鉤信任（輸出 `notes` 含 `codex_trust_required`）。

### 3. 手動登記本機 `stdio` MCP（6 個核心工具）

將 `install` 印出的 `mcpServerCommand` 依 [templates/mcp-configs/](templates/mcp-configs/) 範本登記到你的開發工具，並將約 15 行的通用代理規則（[templates/UNIVERSAL-AGENT-RULE.md](templates/UNIVERSAL-AGENT-RULE.md)）加入專案規則檔：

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

# 2. 核准里程碑計畫 JSON（檢核寫入範圍不重疊；先預覽，再 --apply）
milestone-flow approve --workspace /絕對路徑/專案目錄 --principal owner:local --plan /絕對路徑/plan.json --apply

# 3. 編碼代理透過 stdio MCP 領卡、提交候選並請求人工審查
#    （mf_status / mf_claim_card / mf_submit_candidate / mf_request_review / mf_get_presentation / mf_recover）

# 4. 人類於真實終端審查待審卡片（預設零寫入預覽；--apply 於 macOS Seatbelt 隔離快照中執行確定性檢查）
milestone-flow review --workspace /絕對路徑/專案目錄 --principal owner:local --pass
milestone-flow review --workspace /絕對路徑/專案目錄 --principal owner:local --pass --apply
milestone-flow review --workspace /絕對路徑/專案目錄 --principal owner:local --changes "請補齊邊界測試" --apply

# 5. 使用呈交回傳的 challenge_id 與 8 位小寫十六進位摘要前綴簽收或退回重開指定卡片
milestone-flow accept --workspace /絕對路徑/專案目錄 --principal owner:local --accept
milestone-flow accept --workspace /絕對路徑/專案目錄 --principal owner:local --accept --challenge-id <id> --apply
milestone-flow accept --workspace /絕對路徑/專案目錄 --principal owner:local --changes "需返修" --reopen <card_id> --challenge-id <id> --apply

# 6. 隨時撤銷該工作區的 MCP 寫入授權
milestone-flow revoke --workspace /絕對路徑/專案目錄 --principal owner:local --apply
```

手動模式核心保證：
- **僅限真人終端裁決**：`init`、`approve`、`review`、`accept`、`revoke` 皆拒絕編碼代理環境變數標記與非 TTY 呼叫，將拒絕紀錄寫入稽核日誌，且必須人工輸入確認字詞（`yes`，最終驗收 `accept` 須輸入 `candidate_digest` 前 8 位小寫十六進位）。
- **凍結快照與 Seatbelt 隔離檢查**：macOS 下 `review --pass --apply` 於由記憶體凍結位元組物化的暫存快照中透過 **Seatbelt**（`/usr/bin/sandbox-exec`）執行卡片與套件檢查，嚴格限定 `network_policy: "none"`、純記憶體 POSIX 符號連結鏈驗證，並由核心阻斷對活工作區與控制庫的讀寫，絕不退回無沙箱執行；Linux 與 Windows 隔離檢查於目標主機驗證前維持 fail-closed（回傳 `check_isolation_unavailable`）。
- **不可變模式與跨庫對帳**：工作區模式登記於使用者級佔用庫（`~/.milestone-flow/control-occupancy/occupancy.sqlite`），與背景服務嚴格互斥；跨庫預算結算透過 `manual_settlement_journal` 持久化並可由 `mf_recover` 對帳復原。詳見 [ADR 005](docs/adr/005-manual-mode-and-human-review-boundaries.md)。

---

## 日常維運：`doctor`、`trim`、`uninstall` 與資料位置

所有 CLI 狀態皆存放於工作區外的 `$MILESTONE_FLOW_HOME`（預設 `~/.milestone-flow`）：
- `bin/milestone-flow` — 二進位檔位置
- `config/<host>-mf-<hash>.json` — 各宿主掛鉤設定
- `config/mcp.json` — 本機 stdio MCP 工作區綁定設定
- `logs/<host>-mf-<hash>.jsonl` — 僅記錄中繼資料的稽核日誌（嚴禁記錄提示詞、指令或輸出原文）
- `state/agy-mf-<hash>/` — AGY 各工作階段指紋與游標狀態

```sh
# 嚴格唯讀健康檢查（零寫入、零自動開通）
milestone-flow doctor
milestone-flow doctor --host claude-code --workspace /絕對路徑/專案目錄

# 輪替超過 5 MiB 的一般稽核日誌並清除逾 30 天的 AGY 狀態檔（預設空跑）
milestone-flow trim
milestone-flow trim --audit-max-bytes 5242880 --agy-state-max-age-days 30 --apply

# 僅移除本工具宿主項目並先建立備份（保留 mcp.json、日誌與專案資料）
milestone-flow uninstall --host claude-code --workspace /絕對路徑/專案目錄 --apply
```

---

## 已知限制（v0.1.0）

- **版本區間與安裝時宣告信任**：掛鉤依上表區間比對，且信任安裝時宣告的 `--host-version` 而非探測宿主實際版本；宿主跨越區間上限後掛鉤會靜默停用，需待新版矩陣更新。
- **MCP 與 Codex 信任須手動登記**：`install` 僅印出 `mcpServerCommand`（`install --host mcp` 亦輸出 `clientConfigs`），不自動修改宿主 MCP 清單；Codex 掛鉤信任須於 Codex 內手動確認。
- **Windows 不支援掛鉤與 WSL2 Docker 權限前提**：Windows 掛鉤安裝會直接拒絕並回傳 `hooks_unsupported_on_windows`，請改用 `milestone-flow install --host mcp`（已於實體 Windows 11 實機驗證純 Node 安裝、6 工具 stdio 握手與 `windows-x64.exe` 單檔建置）。公開套件內的容器隔離模組（`src/platform/container/`）提供 WSL2 Docker 橋接能力，透過 WSL2 執行容器檢查時請確保預設使用者具備 `/var/run/docker.sock` 存取權限（例如加入 `docker` 群組）；手動模式 `review --pass --apply` 於 Linux 與 Windows 上的隔離檢查目前維持拒跑（`check_isolation_unavailable`），待後續版本接入容器後端後開放。
- **AGY 掛鉤設定位於工作區內**：AGY 讀取 `<工作區>/.agents/hooks.json`，位於模型可寫目錄內。
- **無沙箱宿主風險**：在未啟用容器或沙箱隔離的宿主中，模型仍可能直接改動工作區檔案（`mf_get_presentation` 會於驗收前透過防 TOCTOU 摘要檢核攔截漂移）。
- **公開套件與單檔二進位檔覆蓋範圍**：本公開倉庫與編譯產出的 `milestone-flow` 單檔二進位檔皆覆蓋統一 CLI（`version`/`hook`/`install`/`uninstall`/`doctor`/`trim`/`mcp`/`init`/`approve`/`review`/`accept`/`revoke`）、三端薄掛鉤、手動模式人工審查/驗收、本機 `stdio` MCP 服務與容器隔離模組。
- **手動模式檢查隔離平台範圍**：`milestone-flow review --pass --apply` 目前於 macOS 透過 Seatbelt（`/usr/bin/sandbox-exec`、`network_policy: "none"`）執行凍結快照檢查；Linux 與 Windows 隔離檢查於目標主機驗證完成前維持拒跑（`check_isolation_unavailable`）。
- **macOS 未公證測試版**：早期測試版二進位檔未經 Apple Developer ID 簽章與公證；執行前請核對 `SHA256SUMS`，建議自原始碼本機建置或僅對已驗證目錄執行 `xattr -dr com.apple.quarantine <目錄>`，請勿關閉 SIP 或全域 Gatekeeper。

---

## 建置、匯出與防外洩門禁

```sh
npm ci
npm run typecheck
npm run verify:export
npm run test:node
npm test

# 白名單匯出、零回顯外洩掃描與 5 平台單檔建置（目標目錄須為空且位於倉庫外）
bun src/release/export.ts --out /絕對路徑/匯出目錄
bun src/release/leak-scan.ts /絕對路徑/匯出目錄
bun src/release/build.ts --out /絕對路徑/建置目錄 --targets all
```

本專案採 [Apache License, Version 2.0](LICENSE) 授權，詳見 [NOTICE](NOTICE) 與 [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)。
