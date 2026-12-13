-- Project v16: operational control, service-issued control decision receipts, external-effect obligations,
-- durable fault counters, structured revision proposals (for "待我决定"), and fixed 5-hour account-window holds.

CREATE TRIGGER runs_terminated_immutable
BEFORE UPDATE ON runs
WHEN OLD.intent = 'terminated'
BEGIN
  SELECT RAISE(ABORT, 'terminated runs are immutable');
END;

CREATE TABLE control_decision_receipts (
  receipt_id TEXT PRIMARY KEY NOT NULL,
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('binding_recovery','revision_decision','run_terminate_recovery')),
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  target_id TEXT NOT NULL CHECK(length(target_id) > 0),
  expected_generation INTEGER CHECK(expected_generation IS NULL OR expected_generation >= 1),
  decision TEXT NOT NULL CHECK(length(decision) > 0),
  verified_actor_ref TEXT NOT NULL CHECK(length(verified_actor_ref) > 0),
  verified_session_ref TEXT NOT NULL CHECK(length(verified_session_ref) > 0),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
) STRICT;
CREATE INDEX control_decision_receipts_lookup ON control_decision_receipts(scope_kind, run_id, target_id);

CREATE TABLE external_effect_obligations (
  obligation_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  attempt_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  target_key TEXT NOT NULL CHECK(length(target_key) > 0),
  effect_kind TEXT NOT NULL CHECK(effect_kind IN ('local_write','remote_mutation','promotion')),
  status TEXT NOT NULL CHECK(status IN ('unresolved','verified_applied','verified_absent','resolved_manual')),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  FOREIGN KEY(run_id, attempt_id) REFERENCES attempts(run_id, attempt_id)
) STRICT;
CREATE INDEX external_effects_unresolved ON external_effect_obligations(run_id, step_id, status);

CREATE TABLE fault_counters (
  recovery_lineage_id TEXT NOT NULL,
  logical_node_id TEXT NOT NULL,
  fault_key TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  category TEXT NOT NULL CHECK(category IN ('technical','business_repair','user_shutdown','quota_window','design_conflict')),
  consecutive_no_progress INTEGER NOT NULL CHECK(consecutive_no_progress >= 0),
  total_occurrences INTEGER NOT NULL CHECK(total_occurrences >= 1),
  last_progress_digest TEXT,
  adjudication_status TEXT NOT NULL DEFAULT 'pending' CHECK(adjudication_status IN ('pending','execution_fault','design_fault','environment_fault')),
  deducts_execution_score INTEGER NOT NULL DEFAULT 1 CHECK(deducts_execution_score IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(recovery_lineage_id, logical_node_id, fault_key)
) STRICT;

CREATE TABLE revision_proposals (
  proposal_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  project_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  fault_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending_owner','adopted','rejected','superseded')),
  facts_summary TEXT NOT NULL CHECK(length(facts_summary) > 0),
  recommended_fix TEXT NOT NULL CHECK(length(recommended_fix) > 0),
  alternatives_json TEXT NOT NULL CHECK(json_valid(alternatives_json) AND json_type(alternatives_json) = 'array'),
  impact_scope_json TEXT NOT NULL CHECK(json_valid(impact_scope_json)),
  adjudication_verdict_json TEXT CHECK(adjudication_verdict_json IS NULL OR json_valid(adjudication_verdict_json)),
  owner_decision_id TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
) STRICT;
CREATE INDEX revision_proposals_pending ON revision_proposals(project_id, status, created_at);
CREATE UNIQUE INDEX revision_proposals_one_pending_per_fault
  ON revision_proposals(run_id, step_id, fault_key)
  WHERE status = 'pending_owner';

CREATE TABLE account_window_holds (
  hold_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  account_group_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('quota_5h_window','network_outage','rate_limited','service_unavailable')),
  window_reset_at TEXT NOT NULL,
  affected_step_ids_json TEXT NOT NULL CHECK(json_valid(affected_step_ids_json) AND json_type(affected_step_ids_json) = 'array'),
  status TEXT NOT NULL CHECK(status IN ('waiting','resumed','cancelled')),
  created_at TEXT NOT NULL,
  resumed_at TEXT
) STRICT;
CREATE INDEX account_window_holds_active ON account_window_holds(run_id, status, window_reset_at);
