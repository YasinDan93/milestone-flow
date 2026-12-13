-- Project v19: immutable project_mode table for manual-mode (2a) isolation and service refusal.

CREATE TABLE IF NOT EXISTS project_mode (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  mode TEXT NOT NULL CHECK(mode IN ('service', 'manual')),
  manual_store_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS project_mode_no_update BEFORE UPDATE ON project_mode
BEGIN SELECT RAISE(ABORT, 'immutable project mode'); END;

CREATE TRIGGER IF NOT EXISTS project_mode_no_delete BEFORE DELETE ON project_mode
BEGIN SELECT RAISE(ABORT, 'immutable project mode'); END;
