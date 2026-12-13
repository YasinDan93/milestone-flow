# ADR 003: Strict Independent Review Evidence (D13) and Anti-TOCTOU Acceptance

- **Status**: Accepted
- **Date**: 2026-12-08

## Context

In AI-assisted delivery pipelines, two failure modes undermine trust:
1. "Rubber-stamp" reviews where the implementer session reviews its own output or an adapter claims isolation without verifiable evidence.
2. Time-of-Check to Time-of-Use (TOCTOU) drift where files in the repository are edited after automated checks and independent review pass, causing the human Owner to accept unreviewed bytes.

## Decision

1. **Strict Review Evidence Evaluation (D13)**:
   - Every independent review receipt is evaluated by a single shared verifier (`evaluateReviewReceiptEvidence`) with zero adapter-name exemptions and zero substring heuristics.
   - Reviewer identity (`reviewer_session_ref`, `review_id`, `native_session_id`, `native_thread_id`) MUST be disjoint from the implementer's attempt and session identities.
   - Adapters must explicitly declare their isolation contract (`isolated_process` or `isolated_context`, plus `provides_native_session`) and persist matching structured `verdict_json` + `isolation_evidence` (`ephemeral: true`, `readonly_sandbox: true`, PID/executable or context ID). Missing or legacy receipts fail closed as `insufficient_evidence`.
2. **Canonical Content + Mode Digest Binding**:
   - Candidate snapshots (`mf_submit_candidate` and `computeLiveCandidateDigest`) walk every authorized path with `lstatSync`, rejecting symlinks, non-regular files, path escapes, and embedded raw secrets, then compute a canonical SHA-256 digest over `{ version: 2, entries: [{ path, present, sha256, mode }] }`.
3. **Anti-TOCTOU Verification at Every Gate**:
   - `mf_request_review` re-hashes live workspace files and rejects (`CANDIDATE_DRIFTED`) if files changed after `mf_submit_candidate`.
   - `mf_get_presentation` re-verifies every file byte-for-byte and mode-for-mode against the presented `candidate_digest`. Any drift marks the presentation `stale` and routes the run to `candidate_reverification_required`.
   - Expired presentations can renew for 7 days with 0 model calls ONLY when live bytes and modes match the original `candidate_digest` identically.
4. **Owner-Only Human Authority**:
   - No MCP tool or model session may approve plans or sign final acceptance; human decisions require verified local Owner authentication.

## Consequences

- Humans only ever sign off on the exact bytes and permissions that passed checks and independent review.
- Any silent post-review tampering is caught immediately and routed back through verification.
