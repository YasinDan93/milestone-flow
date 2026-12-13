-- Project v8: local execution choices only.
CREATE TABLE project_settings_drafts (
  draft_id TEXT PRIMARY KEY NOT NULL,
  draft_version INTEGER NOT NULL CHECK(draft_version > 0),
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TABLE project_settings_draft_history (
  draft_id TEXT NOT NULL,
  draft_version INTEGER NOT NULL CHECK(draft_version > 0),
  body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(draft_id,draft_version)
) STRICT;
CREATE TRIGGER project_settings_draft_history_no_update BEFORE UPDATE ON project_settings_draft_history
BEGIN SELECT RAISE(ABORT, 'immutable draft original'); END;
CREATE TRIGGER project_settings_draft_history_no_delete BEFORE DELETE ON project_settings_draft_history
BEGIN SELECT RAISE(ABORT, 'retained draft original'); END;
CREATE TABLE project_settings_revisions (
  revision INTEGER PRIMARY KEY CHECK(revision > 0),
  digest TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL CHECK(json_valid(body)),
  source_draft_id TEXT,
  source_draft_version INTEGER,
  base_machine_revision INTEGER,
  base_project_revision INTEGER,
  FOREIGN KEY(source_draft_id,source_draft_version)
    REFERENCES project_settings_draft_history(draft_id,draft_version),
  CHECK((source_draft_id IS NULL) = (source_draft_version IS NULL))
) STRICT;
CREATE TRIGGER project_settings_revisions_no_update BEFORE UPDATE ON project_settings_revisions
BEGIN SELECT RAISE(ABORT, 'immutable applied settings'); END;
CREATE TRIGGER project_settings_revisions_no_delete BEFORE DELETE ON project_settings_revisions
BEGIN SELECT RAISE(ABORT, 'retained applied settings'); END;
