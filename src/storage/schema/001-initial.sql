-- Project foundation v1. Raw provider claims deliberately have no execution FK;
-- v3 owns verified attribution and execution identities.
CREATE TABLE schema_journal (
  version INTEGER PRIMARY KEY CHECK(version > 0),
  digest TEXT NOT NULL UNIQUE CHECK(length(digest) = 71 AND substr(digest,1,7) = 'sha256:'),
  sql TEXT NOT NULL
) STRICT;
CREATE TRIGGER schema_journal_no_update BEFORE UPDATE ON schema_journal
BEGIN SELECT RAISE(ABORT, 'immutable migration history'); END;
CREATE TRIGGER schema_journal_no_delete BEFORE DELETE ON schema_journal
BEGIN SELECT RAISE(ABORT, 'immutable migration history'); END;

CREATE TABLE project_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  project_id TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL UNIQUE,
  epoch TEXT NOT NULL,
  state_version INTEGER NOT NULL CHECK(state_version BETWEEN 0 AND 9007199254740991),
  event_sequence TEXT NOT NULL
) STRICT;

CREATE TABLE artifacts (
  digest TEXT PRIMARY KEY NOT NULL,
  byte_length TEXT NOT NULL,
  storage_name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  UNIQUE(digest, byte_length)
) STRICT;
CREATE TRIGGER artifacts_no_update BEFORE UPDATE ON artifacts
BEGIN SELECT RAISE(ABORT, 'immutable artifact'); END;
CREATE TRIGGER artifacts_no_delete BEFORE DELETE ON artifacts
BEGIN SELECT RAISE(ABORT, 'retained artifact'); END;

-- Completion belongs to an upload, not merely to a previously seen digest.
CREATE TABLE artifact_uploads (
  upload_id TEXT PRIMARY KEY NOT NULL,
  digest TEXT NOT NULL,
  byte_length TEXT NOT NULL,
  media_type TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  FOREIGN KEY(digest, byte_length) REFERENCES artifacts(digest, byte_length)
) STRICT;
CREATE TRIGGER uploads_no_update BEFORE UPDATE ON artifact_uploads
BEGIN SELECT RAISE(ABORT, 'immutable completed upload'); END;
CREATE TRIGGER uploads_no_delete BEFORE DELETE ON artifact_uploads
BEGIN SELECT RAISE(ABORT, 'retained completed upload'); END;

CREATE TABLE registrations (
  upload_id TEXT PRIMARY KEY NOT NULL REFERENCES artifact_uploads(upload_id),
  artifact TEXT NOT NULL CHECK(json_valid(artifact)),
  state_version INTEGER NOT NULL CHECK(state_version > 0)
) STRICT;
CREATE TRIGGER registrations_no_update BEFORE UPDATE ON registrations
BEGIN SELECT RAISE(ABORT, 'immutable registration'); END;
CREATE TRIGGER registrations_no_delete BEFORE DELETE ON registrations
BEGIN SELECT RAISE(ABORT, 'retained registration'); END;

CREATE TABLE receipts (
  receipt_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES project_meta(project_id),
  attempt_id TEXT NOT NULL,
  source_namespace TEXT NOT NULL,
  native_receipt_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('result','usage','effect')),
  received_at TEXT NOT NULL,
  original_upload_id TEXT NOT NULL REFERENCES artifact_uploads(upload_id),
  validation TEXT NOT NULL CHECK(validation IN ('pending','valid','rejected','conflict')),
  state_version INTEGER NOT NULL CHECK(state_version > 0),
  UNIQUE(source_namespace, native_receipt_id, kind)
) STRICT;
CREATE TRIGGER receipts_original_immutable BEFORE UPDATE ON receipts
WHEN NEW.receipt_id IS NOT OLD.receipt_id OR NEW.project_id IS NOT OLD.project_id
  OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.source_namespace IS NOT OLD.source_namespace
  OR NEW.native_receipt_id IS NOT OLD.native_receipt_id OR NEW.kind IS NOT OLD.kind
  OR NEW.received_at IS NOT OLD.received_at OR NEW.original_upload_id IS NOT OLD.original_upload_id
BEGIN SELECT RAISE(ABORT, 'immutable raw receipt identity'); END;
CREATE TRIGGER receipts_no_delete BEFORE DELETE ON receipts
BEGIN SELECT RAISE(ABORT, 'retained raw receipt'); END;
CREATE TABLE receipt_originals (
  receipt_id TEXT NOT NULL REFERENCES receipts(receipt_id),
  digest TEXT NOT NULL REFERENCES artifacts(digest),
  upload_id TEXT NOT NULL REFERENCES artifact_uploads(upload_id),
  PRIMARY KEY(receipt_id, digest)
) STRICT;
CREATE TRIGGER receipt_originals_no_update BEFORE UPDATE ON receipt_originals
BEGIN SELECT RAISE(ABORT, 'immutable receipt original'); END;
CREATE TRIGGER receipt_originals_no_delete BEFORE DELETE ON receipt_originals
BEGIN SELECT RAISE(ABORT, 'retained receipt original'); END;

CREATE TABLE events (
  sequence INTEGER PRIMARY KEY CHECK(sequence > 0),
  event_id TEXT NOT NULL UNIQUE,
  command_id TEXT NOT NULL UNIQUE,
  aggregate_id TEXT NOT NULL REFERENCES project_meta(project_id),
  state_version INTEGER NOT NULL UNIQUE CHECK(state_version > 0),
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'immutable event'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'retained event'); END;
CREATE TABLE command_results (
  command_id TEXT PRIMARY KEY NOT NULL REFERENCES events(command_id),
  request_digest TEXT NOT NULL,
  result TEXT NOT NULL CHECK(json_valid(result))
) STRICT;
CREATE TRIGGER command_results_no_update BEFORE UPDATE ON command_results
BEGIN SELECT RAISE(ABORT, 'immutable command result'); END;
CREATE TRIGGER command_results_no_delete BEFORE DELETE ON command_results
BEGIN SELECT RAISE(ABORT, 'retained command result'); END;

-- Materialized rows, not live offsets. Header uses relation='meta', ordinal=0.
CREATE TABLE snapshot_pages (
  snapshot_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
  body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(snapshot_id, relation, ordinal)
) STRICT;
CREATE TRIGGER snapshot_pages_no_update BEFORE UPDATE ON snapshot_pages
BEGIN SELECT RAISE(ABORT, 'immutable snapshot'); END;
