-- Project v10. Original records and a durable, uniquely keyed logical handoff.
-- Bodies remain independently readable; every application read authenticates
-- them against their original digest/artifact before using them as authority.
CREATE TABLE plan_snapshots (
  snapshot_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES project_meta(project_id),
  digest TEXT NOT NULL UNIQUE,
  parent_snapshot_id TEXT REFERENCES plan_snapshots(snapshot_id),
  body TEXT NOT NULL CHECK(json_valid(body)),
  artifact TEXT NOT NULL CHECK(json_valid(artifact)),
  state_version INTEGER NOT NULL CHECK(state_version >= 0),
  source_input TEXT NOT NULL CHECK(json_valid(source_input))
) STRICT;
CREATE TABLE approval_presentations (
  challenge_id TEXT PRIMARY KEY NOT NULL,
  snapshot_id TEXT NOT NULL REFERENCES plan_snapshots(snapshot_id),
  run_id TEXT NOT NULL REFERENCES run_identities(run_id),
  nonce TEXT NOT NULL UNIQUE,
  control TEXT NOT NULL CHECK(json_valid(control)),
  original TEXT NOT NULL CHECK(json_valid(original)),
  original_ref TEXT NOT NULL CHECK(json_valid(original_ref)),
  command_id TEXT UNIQUE,
  state_version INTEGER NOT NULL CHECK(state_version >= 0)
) STRICT;
CREATE TABLE approvals (
  approval_id TEXT PRIMARY KEY NOT NULL,
  snapshot_id TEXT NOT NULL UNIQUE REFERENCES plan_snapshots(snapshot_id),
  challenge_id TEXT NOT NULL UNIQUE REFERENCES approval_presentations(challenge_id),
  decision_receipt_id TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL CHECK(json_valid(body)),
  original_ref TEXT NOT NULL CHECK(json_valid(original_ref)),
  receipt TEXT NOT NULL CHECK(json_valid(receipt)),
  state_version INTEGER NOT NULL CHECK(state_version >= 0),
  CHECK(approval_id <> decision_receipt_id)
) STRICT;
CREATE TABLE approval_inheritance (
  inheritance_id TEXT PRIMARY KEY NOT NULL,
  approval_id TEXT NOT NULL REFERENCES approvals(approval_id),
  parent_snapshot_id TEXT NOT NULL REFERENCES plan_snapshots(snapshot_id),
  derived_snapshot_id TEXT NOT NULL UNIQUE REFERENCES plan_snapshots(snapshot_id),
  body TEXT NOT NULL CHECK(json_valid(body)),
  CHECK(parent_snapshot_id <> derived_snapshot_id)
) STRICT;
CREATE TABLE approval_start_requests (
  start_request_id TEXT PRIMARY KEY NOT NULL,
  approval_id TEXT NOT NULL UNIQUE REFERENCES approvals(approval_id),
  snapshot_id TEXT NOT NULL UNIQUE REFERENCES plan_snapshots(snapshot_id),
  resource_scope_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  status TEXT NOT NULL CHECK(status IN ('pending','dispatching','enqueued','unresolved')),
  outcome TEXT CHECK(outcome IS NULL OR json_valid(outcome))
) STRICT;
CREATE TABLE approval_audit (
  sequence INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  recorded_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER approval_presentations_no_update BEFORE UPDATE ON approval_presentations
BEGIN SELECT RAISE(ABORT, 'immutable presentation'); END;
CREATE TRIGGER approval_presentations_no_delete BEFORE DELETE ON approval_presentations
BEGIN SELECT RAISE(ABORT, 'retained presentation'); END;
CREATE TRIGGER approval_inheritance_no_update BEFORE UPDATE ON approval_inheritance
BEGIN SELECT RAISE(ABORT, 'immutable inheritance'); END;
CREATE TRIGGER approval_inheritance_no_delete BEFORE DELETE ON approval_inheritance
BEGIN SELECT RAISE(ABORT, 'retained inheritance'); END;
CREATE TRIGGER plan_snapshots_no_delete BEFORE DELETE ON plan_snapshots
BEGIN SELECT RAISE(ABORT, 'retained snapshot'); END;
CREATE TRIGGER approvals_no_delete BEFORE DELETE ON approvals
BEGIN SELECT RAISE(ABORT, 'retained approval'); END;
CREATE TRIGGER approval_start_requests_identity BEFORE UPDATE ON approval_start_requests
WHEN NEW.start_request_id <> OLD.start_request_id OR NEW.approval_id <> OLD.approval_id
  OR NEW.snapshot_id <> OLD.snapshot_id OR NEW.resource_scope_id <> OLD.resource_scope_id
  OR NEW.body <> OLD.body
BEGIN SELECT RAISE(ABORT, 'immutable logical start identity'); END;
CREATE TRIGGER approval_start_requests_no_delete BEFORE DELETE ON approval_start_requests
BEGIN SELECT RAISE(ABORT, 'retained logical start'); END;
CREATE TRIGGER approval_audit_no_update BEFORE UPDATE ON approval_audit
BEGIN SELECT RAISE(ABORT, 'immutable approval evidence'); END;
CREATE TRIGGER approval_audit_no_delete BEFORE DELETE ON approval_audit
BEGIN SELECT RAISE(ABORT, 'retained approval evidence'); END;
CREATE TRIGGER plan_snapshots_identity BEFORE UPDATE ON plan_snapshots
WHEN NEW.snapshot_id <> OLD.snapshot_id OR NEW.project_id <> OLD.project_id
  OR NEW.digest <> OLD.digest OR NEW.parent_snapshot_id IS NOT OLD.parent_snapshot_id
  OR NEW.artifact <> OLD.artifact OR NEW.source_input <> OLD.source_input
  OR NEW.state_version <> OLD.state_version
BEGIN SELECT RAISE(ABORT, 'immutable snapshot identity'); END;
CREATE TRIGGER approvals_identity BEFORE UPDATE ON approvals
WHEN NEW.approval_id <> OLD.approval_id OR NEW.snapshot_id <> OLD.snapshot_id
  OR NEW.challenge_id <> OLD.challenge_id OR NEW.decision_receipt_id <> OLD.decision_receipt_id
  OR NEW.original_ref <> OLD.original_ref OR NEW.receipt <> OLD.receipt
  OR NEW.state_version <> OLD.state_version
BEGIN SELECT RAISE(ABORT, 'immutable approval identity'); END;
