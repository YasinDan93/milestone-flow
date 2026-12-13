# ADR 004: Universal Standard MCP Surface and Generic CLI Qualification Core

- **Status**: Accepted
- **Date**: 2026-12-08

## Context

Modern AI-native SDLC workflows run across many developer hosts (VS Code / Copilot, OpenCode, Cursor, Claude Code, Codex CLI, Antigravity, etc.) and multiple operating systems (macOS, Windows via Docker/WSL2, Linux). Maintaining bespoke IDE-specific plugins and duplicating low-level CLI isolation probes for each model CLI creates high maintenance cost and inconsistent security guarantees.

## Decision

1. **One Standard `stdio` MCP Business Surface (6 Core Tools)**:
   - Expose a minimal, host-agnostic 6-tool surface (`src/mcp/core-tools.ts`) directly over the shared SQLite state machine and dual-DB ledgers:
     `mf_status`, `mf_claim_card`, `mf_submit_candidate`, `mf_request_review`, `mf_get_presentation`, `mf_recover`.
   - Distribute three copy-paste MCP config templates (`.vscode/mcp.json`, `opencode.json`, universal `mcpServers`) plus a ~15-line universal agent behavioral rule (`templates/UNIVERSAL-AGENT-RULE.md`), eliminating per-IDE plugin lock-in.
   - Keep the autonomous background daemon and the interactive MCP server bound to the same SQLite stores and single-writer control-plane gate.
2. **Generic CLI Qualification Core (`src/adapters/shared/cli-qualification-core.ts`)**:
   - Extract all CLI-agnostic security invariants into a reusable core:
     - Full-tree strict directory snapshots covering `.git`, `.milestone-flow`, and `node_modules`, hashing symlink targets without following symlinks, and failing closed on unreadable entries.
     - Detached bounded subprocess execution with verified process-group birth identity before every `SIGTERM`/`SIGKILL` and bounded timeout drain for detached pipe holders.
     - 3-probe qualification matrix (`worker_isolation` x `resume_isolation` x `reviewer_isolation`) across write, network, MCP, stream, and session boundaries, metered through dual-DB reservations.
   - Individual CLI adapters (Codex, Antigravity, Claude Code, Gemini CLI, etc.) implement only a thin `CliQualificationDialect` describing CLI arguments and output parsing.
3. **Cross-Platform Isolation via Docker (+ Podman/OrbStack) and WSL2**:
   - Standardize cross-platform execution isolation on Docker containers and Windows WSL2 rather than maintaining fragile Windows native weak sandboxes.

## Consequences

- Any MCP-capable IDE or CLI can adopt Milestone Flow in minutes using standard config templates.
- Adding a new backend model CLI adapter requires implementing a compact dialect rather than re-inventing process supervision, snapshot hashing, and budget metering.
