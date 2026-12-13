# ADR 005: Manual Mode and Human Review Boundaries

- **Status**: Accepted
- **Date**: 2026-12-12

## Context

Users evaluating or adopting Milestone Flow from open-source releases need a complete local-first workflow using the unified CLI and `stdio` MCP tools without installing or running a background delivery daemon. At the same time, Milestone Flow's core guarantees must never weaken: coding agents using MCP tools must not self-approve plans, self-pass reviews, self-sign final acceptance, bypass dual-DB budget accounting, or silently mix manual workspaces with formal background-service workspaces.

## Decision

1. **Three-Side Workspace Mode Occupancy Isolation**:
   - Manual projects are initialized exclusively by `milestone-flow init --workspace <W> --principal <P> --apply` and recorded across three stores: a per-user occupancy database (`~/.milestone-flow/control-occupancy/occupancy.sqlite`), an isolated manual control store (`<MILESTONE_FLOW_HOME>/manual/<ns>/control.sqlite`), and the workspace project store (`<W>/.milestone-flow/state.sqlite`).
   - Mode is immutable after creation (`manual` vs `service`). Formal control stores are discovered strictly read-only via verified WAL/SHM snapshots with zero side effects; formal services refuse to adopt manual workspaces, and manual commands fail closed on formal workspaces.

2. **CLI-Only Human Decision Boundary (`init`, `approve`, `review`, `accept`, `revoke`)**:
   - The 6 core `stdio` MCP tools (`mf_status`, `mf_claim_card`, `mf_submit_candidate`, `mf_request_review`, `mf_get_presentation`, `mf_recover`) remain unchanged and strictly exclude all human decision writers (`src/mcp/**` and `src/host/**` never import `src/application/manual-decisions.ts`).
   - Every mutating CLI decision supports a strictly read-only preview (default, zero writes, zero audit, zero subprocesses) and requires `--apply` with an interactive TTY (`stdin` and `stderr`), zero coding-agent environment markers, exact literal confirmation (`yes` for `init`/`approve`/`revoke`/`review`, and the 8-character lowercase hex candidate digest prefix for `accept`), and append-only refusal audit logging.

3. **Two-Stage Anti-TOCTOU Drift Enforcement & Append-Only Receipts**:
   - **Stage A (pending review)**: `mf_request_review` persists `manual_review_requests` bound to `(run_id, card_id, attempt_id, submission_id, candidate_digest, verification_input_digest)`. Re-submissions supersede prior generations (supporting `A -> B -> A`). Before passing a card, `review --pass` verifies the exact live `candidate_digest` and full-workspace `verification_input_digest` (including empty directories, directory modes, and symlinks).
   - **Stage B (post-review to final acceptance)**: `manual_review_receipts` freezes protected write scopes (`scope_digest`) and `extra_readonly_paths` (`dependency_digest`), protected by SQLite `BEFORE INSERT`/`DELETE`/`UPDATE` triggers preventing replacement, deletion, or revival even under `PRAGMA recursive_triggers = OFF`. Any post-review change inside a reviewed card's protected scope or dependencies (including file creation/deletion, mode change, directory mode change, symlink target change, or FIFO/special-file replacement detected via `lstat`-first reads) persistently invalidates affected receipts, acceptances, checkpoints, package integrations (including cardless packages), downstream active attempts (releasing held budget), and active presentations, while exempting unrelated files outside protected scopes.

4. **Isolated Frozen-Snapshot Verification (macOS Seatbelt & Container/WSL2 Isolation)**:
   - Card checks and package integration checks execute outside the manual SQLite write lock inside an ephemeral workspace materialized exclusively from frozen memory bytes.
   - Preflight enforces `network_policy: "none"` (explicitly rejecting `loopback_only`), pure in-memory POSIX segment-by-segment symlink chain validation, and zero unsandboxed fallback.
   - On macOS, checks default to Seatbelt (`/usr/bin/sandbox-exec`) with kernel read/write denials on the live workspace, control databases, occupancy store, and MCP config.
   - On Linux (Docker/Podman), Windows (WSL2 Docker/Podman), or macOS when opted in, checks execute inside a hardened rootless (`65534:65534`) container configured via an explicitly pinned `@sha256:` image (`plan.check_runtime.container_image` or CLI `--check-image`, with optional `--check-runtime` and `--wsl-distro`), enforcing `--pull=never`, `--network=none`, `--read-only`, `:ro` snapshot mount, `.milestone-flow` tmpfs masking, and `noexec` `/tmp`. When no pinned container image is configured on Linux or Windows, isolated check execution remains fail-closed (`check_isolation_unavailable`).

5. **Atomic Read-Only Dependency Semantics, Cardless Packages, and Cross-Store Settlement Journal**:
   - Read-only cards write only a `completion` checkpoint (never a `promotion` checkpoint); downstream steps depend on read-only predecessors via `dependencies` only (not `promotions`).
   - Cardless packages with or without `integration_checks` execute in lexicographical `package_id` order once all cards of a run are accepted, before issuing the v3 `acceptance_presentations` candidate.
   - Because SQLite project and control databases live in separate files, card review settlement commits `budget_reservations` + `manual_settlement_journal(pending_control_settlement)` atomically inside `state.sqlite`, then settles `account_reservations` inside `control.sqlite`. Crash recovery (`mf_recover`) and subsequent CLI decisions reconcile pending journals strictly before orphan-hold reclamation and fail closed (`SETTLEMENT_MISMATCH`) on any evidence or identity discrepancy.

## Consequences

- Open-source users can run a complete local delivery loop (`install --host mcp` -> `init` -> `approve` -> agent MCP execution -> `review` -> `accept`) with zero background services and zero model calls from Milestone Flow itself.
- Every review, package integration, final acceptance, and budget settlement remains cryptographically bound, auditable, crash-recoverable, and enforceable at the SQLite and OS sandbox layers.
