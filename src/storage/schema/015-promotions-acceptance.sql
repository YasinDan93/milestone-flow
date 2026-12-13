-- Project v15: verification receipts, journaled multi-file promotions, card acceptances,
-- package integrations, exact-candidate final acceptance presentations, trusted Owner receipts,
-- and database-enforced terminal run immutability.

-- Enforce terminal completed run immutability at the database layer.
CREATE TRIGGER runs_completed_immutable BEFORE UPDATE ON runs
WHEN OLD.intent = 'completed' AND NEW.intent <> 'completed'
BEGIN SELECT RAISE(ABORT, 'completed run is terminal and immutable'); END;

CREATE TABLE verification_receipts (
  verification_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  attempt_id TEXT NOT NULL,
  candidate_digest TEXT NOT NULL,
  passed INTEGER NOT NULL CHECK(passed IN (0, 1)),
  summary TEXT,
  recorded_at TEXT NOT NULL,
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;

CREATE TABLE promotions (
  promotion_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  step_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL REFERENCES verification_receipts(verification_id),
  candidate_digest TEXT NOT NULL,
  manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  phase TEXT NOT NULL CHECK(phase IN ('prepared','applying','committed','conflicted','rolled_back')),
  conflict_paths_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(conflict_paths_json)),
  applied_paths_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(applied_paths_json)),
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, attempt_id, candidate_digest),
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;

-- Serialize active file promotions per run so overlapping promotions cannot race on disk.
CREATE UNIQUE INDEX promotions_one_applying_per_run
  ON promotions(run_id)
  WHERE phase = 'applying';

CREATE TABLE card_acceptances (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  card_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  promotion_id TEXT NOT NULL REFERENCES promotions(promotion_id),
  candidate_digest TEXT NOT NULL,
  touched_paths_json TEXT NOT NULL CHECK(json_valid(touched_paths_json)),
  expected_files_json TEXT NOT NULL CHECK(json_valid(expected_files_json)),
  status TEXT NOT NULL CHECK(status IN ('accepted','invalidated')),
  invalidated_reason TEXT,
  accepted_at TEXT NOT NULL,
  invalidated_at TEXT,
  PRIMARY KEY(run_id, card_id),
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;

CREATE TABLE package_integrations (
  integration_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  package_id TEXT NOT NULL,
  card_digests_json TEXT NOT NULL CHECK(json_valid(card_digests_json)),
  check_results_json TEXT NOT NULL CHECK(json_valid(check_results_json)),
  status TEXT NOT NULL CHECK(status IN ('passed','failed','invalidated')),
  invalidated_reason TEXT,
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX package_integrations_lookup ON package_integrations(run_id, package_id, recorded_at);

CREATE TABLE acceptance_presentations (
  presentation_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  project_id TEXT NOT NULL,
  milestone_id TEXT NOT NULL,
  challenge_id TEXT NOT NULL UNIQUE,
  candidate_digest TEXT NOT NULL,
  scope_paths_json TEXT NOT NULL CHECK(json_valid(scope_paths_json)),
  expected_packages_json TEXT NOT NULL CHECK(json_valid(expected_packages_json)),
  expected_files_json TEXT NOT NULL CHECK(json_valid(expected_files_json)),
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('presented','accepted','changes_requested','stale')),
  decision_receipt_id TEXT,
  feedback_text TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
) STRICT;
CREATE INDEX acceptance_presentations_run ON acceptance_presentations(run_id, created_at);

-- Trusted service-issued decision receipts binding decision, candidate, targets, and feedback.
CREATE TABLE acceptance_decision_receipts (
  receipt_id TEXT PRIMARY KEY NOT NULL,
  challenge_id TEXT NOT NULL REFERENCES acceptance_presentations(challenge_id),
  candidate_digest TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('accept','changes_requested')),
  verified_actor_ref TEXT NOT NULL,
  verified_session_ref TEXT NOT NULL,
  reopen_card_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(reopen_card_ids_json)),
  feedback_text TEXT,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
) STRICT;
