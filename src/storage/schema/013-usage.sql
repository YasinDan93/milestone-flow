-- Project v13. Do not rewrite v3 identity parents, v11 holds or earlier journal rows.
-- Raw intake has no claimed-attempt FK: unmatched provider identities remain evidence.
CREATE TABLE usage_entries (
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK(kind IN ('meter','disposition','worker-clock','clock-settlement','attribution-revision')),
  original_digest TEXT NOT NULL,
  original_receipt TEXT NOT NULL CHECK(json_valid(original_receipt)),
  collected_attempt_id TEXT,
  native_key TEXT,
  observation TEXT CHECK(observation IS NULL OR json_valid(observation)),
  raw_data TEXT CHECK(raw_data IS NULL OR json_valid(raw_data)),
  details TEXT NOT NULL CHECK(json_valid(details)),
  validation_reason TEXT,
  observed_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL
) STRICT;
-- A digest identifies bytes, not a valid submission. Retain rejected references/DTOs
-- beside the verified original without letting them claim its deduplication slot.
CREATE INDEX usage_entries_original ON usage_entries(kind,original_digest);
CREATE UNIQUE INDEX usage_entries_verified_meter ON usage_entries(original_digest)
  WHERE kind='meter' AND validation_reason IS NULL;
CREATE UNIQUE INDEX usage_entries_other_original ON usage_entries(kind,original_digest)
  WHERE kind<>'meter';
CREATE INDEX usage_entries_meter_key ON usage_entries(native_key) WHERE native_key IS NOT NULL;
CREATE TRIGGER usage_entries_no_update BEFORE UPDATE ON usage_entries
BEGIN SELECT RAISE(ABORT,'usage originals are immutable'); END;
CREATE TRIGGER usage_entries_no_delete BEFORE DELETE ON usage_entries
BEGIN SELECT RAISE(ABORT,'usage originals are immutable'); END;

CREATE TABLE usage_attributions (
  attribution_id TEXT PRIMARY KEY NOT NULL,
  entry_id TEXT NOT NULL UNIQUE REFERENCES usage_entries(entry_id),
  project_id TEXT,
  run_id TEXT,
  attempt_id TEXT,
  resource_scope_id TEXT,
  execution_session_ref TEXT REFERENCES execution_sessions(execution_session_ref),
  source_namespace TEXT,
  native_meter_id TEXT,
  native_sequence TEXT,
  unit TEXT,
  scale INTEGER,
  currency TEXT,
  adapter_id TEXT,
  stable_native_account_id TEXT,
  native_thread_id TEXT,
  native_turn_id TEXT,
  native_request_id TEXT,
  start_observation_artifact_ref TEXT CHECK(start_observation_artifact_ref IS NULL OR json_valid(start_observation_artifact_ref)),
  end_observation_artifact_ref TEXT NOT NULL CHECK(json_valid(end_observation_artifact_ref)),
  native_order TEXT CHECK(native_order IS NULL OR json_valid(native_order)),
  known_exclusive_interval INTEGER NOT NULL CHECK(known_exclusive_interval IN (0,1)),
  delta_or_null TEXT,
  unknown_reason_or_null TEXT,
  CHECK((delta_or_null IS NULL AND attempt_id IS NULL AND run_id IS NULL AND project_id IS NULL
      AND execution_session_ref IS NULL AND unknown_reason_or_null IS NOT NULL)
    OR (delta_or_null IS NOT NULL AND attempt_id IS NOT NULL AND run_id IS NOT NULL AND project_id IS NOT NULL
      AND resource_scope_id IS NOT NULL AND execution_session_ref IS NOT NULL AND unknown_reason_or_null IS NULL)),
  CHECK(delta_or_null IS NULL OR (length(delta_or_null)>0 AND delta_or_null NOT GLOB '*[^0-9]*'
    AND (delta_or_null='0' OR substr(delta_or_null,1,1)<>'0'))),
  FOREIGN KEY(run_id,project_id) REFERENCES run_identities(run_id,project_id),
  FOREIGN KEY(run_id,attempt_id) REFERENCES attempt_identities(run_id,attempt_id)
) STRICT;
CREATE INDEX usage_attributions_scope ON usage_attributions(resource_scope_id,attempt_id);
CREATE INDEX usage_attributions_meter ON usage_attributions(source_namespace,native_meter_id,unit);
CREATE TRIGGER usage_attributions_session BEFORE INSERT ON usage_attributions
WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM execution_session_attempts a
  WHERE a.run_id=NEW.run_id AND a.attempt_id=NEW.attempt_id
    AND a.execution_session_ref=NEW.execution_session_ref
)
BEGIN SELECT RAISE(ABORT,'usage session does not belong to attempt'); END;

-- The effective classification overlays immutable reservation.class and all earlier/late use.
-- writer_fenced is a durable logical fence for the send/write guards, never a claim of remote termination.
CREATE TABLE usage_classifications (
  event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  classification_id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  execution_session_ref TEXT NOT NULL REFERENCES execution_sessions(execution_session_ref),
  from_class TEXT NOT NULL CHECK(from_class='normal'),
  to_class TEXT NOT NULL CHECK(to_class='overhead'),
  usage_class TEXT NOT NULL CHECK(usage_class='overhead'),
  disposition TEXT NOT NULL CHECK(disposition='interruption-discard'),
  reason_artifact TEXT NOT NULL CHECK(json_valid(reason_artifact)),
  evidence_entry_id TEXT NOT NULL REFERENCES usage_entries(entry_id),
  writer_fenced INTEGER NOT NULL CHECK(writer_fenced=1),
  commit_eligibility TEXT NOT NULL CHECK(commit_eligibility='retired'),
  recorded_at TEXT NOT NULL,
  FOREIGN KEY(run_id,attempt_id) REFERENCES attempt_identities(run_id,attempt_id)
) STRICT;
CREATE TRIGGER usage_classifications_session BEFORE INSERT ON usage_classifications
WHEN NOT EXISTS (
  SELECT 1 FROM execution_session_attempts a
  WHERE a.run_id=NEW.run_id AND a.attempt_id=NEW.attempt_id
    AND a.execution_session_ref=NEW.execution_session_ref
)
BEGIN SELECT RAISE(ABORT,'discard session does not belong to attempt'); END;
CREATE TRIGGER usage_classifications_no_update BEFORE UPDATE ON usage_classifications
BEGIN SELECT RAISE(ABORT,'usage disposition is immutable'); END;
CREATE TRIGGER usage_classifications_no_delete BEFORE DELETE ON usage_classifications
BEGIN SELECT RAISE(ABORT,'usage disposition is immutable'); END;

CREATE TRIGGER usage_attributions_session_update BEFORE UPDATE OF attempt_id,execution_session_ref ON usage_attributions
WHEN NEW.attempt_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM execution_session_attempts a
  WHERE a.run_id=NEW.run_id AND a.attempt_id=NEW.attempt_id
    AND a.execution_session_ref=NEW.execution_session_ref
)
BEGIN SELECT RAISE(ABORT,'usage session does not belong to attempt'); END;
CREATE TRIGGER usage_attributions_no_delete BEFORE DELETE ON usage_attributions
BEGIN SELECT RAISE(ABORT,'usage attribution history is retained'); END;
