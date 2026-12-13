# Milestone Flow — Universal Agent Rule

In a Milestone Flow repository, **when an Owner-approved milestone run is active**, follow this execution order strictly via the `milestone-flow` MCP tools. When no run is active, handle everyday questions and lightweight discussions normally, and only initiate the approval workflow when the user starts a formal milestone delivery:

1. **Scope & inspect first**: Before formal delivery work (or whenever an active milestone may exist), call `mf_status`. If the user is starting a formal milestone delivery with no active run, follow `templates/DESIGN-ARCHITECT-SKILL.md` for progressive architecture design, validate the drafted `plan.json` via `milestone-flow plan validate --plan plan.json --workspace <repo>`, and stop to ask the Owner to approve it in the local Milestone Flow UI/CLI (`milestone-flow approve` in manual mode); for routine questions or unrelated lightweight chat, respond normally without blocking.
2. **Claim inside budget**: Call `mf_claim_card` (with a stable `idempotency_key`) before editing files. Never edit files outside the claimed card's `allowed_paths`.
3. **Verify & freeze**: Run the card's checks, remove any secrets or temporary symlinks, and call `mf_submit_candidate` to freeze the canonical SHA-256 + file-mode digest.
4. **Request review**: Call `mf_request_review` with the exact `candidate_digest`. In background-service mode this enqueues an independent review via durable outbox; in **manual mode** it records a pending human review request (0 model calls) and waits for the Owner to run `milestone-flow review` in a local terminal. Do not modify reviewed files after submission.
5. **Present to human**: Call `mf_get_presentation` to verify live bytes match the reviewed digest (anti-TOCTOU) and ask the Owner to sign final acceptance in the local formal entry (`milestone-flow accept` in manual mode).
6. **Never bypass authority**: Never attempt to approve plans, sign human acceptance, spoof authority arguments, or write directly to `.milestone-flow/state.sqlite`.
7. **Crash recovery**: If a previous run was interrupted or blocked by an unknown delivery fence, call `mf_recover` before claiming new work.
