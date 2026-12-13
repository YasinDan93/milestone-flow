-- Control v7: machine defaults, independent drafts and verified originals.
CREATE TABLE settings_drafts (
  draft_id TEXT PRIMARY KEY NOT NULL,
  draft_version INTEGER NOT NULL CHECK(draft_version > 0),
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TABLE settings_draft_history (
  draft_id TEXT NOT NULL,
  draft_version INTEGER NOT NULL CHECK(draft_version > 0),
  body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(draft_id,draft_version)
) STRICT;
CREATE TRIGGER settings_draft_history_no_update BEFORE UPDATE ON settings_draft_history
BEGIN SELECT RAISE(ABORT, 'immutable draft original'); END;
CREATE TRIGGER settings_draft_history_no_delete BEFORE DELETE ON settings_draft_history
BEGIN SELECT RAISE(ABORT, 'retained draft original'); END;
CREATE TABLE settings_revisions (
  revision INTEGER PRIMARY KEY CHECK(revision > 0),
  digest TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL CHECK(json_valid(body)),
  source_draft_id TEXT,
  source_draft_version INTEGER,
  base_machine_revision INTEGER,
  base_project_revision INTEGER,
  FOREIGN KEY(source_draft_id,source_draft_version)
    REFERENCES settings_draft_history(draft_id,draft_version),
  CHECK((source_draft_id IS NULL) = (source_draft_version IS NULL))
) STRICT;
CREATE TRIGGER settings_revisions_no_update BEFORE UPDATE ON settings_revisions
BEGIN SELECT RAISE(ABORT, 'immutable applied settings'); END;
CREATE TRIGGER settings_revisions_no_delete BEFORE DELETE ON settings_revisions
BEGIN SELECT RAISE(ABORT, 'retained applied settings'); END;
CREATE TABLE settings_catalog (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TABLE settings_originals (
  digest TEXT PRIMARY KEY NOT NULL,
  byte_length TEXT NOT NULL,
  body BLOB NOT NULL
) STRICT;
CREATE TRIGGER settings_originals_no_update BEFORE UPDATE ON settings_originals
BEGIN SELECT RAISE(ABORT, 'immutable settings original'); END;
CREATE TRIGGER settings_originals_no_delete BEFORE DELETE ON settings_originals
BEGIN SELECT RAISE(ABORT, 'retained settings original'); END;
CREATE TABLE settings_command_results (
  command_id TEXT PRIMARY KEY NOT NULL,
  request_digest TEXT NOT NULL,
  result TEXT NOT NULL CHECK(json_valid(result))
) STRICT;
CREATE TABLE settings_events (
  sequence INTEGER PRIMARY KEY CHECK(sequence > 0),
  event_id TEXT NOT NULL UNIQUE,
  command_id TEXT NOT NULL UNIQUE,
  state_version INTEGER NOT NULL UNIQUE,
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TRIGGER settings_events_no_update BEFORE UPDATE ON settings_events
BEGIN SELECT RAISE(ABORT, 'immutable settings event'); END;
CREATE TRIGGER settings_events_no_delete BEFORE DELETE ON settings_events
BEGIN SELECT RAISE(ABORT, 'retained settings event'); END;
