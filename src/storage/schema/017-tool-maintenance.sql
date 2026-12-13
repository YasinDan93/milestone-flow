-- Control v17: live candidate reviewer validation/activation and per-installation exclusive maintenance gates.

CREATE TABLE reviewer_qualifications (
  qualification_id TEXT PRIMARY KEY NOT NULL,
  adapter_id TEXT NOT NULL CHECK(length(adapter_id) > 0),
  executable_path TEXT NOT NULL CHECK(length(executable_path) > 0),
  observed_version TEXT,
  validation_evidence_json TEXT NOT NULL CHECK(json_valid(validation_evidence_json)),
  status TEXT NOT NULL CHECK(status IN ('candidate_passed','candidate_failed','activated','revoked')),
  activated_at TEXT,
  recorded_at TEXT NOT NULL
) STRICT;
CREATE INDEX reviewer_qualifications_active ON reviewer_qualifications(adapter_id, status, recorded_at);

CREATE TABLE installation_maintenance_gates (
  installation_ref TEXT PRIMARY KEY NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('idle','draining','maintaining')),
  epoch INTEGER NOT NULL CHECK(epoch >= 1),
  reason TEXT,
  active_run_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(active_run_ids_json) AND json_type(active_run_ids_json) = 'array'),
  updated_at TEXT NOT NULL
) STRICT;
