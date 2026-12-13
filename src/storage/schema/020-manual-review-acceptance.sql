-- Project v20: manual-mode 2b review requests, append-only human review receipts,
-- and durable cross-store settlement journal.

CREATE TABLE IF NOT EXISTS manual_review_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  card_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  submission_id TEXT NOT NULL REFERENCES mcp_candidate_submissions(submission_id),
  candidate_digest TEXT NOT NULL,
  verification_input_digest TEXT NOT NULL,
  scope_paths_json TEXT NOT NULL CHECK(json_valid(scope_paths_json)),
  extra_readonly_paths_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(extra_readonly_paths_json)),
  status TEXT NOT NULL CHECK(status IN ('pending','superseded','passed','changes_requested','cancelled')),
  superseded_by_request_id TEXT,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS manual_review_requests_one_pending_per_card
  ON manual_review_requests(run_id, card_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS manual_review_requests_lookup
  ON manual_review_requests(run_id, card_id, status, requested_at);

CREATE TABLE IF NOT EXISTS manual_review_receipts (
  review_receipt_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  card_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  submission_id TEXT NOT NULL REFERENCES mcp_candidate_submissions(submission_id),
  request_id TEXT NOT NULL UNIQUE REFERENCES manual_review_requests(request_id),
  decision TEXT NOT NULL CHECK(decision IN ('pass', 'changes_requested')),
  reviewer_principal TEXT NOT NULL CHECK(length(reviewer_principal) > 0),
  candidate_digest TEXT NOT NULL,
  verification_input_digest TEXT NOT NULL,
  scope_digest TEXT NOT NULL,
  dependency_digest TEXT NOT NULL,
  scope_snapshot_json TEXT NOT NULL CHECK(json_valid(scope_snapshot_json)),
  dependency_snapshot_json TEXT NOT NULL CHECK(json_valid(dependency_snapshot_json)),
  verification_id TEXT REFERENCES verification_receipts(verification_id),
  promotion_id TEXT REFERENCES promotions(promotion_id),
  feedback_text TEXT,
  status TEXT NOT NULL CHECK(status IN ('active', 'invalidated', 'changes_requested')),
  invalidated_reason TEXT,
  recorded_at TEXT NOT NULL,
  invalidated_at TEXT,
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;

CREATE INDEX IF NOT EXISTS manual_review_receipts_lookup
  ON manual_review_receipts(run_id, card_id, status, recorded_at);

-- Three-layer immutability triggers (effective even under default PRAGMA recursive_triggers = OFF):
CREATE TRIGGER IF NOT EXISTS manual_review_receipts_no_replace BEFORE INSERT ON manual_review_receipts
WHEN EXISTS (
  SELECT 1 FROM manual_review_receipts
  WHERE review_receipt_id = NEW.review_receipt_id OR request_id = NEW.request_id
)
BEGIN SELECT RAISE(ABORT, 'manual_review_receipts cannot be replaced'); END;

CREATE TRIGGER IF NOT EXISTS manual_review_receipts_no_delete BEFORE DELETE ON manual_review_receipts
BEGIN SELECT RAISE(ABORT, 'manual_review_receipts are append-only'); END;

CREATE TRIGGER IF NOT EXISTS manual_review_receipts_freeze_and_one_way BEFORE UPDATE ON manual_review_receipts
WHEN NEW.review_receipt_id IS NOT OLD.review_receipt_id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.card_id IS NOT OLD.card_id
  OR NEW.step_id IS NOT OLD.step_id
  OR NEW.package_id IS NOT OLD.package_id
  OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.submission_id IS NOT OLD.submission_id
  OR NEW.request_id IS NOT OLD.request_id
  OR NEW.decision IS NOT OLD.decision
  OR NEW.reviewer_principal IS NOT OLD.reviewer_principal
  OR NEW.candidate_digest IS NOT OLD.candidate_digest
  OR NEW.verification_input_digest IS NOT OLD.verification_input_digest
  OR NEW.scope_digest IS NOT OLD.scope_digest
  OR NEW.dependency_digest IS NOT OLD.dependency_digest
  OR NEW.scope_snapshot_json IS NOT OLD.scope_snapshot_json
  OR NEW.dependency_snapshot_json IS NOT OLD.dependency_snapshot_json
  OR NEW.verification_id IS NOT OLD.verification_id
  OR NEW.promotion_id IS NOT OLD.promotion_id
  OR NEW.feedback_text IS NOT OLD.feedback_text
  OR NEW.recorded_at IS NOT OLD.recorded_at
  OR NOT (
    OLD.status = 'active'
    AND NEW.status = 'invalidated'
    AND NEW.invalidated_reason IS NOT NULL
    AND NEW.invalidated_at IS NOT NULL
  )
BEGIN SELECT RAISE(ABORT, 'manual_review_receipts frozen or illegal status transition'); END;

CREATE TABLE IF NOT EXISTS manual_settlement_journal (
  journal_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  attempt_id TEXT NOT NULL UNIQUE,
  reservation_id TEXT NOT NULL,
  account_reservation_id TEXT NOT NULL,
  review_receipt_id TEXT REFERENCES manual_review_receipts(review_receipt_id),
  action TEXT NOT NULL CHECK(action IN ('settle', 'release')),
  units_charged INTEGER NOT NULL CHECK(units_charged IN (0, 1)),
  reason TEXT NOT NULL,
  settlement_body TEXT NOT NULL CHECK(json_valid(settlement_body)),
  settlement_result TEXT NOT NULL CHECK(json_valid(settlement_result)),
  status TEXT NOT NULL CHECK(status IN ('pending_control_settlement', 'completed')),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (
    (action = 'settle' AND review_receipt_id IS NOT NULL AND units_charged = 1)
    OR (action = 'release' AND review_receipt_id IS NULL AND units_charged = 0)
  ),
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;

CREATE INDEX IF NOT EXISTS manual_settlement_journal_pending
  ON manual_settlement_journal(run_id, status, created_at);
