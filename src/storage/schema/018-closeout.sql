-- Project v18: append-only milestone closeout facts AND immutable as-of closeout snapshots.

CREATE TABLE project_closeout_facts (
  fact_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  project_id TEXT NOT NULL,
  milestone_id TEXT NOT NULL,
  fact_kind TEXT NOT NULL CHECK(fact_kind IN ('technical_check','business_review','human_acceptance','late_evidence','historical_failure')),
  outcome TEXT NOT NULL CHECK(outcome IN ('passed','failed','accepted','changes_requested','note')),
  summary TEXT NOT NULL CHECK(length(summary) > 0),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX project_closeout_facts_lookup ON project_closeout_facts(project_id, milestone_id, run_id, recorded_at);

CREATE TRIGGER project_closeout_facts_no_update BEFORE UPDATE ON project_closeout_facts
BEGIN SELECT RAISE(ABORT, 'closeout facts are append-only'); END;
CREATE TRIGGER project_closeout_facts_no_delete BEFORE DELETE ON project_closeout_facts
BEGIN SELECT RAISE(ABORT, 'closeout facts are retained'); END;

CREATE TABLE project_closeout_snapshots (
  snapshot_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  milestone_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  version INTEGER NOT NULL CHECK(version >= 1),
  snapshot_digest TEXT NOT NULL UNIQUE,
  body_json TEXT NOT NULL CHECK(json_valid(body_json)),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, milestone_id, run_id, version)
) STRICT;
CREATE INDEX project_closeout_snapshots_lookup ON project_closeout_snapshots(project_id, milestone_id, run_id, version);

CREATE TRIGGER project_closeout_snapshots_no_update BEFORE UPDATE ON project_closeout_snapshots
BEGIN SELECT RAISE(ABORT, 'closeout snapshots are immutable'); END;
CREATE TRIGGER project_closeout_snapshots_no_delete BEFORE DELETE ON project_closeout_snapshots
BEGIN SELECT RAISE(ABORT, 'closeout snapshots are retained'); END;
