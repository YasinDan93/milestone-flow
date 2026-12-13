# Changelog

All notable changes to **Milestone Flow** are documented in this file.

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
