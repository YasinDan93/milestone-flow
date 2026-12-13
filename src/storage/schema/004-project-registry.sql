-- Installation project registry v4; v2 remains the control foundation.
CREATE TABLE project_registry (
  project_id TEXT PRIMARY KEY NOT NULL,
  root_ref TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  availability TEXT NOT NULL CHECK(availability IN ('available','unavailable')),
  identity_digest TEXT NOT NULL CHECK(length(identity_digest)=71 AND substr(identity_digest,1,7)='sha256:'),
  physical_identity TEXT NOT NULL UNIQUE,
  authority_identity TEXT NOT NULL UNIQUE,
  canonical_root TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  state_version INTEGER NOT NULL CHECK(state_version BETWEEN 1 AND 9007199254740991),
  UNIQUE(root_ref,environment_id)
) STRICT;
CREATE TRIGGER project_registry_identity_immutable BEFORE UPDATE ON project_registry
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.identity_digest IS NOT OLD.identity_digest
BEGIN SELECT RAISE(ABORT,'immutable registered project identity'); END;
CREATE TRIGGER project_registry_no_delete BEFORE DELETE ON project_registry
BEGIN SELECT RAISE(ABORT,'unavailable projects retain their claims'); END;

CREATE TABLE project_registry_events (
  sequence INTEGER PRIMARY KEY CHECK(sequence>0),
  event_id TEXT NOT NULL UNIQUE,
  command_id TEXT NOT NULL UNIQUE,
  state_version INTEGER NOT NULL UNIQUE,
  body TEXT NOT NULL CHECK(json_valid(body))
) STRICT;
CREATE TRIGGER project_registry_events_no_update BEFORE UPDATE ON project_registry_events
BEGIN SELECT RAISE(ABORT,'immutable registry event'); END;
CREATE TRIGGER project_registry_events_no_delete BEFORE DELETE ON project_registry_events
BEGIN SELECT RAISE(ABORT,'retained registry event'); END;

CREATE TABLE project_registry_results (
  command_id TEXT PRIMARY KEY NOT NULL,
  request_digest TEXT NOT NULL,
  result TEXT NOT NULL CHECK(json_valid(result))
) STRICT;
CREATE TRIGGER project_registry_results_no_update BEFORE UPDATE ON project_registry_results
BEGIN SELECT RAISE(ABORT,'immutable registration result'); END;
CREATE TRIGGER project_registry_results_no_delete BEFORE DELETE ON project_registry_results
BEGIN SELECT RAISE(ABORT,'retained registration result'); END;

-- A committed claim spans an asynchronous C02 effect, without holding a SQLite
-- transaction over an await. Interrupted claims require reconciliation, never expiry.
CREATE TABLE project_writer_claims (
  claim_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES project_registry(project_id),
  physical_identity TEXT NOT NULL,
  acquired_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER project_registry_claimed_location BEFORE UPDATE ON project_registry
WHEN (NEW.physical_identity IS NOT OLD.physical_identity
  OR NEW.authority_identity IS NOT OLD.authority_identity
  OR NEW.root_ref IS NOT OLD.root_ref OR NEW.environment_id IS NOT OLD.environment_id)
  AND EXISTS(SELECT 1 FROM project_writer_claims WHERE project_id=OLD.project_id)
BEGIN SELECT RAISE(ABORT,'writer still owns this location'); END;

-- Opaque snapshots make pagination stable across registrations and relocations.
CREATE TABLE project_registry_pages (
  snapshot_id TEXT PRIMARY KEY NOT NULL,
  store_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  items TEXT NOT NULL CHECK(json_valid(items))
) STRICT;
CREATE TRIGGER project_registry_pages_no_update BEFORE UPDATE ON project_registry_pages
BEGIN SELECT RAISE(ABORT,'immutable project page'); END;

-- This extends the existing admission gate without cancelling any reservations.
CREATE TRIGGER project_registry_maintenance_guard BEFORE UPDATE OF phase ON maintenance
WHEN NEW.phase <> 'idle' AND (
  EXISTS(SELECT 1 FROM project_registry WHERE availability='unavailable')
  OR EXISTS(SELECT 1 FROM project_writer_claims))
BEGIN SELECT RAISE(ABORT,'unresolved project authority blocks maintenance'); END;
