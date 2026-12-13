-- Control foundation v2. Project identities are cross-store keys, never SQL FKs.
CREATE TABLE schema_journal (
  version INTEGER PRIMARY KEY CHECK(version > 0),
  digest TEXT NOT NULL UNIQUE CHECK(length(digest) = 71 AND substr(digest,1,7) = 'sha256:'),
  sql TEXT NOT NULL
) STRICT;
CREATE TRIGGER schema_journal_no_update BEFORE UPDATE ON schema_journal
BEGIN SELECT RAISE(ABORT, 'immutable migration history'); END;
CREATE TRIGGER schema_journal_no_delete BEFORE DELETE ON schema_journal
BEGIN SELECT RAISE(ABORT, 'immutable migration history'); END;
CREATE TABLE control_meta (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  store_id TEXT NOT NULL UNIQUE,
  epoch TEXT NOT NULL,
  state_version INTEGER NOT NULL CHECK(state_version BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE TABLE maintenance (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  epoch INTEGER NOT NULL CHECK(epoch BETWEEN 1 AND 9007199254740991),
  phase TEXT NOT NULL CHECK(phase IN ('idle','preflight','barrier','migrating','reconciling')),
  target_release TEXT,
  backup_manifest TEXT
) STRICT;
CREATE TABLE run_admissions (
  run_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  maintenance_epoch INTEGER NOT NULL CHECK(maintenance_epoch > 0),
  status TEXT NOT NULL CHECK(status IN ('prepared','committed','cancelled')),
  evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence))
) STRICT;
CREATE TRIGGER admission_identity_immutable BEFORE UPDATE ON run_admissions
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.project_id IS NOT OLD.project_id
  OR NEW.maintenance_epoch IS NOT OLD.maintenance_epoch
  OR (OLD.status <> 'prepared' AND NEW.status <> OLD.status)
BEGIN SELECT RAISE(ABORT, 'immutable admission identity or terminal status'); END;
CREATE TRIGGER admissions_no_delete BEFORE DELETE ON run_admissions
BEGIN SELECT RAISE(ABORT, 'retained admission'); END;
