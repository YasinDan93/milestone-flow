# ADR 001: Dual-DB Budget Accounting and Side-Effect Fences

- **Status**: Accepted
- **Date**: 2026-12-08

## Context

Autonomous and semi-autonomous coding workflows invoke external model CLIs and perform workspace mutations that cannot be undone cheaply. If budget tracking lives only inside a per-project SQLite database, deleting or restoring a project directory can erase cross-project account exposure. Conversely, if a crash occurs while a subprocess launch or file write is in flight, blind retries can double-charge model quota or corrupt partially written files.

## Decision

1. **Paired Dual-DB Reservations**: Every billable model launch (`normal` worker attempts, `overhead` independent reviews, and adapter qualification probes) MUST reserve paired holds BEFORE spawning a subprocess:
   - Project store (`project_db.budget_reservations`)
   - Control store (`control_db.account_reservations`, protected by a trigger preventing deletion)
   If writing the control-store hold fails, the project-store hold is rolled back/released immediately so no dangling single-sided holds survive.
2. **Explicit Zero-Cap Enforcement**: An approved ceiling of `0` (`budget_limit_units: 0` or `overhead_budget_limit_units: 0`) strictly permits zero launches and fails closed with `BUDGET_EXHAUSTED`.
3. **Side-Effect Fences (`outbox` + `external_effect_obligations`)**:
   - Every attempt or review transitions through an explicit durable outbox lifecycle (`prepared` / `dispatchable` -> `sending` -> `acknowledged` / `unknown_delivery` -> `retired`).
   - Any attempt interrupted in `sending` or `unknown_delivery` with potential side effects records an unresolved `external_effect_obligations` row. Subsequent claims or dispatches on fenced steps fail closed (`EFFECT_UNRESOLVED`) until reconciled.

## Consequences

- Deleting or rolling back a single project store never erases account-level exposure in `control_db`.
- No code path (background daemon or MCP tool) may bypass the dual-DB reservation gate.
- Crash recovery must reconcile split-DB holds deterministically (see ADR 002).
