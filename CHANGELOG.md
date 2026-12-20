# Changelog

All notable changes to **Milestone Flow** are documented in this file.

## [0.4.0] - 2026-12-20

### Added
- **Official npm Package Distribution (`npm install -g milestone-flow` / `npx milestone-flow`)**:
  - Added pure ESM npm compilation (`npm run build:npm` / `prepack` via TypeScript `rewriteRelativeImportExtensions`, emitting `dist/` + `#!/usr/bin/env node` `bin/milestone-flow.mjs`) with a strict `"files"` whitelist and zero `postinstall` scripts, running natively inside `node_modules` on Node.js `>=22.18` and Bun `>=1.3.14` across macOS, Linux, and Windows.
  - Added installation channel detection (`binary` / `npm` / `npx` / `source`) so `install --host mcp` and `install-launcher` automatically resolve stable global npm shims on disk while refusing to persist ephemeral `_npx` / `bunx` / `pnpm dlx` / `yarn dlx` cache paths unless `--bin` is explicitly provided.
- **Upgrade & Service Lifecycle Commands (`status`, `stop`, `restart`, `upgrade`)**:
  - `milestone-flow status` inspects live `/api/v1/health` and `console-state.json` over direct loopback TCP (bypassing `HTTP_PROXY`/`ALL_PROXY`), reporting `cli_version`, `running_version`, `install_channel`, and `version_mismatch`.
  - `milestone-flow stop` verifies server identity via zero-secret HMAC-SHA256 `/api/v1/host/server-proof` before calling authenticated `POST /api/v1/host/shutdown` on `v0.4.0+` instances (with HMAC-verified `SIGTERM` fallback for `v0.3.0` instances on macOS/Linux, and explicit PID manual-stop guidance on Windows for pre-`0.4.0` instances) and waiting for `console.lock` release.
  - `milestone-flow restart` preserves the running console's non-default port (pre-checking any explicitly requested new port before stopping), cleanly stops the previous instance, spawns the updated CLI in the background with bounded startup-timeout cleanup, waits for readiness, and optionally opens the browser (`--open`).
  - `milestone-flow upgrade` outputs exact channel-specific upgrade commands and live version-drift diagnostics without silently mutating installed binaries.
- **One-Click Auto-Start Desktop Launchers & Web UI Version Badge**:
  - Added `milestone-flow open --autostart` (with concurrent double-click race adoption and PID-reuse crash recovery via `birth_identity` + unreachable loopback reclamation), wired into macOS `.app`, Linux `.desktop`, and Windows `.cmd` desktop launchers so double-clicking automatically starts the background console when stopped before opening the browser.
  - Web UI header now displays the live console version and installation channel badge (`v0.4.0 · npm` / `binary`).

### Improved
- **Windows & macOS Launcher Hardening**:
  - macOS `.app` launcher prepends the CLI and Node runtime directories to `PATH` so global npm installs (`Homebrew` / `nvm` / `fnm`) launch reliably from Finder and Spotlight.
  - Windows `.cmd` launcher uses `setlocal DisableDelayedExpansion` and `set "MF_BIN=..."` / `call "%%MF_BIN%%"` indirection so paths containing `%`, `^`, `&`, `!`, or spaces survive verbatim without `%` double-expansion and propagate exit codes cleanly.
- **Automated Release Notes & CI npm Verification**:
  - Added `src/release/extract-release-notes.ts` and updated `.github/workflows/release.yml` to automatically generate English GitHub Release Notes directly from `CHANGELOG.md`.
  - Added end-to-end `build:npm` → `npm pack` → isolated `npm install` → CLI execution smoke checks across macOS, Linux, and Windows in `.github/workflows/ci.yml`.

## [0.3.0] - 2026-12-19

### Added
- **Standalone Local Multi-Project Web UI Console (`milestone-flow serve`, `open`, `install-launcher`)**:
  - Cross-OS, zero-native loopback HTTP console built on Node.js `node:http` and built-in SQLite (`node:sqlite` / `bun:sqlite`), running cleanly on macOS, Linux, Windows, and 5-target compiled single-file binaries.
  - Built-in bilingual Web UI (`zh-CN` / `en`) featuring a 3-mode **System / Light / Dark** theme switcher that preserves unsaved settings drafts and pairing inputs across theme changes.
  - **Port-bound two-factor persistent browser sessions, single-instance lock & HMAC server proof**: `HttpOnly; SameSite=Strict` cookie paired with a port-isolated `localStorage` `X-MF-Origin-Key` header (defending against cross-port localhost cookie hijacking), 14-day sliding / 30-day absolute expiry, strict FIFO 32-session cap preserved across restarts and legacy file upgrades, zero plaintext tokens/keys/CSRF secrets on disk, fail-closed persistence checks, exclusive per-data-directory `console.lock` single-instance enforcement, zero-secret HMAC-SHA256 server identity challenge-response before `milestone-flow open` sends credentials, immediate invalidation on control credential rotation, and zero-argv browser launch (macOS `osascript -` stdin; Linux/Windows `0600` local HTML redirect trampoline).
  - Cross-OS desktop launcher installer (`milestone-flow install-launcher [--apply]`) generating a macOS `.app` bundle, Linux XDG `.desktop` entry, or Windows UTF-8 (`chcp 65001`) `.cmd` launcher honoring `$MILESTONE_FLOW_HOME`, with dry-run preview by default, symlink refusal, and safe argument escaping.
- **Global vs. Project Settings Split, Always-On Internal Review & Project Management**:
  - Separated machine-wide defaults (global concurrency, UI locale, host role seat templates, external reviewer CLI catalog, review tags, local CLI diagnostics) from sparse per-project overrides, with UI project add, drag-to-reorder, non-destructive remove (never deleting workspace files), host configuration proposals, and automatic 7-day acceptance presentation renewal.
  - Always-on host independent read-only internal review (`internal_review_seat` permanently enabled across UI, config normalization, plan approval, and execution, with backwards-compatible normalization of legacy `enabled: false` fields).
  - Full external reviewer pool routing (`seat_id`, adapter, model, reasoning effort, purpose, `round_robin` / `priority` / `tag_priority` policies) frozen into plans and preserved across execution, recovery, and reverification.
- **Cross-OS Multi-CLI Reviewer Dialects & Zero-Token Model Discovery**:
  - Built-in isolated read-only reviewer dialects for **Claude Code**, **Codex CLI**, **Grok CLI**, and **Antigravity (AGY)** plus declarative `generic_sandboxed` third-party CLI support.
  - Zero-token local CLI model and reasoning-effort discovery integrated with local adapter probing.

### Improved
- **Review Evidence, Path Hardening & Circuit Breakers**:
  - Fail-closed rejection of all C0 control bytes and DEL (allowing only TAB, LF, CR) in review evidence checks and byte-exact CRLF/LF unified diff reconstruction for large/deleted files.
  - Hardened reviewer isolation against hardlinks (`nlink > 1`), case-insensitive/inode `denied_read_paths` bypasses, and APFS/Unicode homoglyph path bypasses on `.agents` / `.gemini`.
  - Upgraded runtime violation revocations to adapter-family circuit breakers (blocking carry-over across minor CLI upgrades until re-qualified).

## [0.2.0] - 2026-12-13

### Added
- **MCP-Only Diagnostics (`milestone-flow doctor --host mcp --workspace <dir>`)**:
  - `doctor` now supports `--host mcp --workspace <dir>` for strictly read-only verification of `mcp.json` workspace bindings without requiring host hooks.
  - Bare `milestone-flow doctor` inspects installed hook configs and falls back to `mcp.json` bindings when no hook configs are installed (in mixed hook + MCP installations, pass `--host mcp --workspace <dir>` to inspect MCP bindings directly); usage help clarifies paired `--host`/`--workspace` syntax.
  - Reads project SQLite state through an ephemeral private copy (`PRAGMA query_only = ON`), guaranteeing zero `-wal`/`-shm` sidecar writes to inspected WAL workspaces.
- **Read-Only Plan Validation (`milestone-flow plan validate`)**:
  - New `milestone-flow plan validate --plan <file> [--workspace <dir>]` CLI performs strictly read-only, zero-probe schema, pinned `check_runtime` image digest, non-array `integration_checks` rejection, >300s container timeout warning, and manual non-overlapping write-scope validation (callable directly by coding agents prior to Owner approval).
  - Fails fast with zero secret echo (`milestone_id: null`, `summary: null`) across the full `leak-scan` secret marker set.
- **Progressive 5-Stage Design Architect Templates (`templates/DESIGN-ARCHITECT-SKILL.{md,zh-CN.md}`)**:
  - Optional bilingual skill templates guiding coding agents through progressive project design (goals, tech stack/DB/architecture, UI & visual preferences, check commands, and card breakdown) with 3 curated options + pros/cons per decision and optional vendor-agnostic Memory-MCP preference lookup before running `plan validate`.
  - Updated `templates/UNIVERSAL-AGENT-RULE.{md,zh-CN.md}` to reference the optional Design Architect template and `plan validate`.
- **Linux (Docker/Podman) & Windows (WSL2 Docker/Podman) Manual Review Check Isolation**:
  - Added optional `check_runtime` (`container_image`, optional `runtime`: `"docker" | "podman"`) schema to milestone plans (preserving existing `plan_digest` hashes when omitted) and `--check-image` / `--check-runtime` / `--wsl-distro` CLI flags on `milestone-flow review --pass`.
  - Wired hardened rootless UID `65534` container execution (`--pull=never`, `--network=none`, `--read-only`, `:ro` ephemeral snapshot with `.milestone-flow` tmpfs masking, `noexec` `/tmp`, Windows drive/backslash path and symlink remapping to `/workspace/...`, and container check timeouts clamped to at most 300s) into manual card and package checks on Linux, Windows (live-verified on physical Windows 11 + WSL2 Docker), and opt-in macOS, while keeping macOS Seatbelt as the default and fail-closed `check_isolation_unavailable` when unconfigured.
  - Persists the exact executed `isolation_mode` (`macos_seatbelt`, `container_docker`, `container_podman`, `wsl2_docker`, `wsl2_podman`) on both passing and failing `verification_receipts`.

### Improved
- **Container Timeout Cleanup & Cross-Runtime SQLite Hardening**:
  - Added post-`rm -f` `ps -a` verification confirming timed-out containers are genuinely absent and tightened comma-separated `--link` alias parsing for deterministic cleanup (`src/platform/container/container-runner.ts`).
  - Added strict validation for fully-backfilled `SQLITE_FCNTL_PERSIST_WAL` 0-byte WAL snapshots under Bun (`src/application/workspace-occupancy.ts`) while continuing to reject missing WAL files or uncheckpointed frames.
- **Release & Docs Polish**:
  - Unified GitHub Release title in `.github/workflows/release.yml` to bare tag format (`--title "${GITHUB_REF_NAME}"`) and cleaned up ADR 003 title wording.

## [0.1.0] - 2026-12-13

### Added
- **Unified `milestone-flow` CLI (`src/cli/main.ts`)**:
  - `version` / `--version` displaying exact supported host version matrices.
  - `hook <claude-code|codex|agy>` fail-closed thin host hook dispatcher (always exit code `0`, empty `stderr`).
  - `install` / `uninstall` with dry-run JSON plan by default, `--apply` atomic writes (`O_EXCL | O_NOFOLLOW`), `0600` timestamped host config backups (`-2`/`-3` suffixes), post-write loader verification with rollback, and non-destructive coexistence with existing third-party host hooks and plugins.
  - Strictly read-only `doctor` verifying config validity, bounded version matrices, host registrations, binary executability, and workspace authorization status.
  - `trim` enforcing disk and audit log caps (symlink-safe rotation of oversized `.jsonl` logs and expiration of stale AGY conversation states).
  - `mcp` launching the zero-network local `stdio` JSON-RPC 2.0 MCP server.
- **Manual Mode — Human-Only Terminal Authority (`init`, `approve`, `review`, `accept`, `revoke`)**:
  - End-to-end milestone delivery without a background daemon or model API keys inside Milestone Flow.
  - Interactive TTY enforcement refusing coding-agent environment markers and logging refusals to metadata-only audit logs.
  - Per-user occupancy store (`~/.milestone-flow/control-occupancy/occupancy.sqlite`), non-overlapping write-scope approval, frozen-snapshot **macOS Seatbelt** (`/usr/bin/sandbox-exec`, `network_policy: "none"`) check isolation, persistent drift invalidation, durable cross-store settlement journal (`manual_settlement_journal`), and 8-character digest-prefix final acceptance confirmation.
- **Three Host Thin Hooks (`src/host/{claude-code,codex,agy}/`)**:
  - **Claude Code (`>= 2.1.340` and `< 3.0.0`)**: `UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure` (strict `Exit code 1..255` parsing from hook stdin without reading session transcripts).
  - **Codex CLI (`>= 0.174.0-alpha.17` and `< 0.175.0`, `-alpha.N` suffix only)**: `UserPromptSubmit`, `PostToolUse` (verified transcript reading inside `CODEX_HOME`, line-preserving TOML marker blocks preserving `\r\n`).
  - **Antigravity / AGY (`>= 1.4.10` and `< 2.0.0`, or `>= 2.39.0` and `< 3.0.0`)**: `--event PreInvocation|Stop`, strict protojson output (`injectSteps` or `{}`), per-conversation fingerprint deduplication, single supersede notice on revocation, save-state-before-inject, and deferred `transcript_full.jsonl` parsing with cursor advancement.
- **Local `stdio` MCP Server & 6 Core Business Tools (`src/mcp/`)**:
  - `mf_status`, `mf_claim_card`, `mf_submit_candidate`, `mf_request_review`, `mf_get_presentation`, and `mf_recover` backed by SQLite state transitions, dual-DB budget reservations, anti-TOCTOU SHA-256 + file-mode digest verification, and offline crash recovery.
- **Hardened Container & WSL2 Isolation Primitives (`src/platform/container/`)**:
  - Pinned digest image enforcement, rootless UID `65534`, read-only root/workspace mounts, `.milestone-flow` tmpfs masking, `noexec` `/tmp`, `--network=none`, verified local daemon endpoint pinning, WSL2 Docker bridge, and confirmed timeout cleanup.
- **Cross-Runtime SQLite & Release Pipeline (`src/storage/sqlite-compat.ts`, `src/release/`)**:
  - Runtime-agnostic SQLite driver (`bun:sqlite` under Bun `>=1.3.14`, `node:sqlite` under Node.js `>=22.18`) and embedded SQL schemas enabling 5-target Bun single-file compilation (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`) with merged `SHA256SUMS`.
  - Whitelist OSS exporter (`MANIFEST.sha256`), zero-echo 6-category leak scanner, and 3-OS GitHub Actions CI & tag release workflows.
- **Open-Source Governance & Docs**: Apache-2.0 `LICENSE`, `NOTICE`, `THIRD-PARTY-LICENSES.md`, `SECURITY.md`, `CONTRIBUTING.md`, 5 ADRs (`001`–`005`), MCP config templates, universal agent rule templates (`en`, `zh-CN`), and trilingual READMEs (`en`, `zh-CN`, `zh-TW`).
