# ADR 002: Offline-Only Crash Recovery and Startup Reconciliation

- **Status**: Accepted
- **Date**: 2026-12-08

## Context

When the host machine reboots, the local daemon crashes, or a developer restarts their IDE mid-milestone, unfinished promotions, in-flight outbox records, orphaned pre-send budget holds, expired account-window holds, and interrupted qualification operations may be left behind. Triggering model calls automatically during recovery would violate owner budget control and risk repeating side effects without certainty.

## Decision

1. **Zero Model Calls on Recovery**: Startup reconciliation (`reconcileProjectRunsOnStartup`, `reconcileOnStartup`, `reconcileOrphanedBudgetHolds`, and MCP tool `mf_recover`) MUST execute 100% offline with `model_calls_triggered: 0`.
2. **Deterministic Reconciliation Order**:
   - Complete or roll back pending journaled file promotions (`promotions` in `applying` state).
   - Transition interrupted `outbox` rows from `sending` to `unknown_delivery`, holding side-effect fences instead of blindly re-dispatching.
   - Re-evaluate step readiness from durable `step_checkpoints` (`completion` and `promotion`) so downstream steps never unlock prematurely.
   - Reconcile cross-DB budget holds:
     - **Proven unsent** pre-send holds (no `outbox` row, or `review_outbox` in `dispatchable` owned by a dead instance) are released cleanly in both `project_db` and `control_db`.
     - **Already dispatched** holds (`sending` / `unknown_delivery` / `acknowledged`) are NEVER refunded; they are settled once atomically so actual spend is never erased.
   - Consume any pending run termination obligations.
3. **Live vs. Cold-Startup Separation**: When `mf_recover` runs inside a live server instance with an active `owner_instance_id`, it preserves active holds owned by that live instance while releasing dead-instance orphans. Explicit `startup` mode performs full cold-restart reconciliation.

## Consequences

- Recovery is fast, deterministic, idempotent, and safe to run on every daemon boot or manual recovery request.
- Account quota leaks from pre-send crashes are healed automatically without risking double-sends on already-dispatched turns.
