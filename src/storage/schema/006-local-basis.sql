-- Project migration 006. Control installation migrations have a separate journal.
CREATE TABLE local_code_bases (
  basis_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES project_meta(project_id),
  environment_id TEXT NOT NULL,
  manifest TEXT NOT NULL CHECK(json_valid(manifest)),
  predecessor_basis_id TEXT REFERENCES local_code_bases(basis_id),
  fingerprint TEXT NOT NULL,
  analysis_manifest TEXT NOT NULL CHECK(json_valid(analysis_manifest)),
  changed_paths TEXT NOT NULL CHECK(json_valid(changed_paths)),
  issues TEXT NOT NULL CHECK(json_valid(issues)),
  command_id TEXT NOT NULL UNIQUE,
  state_version INTEGER NOT NULL UNIQUE CHECK(state_version > 0)
) STRICT;
CREATE TRIGGER local_code_bases_no_update BEFORE UPDATE ON local_code_bases
BEGIN SELECT RAISE(ABORT, 'immutable local basis'); END;
CREATE TRIGGER local_code_bases_no_delete BEFORE DELETE ON local_code_bases
BEGIN SELECT RAISE(ABORT, 'retained local basis'); END;

-- Unique project identity, independent of imported entity IDs or command IDs.
-- SQLite enforces this in the same transaction as definitions, event and result.
CREATE TABLE baseline_imports (
  import_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL UNIQUE REFERENCES project_meta(project_id),
  milestone_id TEXT NOT NULL UNIQUE,
  milestone_revision INTEGER NOT NULL CHECK(milestone_revision > 0),
  source_basis_id TEXT NOT NULL REFERENCES local_code_bases(basis_id),
  source_manifest TEXT NOT NULL CHECK(json_valid(source_manifest)),
  inventory TEXT NOT NULL CHECK(json_valid(inventory)),
  baseline_definition TEXT NOT NULL CHECK(json_valid(baseline_definition)),
  observed_card_statuses TEXT NOT NULL CHECK(json_valid(observed_card_statuses)),
  stored_checks TEXT NOT NULL CHECK(json_valid(stored_checks)),
  issues TEXT NOT NULL CHECK(json_valid(issues)),
  status TEXT NOT NULL CHECK(status = 'imported'),
  command_id TEXT NOT NULL UNIQUE,
  state_version INTEGER NOT NULL UNIQUE CHECK(state_version > 0),
  FOREIGN KEY(milestone_id, milestone_revision) REFERENCES definition_revisions(entity_id, revision)
) STRICT;
CREATE TRIGGER baseline_imports_no_update BEFORE UPDATE ON baseline_imports
BEGIN SELECT RAISE(ABORT, 'immutable baseline import'); END;
CREATE TRIGGER baseline_imports_no_delete BEFORE DELETE ON baseline_imports
BEGIN SELECT RAISE(ABORT, 'retained baseline import'); END;
