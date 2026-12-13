# Security Policy

## Security Boundaries & Threat Model

Milestone Flow is designed as a **local-first execution runtime** for AI-assisted software delivery. Its primary security boundaries are:

1. **Human Authority Separation**: Plan approval (`milestone-flow approve`), human card review (`milestone-flow review`), final milestone acceptance (`milestone-flow accept`), and authorization revocation (`milestone-flow revoke`) are Owner-only decisions made through the local authenticated UI/CLI with interactive TTY confirmation and agent-environment marker rejection. Model-callable MCP tools (`mf_status`, `mf_claim_card`, `mf_submit_candidate`, `mf_request_review`, `mf_get_presentation`, `mf_recover`) reject authority-spoofing fields, cannot import human-decision writers, and cannot mint owner receipts.
2. **Workspace & Symlink Containment**: Candidate submissions, frozen verification snapshots, and acceptance presentations validate relative paths, enforce pure in-memory POSIX segment-by-segment symlink chain containment, reject non-regular files (FIFO/socket/device) via `lstat`-first reads, and fail closed on path escapes or leaf-symlink directory targets.
3. **Anti-TOCTOU Digest Binding & Append-Only Receipts**: Pending reviews bind exact full-workspace `verification_input_digest` (Stage A); post-review cards and final presentations bind protected write scopes and `extra_readonly_paths` via canonical SHA-256 + POSIX file/directory mode digests (Stage B). SQLite `BEFORE INSERT`/`DELETE`/`UPDATE` triggers keep `manual_review_receipts` append-only and non-revivable, and any live drift persistently invalidates affected receipts, package integrations, and presentations.
4. **Secret Hygiene**: Local control tokens, effect tokens, bearer tokens, API keys, and private keys are never persisted in source files, git commits, MCP configs, or candidate submissions, and diagnostics are redacted before persistence.
5. **Process & Verification Sandbox Isolation**: On macOS, manual-mode card and package verification checks run in an ephemeral frozen-byte snapshot confined by **macOS Seatbelt** (`/usr/bin/sandbox-exec`) with `network_policy: "none"`, kernel read/write denials on the live workspace and control/occupancy stores, and zero unsandboxed fallback. On Linux and Windows, isolated manual check execution fails closed (`check_isolation_unavailable`) until container/WSL2 isolation is verified on target hosts. Background worker and qualification subprocesses are tracked by verified process-group identity so cleanup cannot signal unrelated host processes.

## Reporting a Vulnerability

Please **do not** open a public issue with exploit details, live tokens, or unredacted logs.

Report security issues privately to the repository maintainers via GitHub Private Vulnerability Reporting (Security Advisories) or direct maintainer contact, including:

- Affected commit SHA or release version
- Component and exact file path
- Minimal offline reproduction steps (with synthetic/redacted inputs only)
- Expected fail-closed behavior vs. observed behavior

We aim to acknowledge reports within 72 hours and coordinate fixes with regression tests before public disclosure.
