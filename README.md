# Milestone Flow

[简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · [Changelog](CHANGELOG.md) · [Architecture Decisions](docs/adr/001-dual-db-budget-and-side-effect-fences.md) · [Security](SECURITY.md) · [License (Apache-2.0)](LICENSE)

**Milestone Flow** is a local-first execution runtime for AI-native software delivery across **Claude Code**, **Codex CLI**, **Antigravity (AGY)**, **OpenCode**, and **Cursor / Grok Build**.

It provides the deterministic state machine and verification layer underneath your coding assistant:

- **Local-only execution & authority boundary**: Runs strictly on your machine with zero telemetry. CLI and `stdio` MCP run with zero network listeners, while the opt-in standalone Web UI console (`milestone-flow serve`) binds strictly to loopback (`127.0.0.1`) with port-bound two-factor browser sessions. Blank workspaces are never auto-initialized or auto-approved; plan approval and final milestone acceptance remain Owner-only actions outside AI/MCP tools.
- **Dual-DB budget gate & side-effect fences**: Paired reservations across project (`budget_reservations`) and control (`account_reservations`) SQLite ledgers, plus durable outbox and external-effect obligation fences (`0` model calls on recovery).
- **Anti-TOCTOU SHA-256 + mode candidate binding**: Freezes reviewed file bytes and POSIX modes into a canonical `candidate_digest` and flags `candidate_reverification_required` on any post-review drift.
- **Independent coexistence**: Uses its own command (`milestone-flow`), env var (`MILESTONE_FLOW_HOME`), data root (`~/.milestone-flow`), Codex markers (`# >>> milestone-flow <ns> >>>`), and AGY hook group (`milestone-flow`), coexisting cleanly alongside existing third-party hooks and plugins on the same host.

---

## Quick Start (3 Steps)

Requires **Node.js ≥ 22.18** (Node 24 LTS recommended) or **Bun ≥ 1.3.14** — zero native addons, zero `postinstall` scripts:

```sh
# 1. Install globally from npm
npm install -g milestone-flow

# 2. Inside your repository, preview then apply auto-detected MCP + host hook setup
cd /abs/path/to/repo
milestone-flow setup
milestone-flow setup --apply

# 3. Register the printed MCP command in your host (for OpenCode 2.x, run the printed `opencode mcp add ...` command inside your repository directory; when installed via macOS Desktop only, `setup` prints the bundled `opencode-cli` path),
#    then launch the local Web UI console:
milestone-flow serve --workspace /abs/path/to/repo --open
```

`milestone-flow setup` auto-detects installed hosts (including macOS `OpenCode.app`'s bundled `opencode-cli`), reuses any existing workspace principal (defaulting to `owner:local` only on blank workspaces), runs a zero-write dry-run preview by default, and delegates `--apply` strictly to `install` without mutating your host's `opencode.json` or `AGENTS.md`. If you upgrade OpenCode from `1.x` to `2.x`, re-run `milestone-flow setup --host opencode --apply` to upgrade the workspace plugin to the v2 API (in OpenCode 2.x, timed-out foreground commands that transition to background `shellID` fail closed as `background_command`). Note: `milestone-flow serve` runs autonomous delivery through the standalone Web UI console; thin host hooks (`context` injection and command observation recording) activate on workspaces with a `project_meta`-backed store (for example, manual-mode `milestone-flow init --apply`), and `setup` reports `standalone_console_hooks_require_project_meta` in `notes` on standalone-console workspaces.

---

## Supported Hosts & Version Matrix

Hooks use **bounded version range matching** (with tested versions listed separately below). If the declared host version falls outside the accepted range, hooks fail closed and stay silent (`exit 0`, empty `stderr`). **Note**: hooks trust the `--host-version` declared at install time (auto-detected by `milestone-flow setup`) and do not probe the live host binary version on every invocation.

| Host | Matrix Revision | Accepted Range | Tested Versions |
| --- | --- | --- | --- |
| Claude Code | `mf-claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` and `< 3.0.0` | `2.1.340` |
| Codex CLI | `mf-codex-cli-matrix-2026-12-10-v2` | `>= 0.174.0-alpha.17` and `< 0.175.0` (`-alpha.N` suffix only) | `0.174.0-alpha.17` |
| Antigravity / AGY | `mf-agy-matrix-2026-12-10-v2` | `>= 1.4.10` and `< 2.0.0`, or `>= 2.39.0` and `< 3.0.0` | `1.4.10`, `2.39.0` |
| OpenCode | `mf-opencode-matrix-2026-12-26-v2` | `>= 1.0.0` and `< 3.0.0` (macOS / Linux / Windows) | `1.0.0`, `2.6.7` |
| Cursor / Grok Build | `mf-grokbuild-matrix-2026-12-20-v1` | `>= 1.0.0` and `< 2.0.0` (macOS / Linux / Windows) | `1.0.67` |

Run `milestone-flow --version` to print the built-in version matrix.

---

## Installation & Safe Setup

### 1. Install via npm, Download a Single-File Binary, or Run From Source

Install globally from npm (**Node.js ≥ 22.18** or **Bun ≥ 1.3.14**, zero native addons, zero `postinstall` scripts):

```sh
npm install -g milestone-flow
milestone-flow --version
```

Or try the console without a global install (note: persistent `install` and `install-launcher` refuse ephemeral `npx` cache paths unless `--bin` is explicitly passed):

```sh
npx milestone-flow serve --open
```

To upgrade an existing npm installation cleanly (especially on Windows to avoid file locks and stale background instances):

```sh
milestone-flow stop
npm install -g milestone-flow@latest
milestone-flow restart
```

Alternatively, download a zero-runtime single-file release binary from GitHub Releases and place it at `~/.milestone-flow/bin/milestone-flow` (Windows: `%USERPROFILE%\.milestone-flow\bin\milestone-flow.exe`, `chmod +x` on macOS/Linux), or run directly from source using **Bun ≥ 1.3.14** or **Node.js ≥ 22.18** (Node 24 LTS recommended).

### 2. Dry-Run First, Then `--apply`

`install`, `uninstall`, and `trim` **never write files by default** — they print a formatted JSON plan first. Review the plan, then re-run with `--apply`:

```sh
# MCP-only setup (recommended on Windows, or any host without hooks; writes only <MILESTONE_FLOW_HOME>/config/mcp.json and prints ready-to-paste clientConfigs)
milestone-flow install --host mcp --workspace /abs/path/to/repo --principal owner:local
milestone-flow install --host mcp --workspace /abs/path/to/repo --principal owner:local --apply

# Claude Code (macOS/Linux; merges into $CLAUDE_CONFIG_DIR/settings.json or ~/.claude/settings.json)
milestone-flow install --host claude-code --workspace /abs/path/to/repo --principal owner:local --host-version 2.1.340
milestone-flow install --host claude-code --workspace /abs/path/to/repo --principal owner:local --host-version 2.1.340 --apply

# Codex CLI (macOS/Linux; line-preserving marker block in $CODEX_HOME/config.toml or ~/.codex/config.toml)
milestone-flow install --host codex --workspace /abs/path/to/repo --principal owner:local --host-version 0.174.0-alpha.17 --apply

# Antigravity / AGY (macOS/Linux; writes independent "milestone-flow" group in <workspace>/.agents/hooks.json)
milestone-flow install --host agy --workspace /abs/path/to/repo --principal owner:local --host-version 1.4.10 --apply

# OpenCode (macOS/Linux/Windows; writes async zero-dependency ESM plugin at <workspace>/.opencode/plugins/milestone-flow.js; emits v2 plugin API for 2.x and v1 API for 1.x)
milestone-flow install --host opencode --workspace /abs/path/to/repo --principal owner:local --host-version 2.6.7 --apply

# Cursor / Grok Build (macOS/Linux/Windows; writes <workspace>/.grok/hooks/milestone-flow.json for shell observation; alias `--host cursor`; add `--legacy-cursor` for <workspace>/.cursor/hooks.json)
milestone-flow install --host grokbuild --workspace /abs/path/to/repo --principal owner:local --host-version 1.0.67 --apply
milestone-flow install --host cursor --workspace /abs/path/to/repo --principal owner:local --host-version 1.0.67 --legacy-cursor --apply
```

What `--apply` does safely:
- Acquires a shared `<MILESTONE_FLOW_HOME>/config/install.lock` across hook installs, MCP installs, and uninstalls, re-reading and merging `mcp.json` inside the lock (enforcing at most 64 workspaces and 65,536 bytes).
- Creates `0600` timestamped backups (`<host-config>.milestone-flow-backup-<UTCSTAMP>`) before modifying any existing host config.
- Writes files atomically via same-directory `O_EXCL | O_NOFOLLOW` temp files (refusing symlinks) and validates the written hook config through the host's own loader before touching host configs.
- Generates `<MILESTONE_FLOW_HOME>/config/mcp.json` and prints `mcpServerCommand` (plus ready-to-paste `clientConfigs` under `install --host mcp`). **It does not auto-edit your host's MCP server list.**
- **Windows note**: Thin hooks for **OpenCode** (`--host opencode`) and **Cursor / Grok Build** (`--host grokbuild` / `--host cursor`, with optional `--legacy-cursor`) install and run natively on Windows, macOS, and Linux. Hook installation for POSIX-only hosts (`claude-code`, `codex`, `agy`) is refused on Windows with exit code `2` and `hooks_unsupported_on_windows` before any validation or write; use `milestone-flow install --host mcp` on Windows for those hosts (verified on Windows 11 with Node.js and continuous GitHub Actions Windows CI).
- **Codex CLI, Grok Build & Legacy Cursor notes**:
  - After installing Codex or default Grok Build project hooks, confirm hook trust inside the host (`codex_trust_required` / `grokbuild_trust_required`).
  - Default **Grok Build** hooks record `run_terminal_command` / `Bash` / `Shell` observations (`PostToolUse` + `PostToolUseFailure`); because Grok Build currently discards stdout on allowing `UserPromptSubmit` hooks, pair it with `stdio` MCP (`mf_status`) for pipeline context (`grokbuild_context_via_mcp`).
  - `--legacy-cursor` writes `.cursor/hooks.json` (`sessionStart` `additional_context` injection + `afterShellExecution` fail-closed observer). If a legacy Cursor `afterShellExecution` payload omits an integer exit code, Milestone Flow fails closed (`exit_code_unavailable`) rather than guessing exit 0 (`legacy_cursor_exit_code_caveat`); pair with `stdio` MCP.

### 3. Register Local `stdio` MCP (6 Core Tools)

Register the printed `mcpServerCommand` in your IDE/CLI using the templates under [templates/mcp-configs/](templates/mcp-configs/) (`.vscode/mcp.json`, `opencode-v2.json` for OpenCode 2.x / `opencode.json` for OpenCode 1.x, or `mcpServers`; OpenCode 2.x users can also run the printed `opencode mcp add` command directly) and copy [templates/UNIVERSAL-AGENT-RULE.md](templates/UNIVERSAL-AGENT-RULE.md) into your project's agent rule file. For greenfield or complex deliveries, optionally attach the 5-stage progressive [templates/DESIGN-ARCHITECT-SKILL.md](templates/DESIGN-ARCHITECT-SKILL.md) (curated 3-option architecture/UI/stack design with pros/cons and optional vendor-agnostic Memory-MCP preference lookup) so your coding agent produces a validated `plan.json` before asking you to approve it:

| Tool | Purpose | Mutating? | Model Calls |
| --- | --- | --- | --- |
| `mf_status` | Read milestone, card lifecycles, dual-DB budget, pending human decisions, and fences. | Read-only | `0` |
| `mf_claim_card` | Claim the next ready card inside an Owner-approved run and budget gate (`idempotency_key`). | Yes | `0` |
| `mf_submit_candidate` | Validate `allowed_paths`, reject symlinks and embedded secrets, freeze canonical SHA-256 + mode `candidate_digest`. | Yes | `0` |
| `mf_request_review` | Re-verify live bytes match `candidate_digest`, reserve dual-DB `overhead` budget, enqueue D13 `review_outbox`. | Yes | `0` |
| `mf_get_presentation` | Anti-TOCTOU live byte & mode verification against reviewed `candidate_digest`; returns human acceptance presentation. | Read / Drift-fence | `0` |
| `mf_recover` | Offline crash reconciliation of promotions, outbox, unresolved obligations, and orphaned holds. | Recovery | `0` |

### 4. Manual Mode (No Background Service Required)

You can run the full Milestone Flow delivery loop locally using only the unified CLI and `stdio` MCP server — no background daemon or model API keys inside Milestone Flow:

```sh
# 1. Initialize an isolated manual-mode workspace (preview first, then --apply in a real terminal)
milestone-flow init --workspace /abs/path/to/repo --principal owner:local
milestone-flow init --workspace /abs/path/to/repo --principal owner:local --apply

# 2. Validate a milestone plan JSON (read-only schema, pinned check_runtime, and write-scope check; agent-callable)
milestone-flow plan validate --plan /abs/path/to/plan.json --workspace /abs/path/to/repo

# 3. Approve a milestone plan JSON (checks non-overlapping write scopes; preview first, then --apply)
milestone-flow approve --workspace /abs/path/to/repo --principal owner:local --plan /abs/path/to/plan.json --apply

# 4. Your coding agent claims cards, submits candidates, and requests review via stdio MCP
#    (mf_status, mf_claim_card, mf_submit_candidate, mf_request_review, mf_get_presentation, mf_recover)

# 5. Review each pending card in your terminal (dry-run preview by default; --apply runs isolated checks)
#    macOS defaults to Seatbelt; Linux (Docker/Podman) & Windows (WSL2 Docker/Podman) use plan.check_runtime.container_image or --check-image <repo>@sha256:...
milestone-flow review --workspace /abs/path/to/repo --principal owner:local --pass
milestone-flow review --workspace /abs/path/to/repo --principal owner:local --pass --apply
milestone-flow review --workspace /abs/path/to/repo --principal owner:local --pass --check-image node@sha256:<64-hex> --apply
milestone-flow review --workspace /abs/path/to/repo --principal owner:local --changes "Add error test" --apply

# 6. Sign final milestone acceptance or reopen specific cards (pass full challenge_id UUID and type the prompted 8-char digest prefix)
milestone-flow accept --workspace /abs/path/to/repo --principal owner:local --accept
milestone-flow accept --workspace /abs/path/to/repo --principal owner:local --accept --challenge-id <full-uuid> --apply
milestone-flow accept --workspace /abs/path/to/repo --principal owner:local --changes "Rework card" --reopen <card_id> --challenge-id <full-uuid> --apply

# 7. Revoke MCP workspace write authorization at any time
milestone-flow revoke --workspace /abs/path/to/repo --principal owner:local --apply
```

Manual mode guarantees:
- **Human-only terminal authority**: `init`, `approve`, `review`, `accept`, and `revoke` refuse coding-agent environment markers and non-TTY invocations, log refusals to audit JSONL, and require explicit interactive confirmation (`yes`, or the exact 8-character lowercase hex `candidate_digest` prefix for `accept`).
- **Frozen-snapshot check isolation**: `review --pass --apply` executes card and package checks against an ephemeral read-only snapshot materialized from in-memory frozen bytes (with pure in-memory POSIX symlink validation). On macOS, checks default to **Seatbelt** (`/usr/bin/sandbox-exec`, `network_policy: "none"`). On Linux (Docker/Podman), Windows (WSL2 Docker/Podman), or macOS when opted in, checks execute inside a hardened rootless (`65534:65534`) container configured via `plan.check_runtime.container_image` or `--check-image <repo>@sha256:...` (`--pull=never`, `--network=none`, `--read-only`, `.milestone-flow` tmpfs mask, `noexec` `/tmp`, container check timeout clamped to at most 300s). No unsandboxed fallback is ever used; unconfigured Linux/Windows runs fail closed with `check_isolation_unavailable`.
- **Immutable mode & cross-store accounting**: Manual workspaces are tracked in a per-user occupancy store (`~/.milestone-flow/control-occupancy/occupancy.sqlite`), cannot be mixed with background-service workspaces, and reconcile dual-DB budget settlements durably via `manual_settlement_journal`. See [ADR 005](docs/adr/005-manual-mode-and-human-review-boundaries.md).

### 5. Standalone Local Multi-Project Web UI Console (`serve`, `open`, `status`, `stop`, `restart`, `upgrade`, `install-launcher`)

Start and manage the zero-native, loopback-only Web UI console across macOS, Linux, or Windows (uses built-in `node:http` and built-in SQLite; no extra runtime dependencies):

```sh
# 1. Start the standalone console on loopback (default 127.0.0.1:55556; pass --open to launch immediately)
milestone-flow serve --workspace /abs/path/to/repo --open

# 2. Open the Web UI later with automatic zero-paste, zero-argv pairing (--autostart starts the console if stopped)
milestone-flow open --autostart

# 3. Inspect version/drift, gracefully stop, restart after upgrading, or view channel-aware upgrade steps
milestone-flow status
milestone-flow stop
milestone-flow restart --open
milestone-flow upgrade

# 4. Optional: install a one-click desktop launcher (runs `milestone-flow open --autostart`; pass `--app-dir` to customize target path; dry-run by default)
milestone-flow install-launcher
milestone-flow install-launcher --apply
```

Standalone console highlights:
- **Bilingual UI & 3-mode theme**: Instant **System / Light / Dark** theme toggle (preserving unsaved drafts and pairing input) plus English / Simplified Chinese switching.
- **Port-bound two-factor persistent sessions & HMAC server proof**: `HttpOnly; SameSite=Strict` cookie paired with a port-isolated `localStorage` `X-MF-Origin-Key` header (defending against cross-port localhost cookie hijacking), 14-day sliding / 30-day absolute expiry, strict FIFO 32-session cap, zero plaintext secrets on disk, single-instance data-directory locking (`console.lock`), zero-secret HMAC-SHA256 server identity verification before `milestone-flow open` sends credentials, and zero-argv browser launch.
- **Global vs. project settings & always-on internal review**: Manage machine-wide defaults, host role templates, always-on host independent read-only internal review, optional cross-family external reviewer CLI seats (**Claude Code**, **Codex CLI**, **Grok CLI**, **Antigravity**, or generic sandboxed CLIs) with zero-token local model discovery, and sparse per-project overrides. Manual-mode workspaces remain isolated and are strictly refused (`MANUAL_PROJECT_NOT_MANAGEABLE`).
- **Data directory precedence**: `--data-dir` > `MILESTONE_FLOW_STANDALONE_DIR` > `$MILESTONE_FLOW_HOME/standalone` (default `~/.milestone-flow/standalone`).

---

## Operations: `doctor`, `trim`, `uninstall`, and Data Locations

All Milestone Flow CLI state lives outside your workspace under `$MILESTONE_FLOW_HOME` (default `~/.milestone-flow`):
- `bin/milestone-flow` — binary location
- `config/<host>-mf-<hash>.json` — per-host hook configs
- `config/mcp.json` — local stdio MCP workspace bindings
- `logs/<host>-mf-<hash>.jsonl` — metadata-only audit logs (zero prompts, zero commands, zero tool output)
- `state/agy-mf-<hash>/` — AGY per-conversation fingerprint & cursor files
- `standalone/` — standalone console state, exclusive `console.lock`, control SQLite, and `0600` auth/session files (overridable via `MILESTONE_FLOW_STANDALONE_DIR` or `--data-dir`)

```sh
# Strictly read-only health check (zero writes, zero auto-provisioning; inspects hooks, or mcp.json when no hooks are installed)
milestone-flow doctor
milestone-flow doctor --host mcp --workspace /abs/path/to/repo
milestone-flow doctor --host claude-code --workspace /abs/path/to/repo

# Rotate audit logs > 5 MiB and remove AGY conversation state older than 30 days (dry-run by default)
milestone-flow trim
milestone-flow trim --audit-max-bytes 5242880 --agy-state-max-age-days 30 --apply

# Remove only Milestone Flow hook entries (retains mcp.json, logs, and project data; backs up host config first)
milestone-flow uninstall --host claude-code --workspace /abs/path/to/repo --apply
```

---

## Known Limitations

- **Bounded version ranges & install-time version trust**: Hooks accept versions within the bounded ranges above and trust the `--host-version` declared at install time rather than probing the live host binary; upgrading past a range boundary disables hooks silently until the version matrix is updated.
- **Manual MCP & Codex trust registration**: `install` prints `mcpServerCommand` (and `clientConfigs` under `install --host mcp`) without auto-editing host MCP lists; Codex hook trust must be confirmed manually in Codex.
- **Windows hooks unsupported & WSL2 Docker prerequisite**: Hook installation exits with `hooks_unsupported_on_windows`; use `milestone-flow install --host mcp` and `milestone-flow doctor --host mcp --workspace <dir>` on Windows. Containerized manual review on Windows runs through the WSL2 Docker/Podman bridge (`--wsl-distro` optional) and requires your default WSL2 user to have access to the container daemon socket (for example, via the `docker` group); end-to-end Windows 11 + WSL2 Docker execution (both Node.js and compiled `windows-x64.exe`, recording `isolation_mode: "wsl2_docker"`) is live-verified.
- **AGY workspace `hooks.json` location**: AGY reads `<workspace>/.agents/hooks.json` inside the workspace directory, where an unsandboxed model could theoretically edit it.
- **Unsandboxed hosts**: Without container/sandbox isolation, a coding agent with shell access could still modify workspace files directly (which `mf_get_presentation` detects via anti-TOCTOU digest checks).
- **Public package & single-file binary scope**: Both this public repository (including the npm package) and the compiled `milestone-flow` single-file binary cover the unified CLI (`version`, `setup`, `hook`, `install`, `uninstall`, `doctor`, `trim`, `mcp`, `plan validate`, `init`, `approve`, `review`, `accept`, `revoke`, `serve`, `open`, `status`, `stop`, `restart`, `upgrade`, `install-launcher`), standalone local multi-project Web UI console, five-host thin hooks, manual-mode human review/acceptance, local `stdio` MCP server, cross-OS multi-CLI reviewer dialects, progressive Design Architect templates, and container isolation primitives.
- **Manual-mode check isolation platform coverage**: On macOS, `milestone-flow review --pass --apply` defaults to Seatbelt (`/usr/bin/sandbox-exec`, `network_policy: "none"`). On Linux (Docker/Podman) and Windows (WSL2 Docker/Podman), container check isolation requires an explicitly pinned `@sha256:` image (`plan.check_runtime.container_image` or `--check-image`, pre-pulled locally because `--pull=never` is enforced) and fails closed with `check_isolation_unavailable` when unconfigured. Both Linux Docker and physical Windows 11 + WSL2 Docker manual review flows are live-verified end-to-end.
- **macOS unsigned beta builds**: Early beta binaries are not Apple Developer ID signed or notarized. Verify `SHA256SUMS` before running; build locally from source (`bun src/release/build.ts --out <dir> --targets host`) or clear quarantine only on the verified directory (`xattr -dr com.apple.quarantine <dir>`). Never disable SIP or global Gatekeeper.

---

## Development, Export & Release Gates

```sh
npm ci
npm run typecheck
npm run verify:export
npm run build:npm
npm run test:node
npm test

# Whitelist OSS export + leak scan + multi-target build (outDir must be empty & outside repo)
bun src/release/export.ts --out /abs/path/to/export-dir
bun src/release/leak-scan.ts /abs/path/to/export-dir
bun src/release/build.ts --out /abs/path/to/release-dir --targets all
```

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) and [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).
