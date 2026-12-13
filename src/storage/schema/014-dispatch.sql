-- Project v14: durable run, binding, step graph, attempt, outbox, and receipt disposition state.
-- Extends existing v3 run_identities, attempt_identities, and binding_identities in place.

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  resource_scope_id TEXT NOT NULL,
  maintenance_epoch INTEGER NOT NULL CHECK(maintenance_epoch > 0),
  intent TEXT NOT NULL CHECK(intent IN ('running','paused','terminated','completed')),
  wait_reason TEXT,
  frozen_body TEXT NOT NULL CHECK(json_valid(frozen_body)),
  created_at TEXT NOT NULL,
  UNIQUE(run_id, project_id),
  FOREIGN KEY(run_id, project_id) REFERENCES run_identities(run_id, project_id)
) STRICT;

CREATE TABLE bindings (
  run_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0),
  control_session_ref TEXT NOT NULL CHECK(length(control_session_ref) > 0),
  status TEXT NOT NULL CHECK(status IN ('active','released','superseded')),
  PRIMARY KEY(run_id, generation),
  FOREIGN KEY(run_id) REFERENCES runs(run_id),
  FOREIGN KEY(run_id, generation, control_session_ref)
    REFERENCES binding_identities(run_id, generation, control_session_ref)
) STRICT;

CREATE TABLE steps (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  node_id TEXT NOT NULL,
  dependencies TEXT NOT NULL CHECK(json_valid(dependencies) AND json_type(dependencies) = 'array'),
  promotions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(promotions) AND json_type(promotions) = 'array'),
  mode TEXT NOT NULL DEFAULT 'write' CHECK(mode IN ('read','write')),
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('pending','ready','running','blocked','completed','failed','skipped')),
  active_attempt_id TEXT,
  disposition TEXT,
  PRIMARY KEY(run_id, node_id)
) STRICT;

CREATE TABLE step_checkpoints (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('completion','promotion')),
  attempt_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(run_id, node_id, kind),
  FOREIGN KEY(run_id, node_id) REFERENCES steps(run_id, node_id)
) STRICT;

CREATE TABLE attempts (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  step_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  execution_session_ref TEXT NOT NULL,
  binding_generation INTEGER NOT NULL CHECK(binding_generation > 0),
  workspace_ref TEXT NOT NULL UNIQUE,
  request_key TEXT NOT NULL UNIQUE,
  write_scope_id TEXT,
  input_manifest TEXT NOT NULL CHECK(json_valid(input_manifest)),
  task_packet TEXT NOT NULL CHECK(json_valid(task_packet)),
  expected_result_schema TEXT NOT NULL CHECK(json_valid(expected_result_schema)),
  status TEXT NOT NULL CHECK(status IN ('prepared','active','completed','retired','discarded','failed')),
  created_at TEXT NOT NULL,
  UNIQUE(run_id, attempt_id),
  FOREIGN KEY(run_id, attempt_id, step_id)
    REFERENCES attempt_identities(run_id, attempt_id, logical_step_key),
  FOREIGN KEY(run_id, attempt_id, execution_session_ref)
    REFERENCES execution_session_attempts(run_id, attempt_id, execution_session_ref)
) STRICT;

-- Enforce at most one live (prepared/active) attempt per step even under concurrent schedulers.
CREATE UNIQUE INDEX attempts_one_live_per_step
  ON attempts(run_id, step_id)
  WHERE status IN ('prepared','active');

CREATE TRIGGER attempts_immutable_identity BEFORE UPDATE ON attempts
WHEN NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.step_id IS NOT OLD.step_id
  OR NEW.snapshot_id IS NOT OLD.snapshot_id
  OR NEW.execution_session_ref IS NOT OLD.execution_session_ref
  OR NEW.binding_generation IS NOT OLD.binding_generation
  OR NEW.workspace_ref IS NOT OLD.workspace_ref
  OR NEW.request_key IS NOT OLD.request_key
BEGIN SELECT RAISE(ABORT, 'attempt identity is immutable'); END;

CREATE TABLE outbox (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  request_key TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL UNIQUE,
  reservation_id TEXT,
  account_reservation_id TEXT,
  delivery TEXT NOT NULL CHECK(delivery IN ('prepared','dispatchable','sending','acknowledged','unknown_delivery','retired')),
  wait_reason TEXT,
  native_session_id TEXT,
  native_thread_id TEXT,
  native_turn_id TEXT,
  native_request_id TEXT,
  acknowledgement TEXT CHECK(acknowledgement IS NULL OR json_valid(acknowledgement)),
  guard_evidence TEXT CHECK(guard_evidence IS NULL OR json_valid(guard_evidence)),
  updated_at TEXT NOT NULL,
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;

CREATE TABLE attempt_receipts (
  record_id TEXT PRIMARY KEY NOT NULL,
  receipt_id TEXT NOT NULL REFERENCES receipts(receipt_id),
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  result_digest TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('candidate','rejected','evidence_only')),
  recorded_at TEXT NOT NULL,
  UNIQUE(attempt_id, result_digest),
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;
