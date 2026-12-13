# Contributing to Milestone Flow

Thank you for contributing to Milestone Flow!

## Architecture & Core Invariants

Before submitting code or design changes, read the Architecture Decision Records in `docs/adr/`:

1. [ADR 001 — Dual-DB Budget & Side-Effect Fences](docs/adr/001-dual-db-budget-and-side-effect-fences.md)
2. [ADR 002 — Offline-Only Crash Recovery](docs/adr/002-offline-only-recovery.md)
3. [ADR 003 — Strict Review Evidence & Anti-TOCTOU Acceptance](docs/adr/003-strict-review-evidence-and-anti-toctou-acceptance.md)
4. [ADR 004 — Universal MCP Surface & Generic CLI Qualification](docs/adr/004-universal-mcp-and-generic-cli-qualification.md)
5. [ADR 005 — Manual Mode & Human Review Boundaries](docs/adr/005-manual-mode-and-human-review-boundaries.md)

Every contribution must preserve these invariants:

- **Zero owner-authority bypass**: AI agents and MCP tools must never self-approve plans, self-accept milestones, or forge owner decision receipts.
- **Dual-DB budget accounting**: Every billable model launch (worker, review, or qualification probe) must reserve paired holds in both the project ledger and control ledger before spawning a subprocess.
- **Offline crash recovery**: Startup reconciliation and recovery must require zero live model calls.
- **Fail-closed security**: Never weaken path containment, symlink rejection, review isolation evidence checks, or anti-TOCTOU candidate digest verification.
- **Zero raw secrets or personal host paths**: Never commit API keys, bearer tokens, private keys, or machine-specific paths.

## Local Development Setup

Milestone Flow requires **Node.js `>=22.18`** (built-in `node:sqlite` and type stripping; Node 24 LTS recommended) or **Bun `>=1.3.14`** (built-in `bun:sqlite`).

```sh
npm ci
npm run typecheck
npm run verify:export
npm run test:node
npm test
node --test test/conformance/cli-qualification-core.test.mjs
node --test test/acceptance/m2-core-mcp-tools.test.mjs
```

> `npm run verify:export` exports the whitelisted public files into a clean temporary directory and runs the zero-echo leak scanner against it (so local `.git/` and `node_modules/` directories do not produce false positives). To scan a standalone exported directory manually, run `node src/release/leak-scan.ts /abs/path/to/export-dir`.

## Pull Request Checklist

- [ ] Changes are scoped to a single root cause or feature.
- [ ] Every bug fix includes a regression test that fails before the fix and passes after.
- [ ] `npm run typecheck` passes with zero errors.
- [ ] `npm run verify:export` passes with zero leak findings.
- [ ] `npm run test:node` and `npm test` pass with zero failures or skipped tests.
- [ ] If dependencies changed in `package-lock.json`, `THIRD-PARTY-LICENSES.md` is updated to match.
- [ ] Contributions are submitted under the [Apache License, Version 2.0](LICENSE).
