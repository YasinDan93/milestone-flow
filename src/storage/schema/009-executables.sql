-- Control v9. Apply through the verified migration journal, never as ad hoc DDL.
-- Append-only originals retain old aliases, memberships and qualification history.
CREATE TABLE executable_observations (
  sequence INTEGER PRIMARY KEY,
  installation_ref TEXT NOT NULL,
  identity_key TEXT NOT NULL,
  observation_digest TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  UNIQUE(identity_key, observation_digest),
  CHECK(json_extract(body, '$.installation_ref') IS installation_ref),
  CHECK(json_extract(body, '$.observed_at') IS observed_at)
) STRICT;
CREATE INDEX executable_observations_by_installation
  ON executable_observations(installation_ref, sequence);
CREATE INDEX executable_observations_by_identity
  ON executable_observations(identity_key, sequence);
CREATE TRIGGER executable_observations_no_update BEFORE UPDATE ON executable_observations
BEGIN SELECT RAISE(ABORT, 'immutable executable observation'); END;
CREATE TRIGGER executable_observations_no_delete BEFORE DELETE ON executable_observations
BEGIN SELECT RAISE(ABORT, 'retained executable observation'); END;
-- Native output is installation-private. It is not an exported project artifact.
CREATE TABLE executable_diagnostics (
  diagnostic_ref TEXT PRIMARY KEY NOT NULL,
  installation_ref TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  CHECK(json_extract(body, '$.diagnostic_ref') IS diagnostic_ref),
  CHECK(json_extract(body, '$.installation_ref') IS installation_ref),
  CHECK(json_extract(body, '$.observed_at') IS observed_at)
) STRICT;
CREATE TRIGGER executable_diagnostics_no_update BEFORE UPDATE ON executable_diagnostics
BEGIN SELECT RAISE(ABORT, 'immutable diagnostic receipt'); END;
CREATE TRIGGER executable_diagnostics_no_delete BEFORE DELETE ON executable_diagnostics
BEGIN SELECT RAISE(ABORT, 'retained diagnostic receipt'); END;
