-- C04 project v3. Identity allocation records provenance, never execution authority.
CREATE TABLE run_identities (
  run_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  milestone_id TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(json_valid(provenance)),
  UNIQUE(project_id,milestone_id,run_id),
  UNIQUE(run_id,project_id)
) STRICT;
CREATE TABLE attempt_identities (
  attempt_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES run_identities(run_id),
  logical_step_key TEXT NOT NULL CHECK(length(logical_step_key)>0),
  provenance TEXT NOT NULL CHECK(json_valid(provenance)),
  UNIQUE(run_id,attempt_id),
  UNIQUE(run_id,attempt_id,logical_step_key)
) STRICT;
CREATE TABLE binding_identities (
  run_id TEXT NOT NULL REFERENCES run_identities(run_id),
  generation INTEGER NOT NULL CHECK(generation>0),
  control_session_ref TEXT NOT NULL CHECK(length(control_session_ref)>0),
  provenance TEXT NOT NULL CHECK(json_valid(provenance)),
  PRIMARY KEY(run_id,generation),
  UNIQUE(run_id,generation,control_session_ref)
) STRICT;
CREATE TABLE execution_sessions (
  execution_session_ref TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES run_identities(run_id),
  worker_route_id TEXT NOT NULL,
  execution_environment_id TEXT NOT NULL,
  launch_binding_generation INTEGER NOT NULL CHECK(launch_binding_generation>0),
  native_session_id TEXT,
  native_thread_id TEXT,
  native_turn_id TEXT,
  native_request_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('created','active','idle','unavailable','closed')),
  evidence TEXT NOT NULL CHECK(json_valid(evidence) AND json_type(evidence)='array'),
  UNIQUE(run_id,execution_session_ref),
  FOREIGN KEY(run_id,launch_binding_generation) REFERENCES binding_identities(run_id,generation)
) STRICT;
CREATE TABLE execution_session_attempts (
  execution_session_ref TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  logical_step_key TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(json_valid(provenance)),
  UNIQUE(run_id,attempt_id,execution_session_ref),
  FOREIGN KEY(run_id,execution_session_ref) REFERENCES execution_sessions(run_id,execution_session_ref),
  FOREIGN KEY(run_id,attempt_id,logical_step_key) REFERENCES attempt_identities(run_id,attempt_id,logical_step_key)
) STRICT;
CREATE TABLE receipt_attempt_links (
  receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES receipts(receipt_id),
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  logical_step_key TEXT NOT NULL,
  execution_session_ref TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(json_valid(provenance)),
  FOREIGN KEY(run_id,attempt_id,logical_step_key) REFERENCES attempt_identities(run_id,attempt_id,logical_step_key),
  FOREIGN KEY(run_id,attempt_id,execution_session_ref)
    REFERENCES execution_session_attempts(run_id,attempt_id,execution_session_ref)
) STRICT;
CREATE TABLE native_request_observations (
  observation_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  execution_session_ref TEXT NOT NULL,
  native_thread_id TEXT NOT NULL,
  native_session_id TEXT,
  native_turn_id TEXT,
  native_request_id TEXT NOT NULL,
  native_connection_id TEXT NOT NULL CHECK(length(native_connection_id)>0),
  native_request_key TEXT NOT NULL CHECK(json_valid(native_request_key) AND json_type(native_request_key) IN ('text','integer')),
  request TEXT NOT NULL CHECK(json_valid(request)),
  response TEXT NOT NULL CHECK(json_valid(response)),
  acknowledgement TEXT NOT NULL CHECK(json_valid(acknowledgement)),
  UNIQUE(execution_session_ref,native_connection_id,native_request_key),
  FOREIGN KEY(run_id,attempt_id,execution_session_ref)
    REFERENCES execution_session_attempts(run_id,attempt_id,execution_session_ref)
) STRICT;
CREATE TABLE chat_notices (
  notice_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  origin_event_id TEXT NOT NULL,
  event_sequence INTEGER NOT NULL CHECK(event_sequence>=0),
  content_ref TEXT NOT NULL CHECK(json_valid(content_ref)),
  challenge_id TEXT,
  UNIQUE(project_id,origin_event_id),
  UNIQUE(run_id,notice_id),
  FOREIGN KEY(run_id,project_id) REFERENCES run_identities(run_id,project_id)
) STRICT;
CREATE TABLE chat_notice_deliveries (
  notice_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  binding_generation INTEGER NOT NULL CHECK(binding_generation>0),
  control_session_ref TEXT NOT NULL,
  interaction_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','displayed')),
  presentation_ref TEXT CHECK(presentation_ref IS NULL OR json_valid(presentation_ref)),
  PRIMARY KEY(notice_id,binding_generation),
  CHECK((status='pending' AND presentation_ref IS NULL) OR (status='displayed' AND presentation_ref IS NOT NULL)),
  FOREIGN KEY(run_id,notice_id) REFERENCES chat_notices(run_id,notice_id),
  FOREIGN KEY(run_id,binding_generation,control_session_ref)
    REFERENCES binding_identities(run_id,generation,control_session_ref)
) STRICT;
CREATE TABLE chat_notice_interactions (
  notice_id TEXT NOT NULL,
  binding_generation INTEGER NOT NULL,
  interaction_id TEXT NOT NULL,
  PRIMARY KEY(notice_id,binding_generation,interaction_id),
  FOREIGN KEY(notice_id,binding_generation) REFERENCES chat_notice_deliveries(notice_id,binding_generation)
) STRICT;
CREATE INDEX pending_chat_notices ON chat_notices(run_id,event_sequence,notice_id);
CREATE TABLE supervisor_inbox_consumptions (
  launch_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq>=0),
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  execution_session_ref TEXT NOT NULL,
  header_sha256 TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  original_ref TEXT NOT NULL CHECK(json_valid(original_ref)),
  PRIMARY KEY(launch_id,seq),
  FOREIGN KEY(run_id,attempt_id,execution_session_ref)
    REFERENCES execution_session_attempts(run_id,attempt_id,execution_session_ref)
) STRICT;
CREATE TRIGGER immutable_run_identity BEFORE UPDATE ON run_identities BEGIN SELECT RAISE(ABORT,'immutable run identity'); END;
CREATE TRIGGER immutable_attempt_identity BEFORE UPDATE ON attempt_identities BEGIN SELECT RAISE(ABORT,'immutable attempt identity'); END;
CREATE TRIGGER immutable_binding_identity BEFORE UPDATE ON binding_identities BEGIN SELECT RAISE(ABORT,'immutable binding identity'); END;
CREATE TRIGGER immutable_session_scope BEFORE UPDATE OF execution_session_ref,run_id,worker_route_id,execution_environment_id,launch_binding_generation ON execution_sessions
BEGIN SELECT RAISE(ABORT,'immutable session scope'); END;
CREATE TRIGGER distinct_worker_control_session BEFORE INSERT ON execution_sessions
WHEN EXISTS(SELECT 1 FROM binding_identities WHERE control_session_ref=NEW.execution_session_ref)
BEGIN SELECT RAISE(ABORT,'worker session cannot be a control session'); END;
CREATE TRIGGER distinct_control_worker_session BEFORE INSERT ON binding_identities
WHEN EXISTS(SELECT 1 FROM execution_sessions WHERE execution_session_ref=NEW.control_session_ref)
BEGIN SELECT RAISE(ABORT,'control session cannot be a worker session'); END;
CREATE TRIGGER immutable_session_attempt BEFORE UPDATE ON execution_session_attempts BEGIN SELECT RAISE(ABORT,'immutable attempt session'); END;
CREATE TRIGGER immutable_receipt_link BEFORE UPDATE ON receipt_attempt_links BEGIN SELECT RAISE(ABORT,'immutable verified receipt link'); END;
CREATE TRIGGER immutable_native_request BEFORE UPDATE ON native_request_observations BEGIN SELECT RAISE(ABORT,'immutable native request'); END;
CREATE TRIGGER immutable_notice BEFORE UPDATE ON chat_notices BEGIN SELECT RAISE(ABORT,'immutable notice'); END;
CREATE TRIGGER immutable_delivery_scope BEFORE UPDATE OF notice_id,run_id,binding_generation,control_session_ref ON chat_notice_deliveries
BEGIN SELECT RAISE(ABORT,'immutable notice binding'); END;
CREATE TRIGGER preserve_displayed_notice BEFORE UPDATE ON chat_notice_deliveries
WHEN OLD.status='displayed'
BEGIN SELECT RAISE(ABORT,'presentation already recorded'); END;
CREATE TRIGGER immutable_inbox_consumption BEFORE UPDATE ON supervisor_inbox_consumptions BEGIN SELECT RAISE(ABORT,'immutable inbox consumption'); END;

-- Historical identity/evidence is append-only, including when it currently has no children.
CREATE TRIGGER retain_run_identity BEFORE DELETE ON run_identities BEGIN SELECT RAISE(ABORT,'retain run provenance'); END;
CREATE TRIGGER retain_attempt_identity BEFORE DELETE ON attempt_identities BEGIN SELECT RAISE(ABORT,'retain attempt provenance'); END;
CREATE TRIGGER retain_binding_identity BEFORE DELETE ON binding_identities BEGIN SELECT RAISE(ABORT,'retain binding provenance'); END;
CREATE TRIGGER retain_execution_session BEFORE DELETE ON execution_sessions BEGIN SELECT RAISE(ABORT,'retain execution session'); END;
CREATE TRIGGER retain_session_attempt BEFORE DELETE ON execution_session_attempts BEGIN SELECT RAISE(ABORT,'retain session attempt'); END;
CREATE TRIGGER retain_receipt_link BEFORE DELETE ON receipt_attempt_links BEGIN SELECT RAISE(ABORT,'retain receipt attribution'); END;
CREATE TRIGGER retain_native_observation BEFORE DELETE ON native_request_observations BEGIN SELECT RAISE(ABORT,'retain native observation'); END;
CREATE TRIGGER retain_notice BEFORE DELETE ON chat_notices BEGIN SELECT RAISE(ABORT,'retain originating notice'); END;
CREATE TRIGGER retain_notice_delivery BEFORE DELETE ON chat_notice_deliveries BEGIN SELECT RAISE(ABORT,'retain notice presentation'); END;
CREATE TRIGGER retain_notice_interaction BEFORE DELETE ON chat_notice_interactions BEGIN SELECT RAISE(ABORT,'retain notice interaction'); END;
CREATE TRIGGER immutable_notice_interaction BEFORE UPDATE ON chat_notice_interactions BEGIN SELECT RAISE(ABORT,'immutable notice interaction'); END;
CREATE TRIGGER retain_inbox_consumption BEFORE DELETE ON supervisor_inbox_consumptions BEGIN SELECT RAISE(ABORT,'retain inbox consumption'); END;
CREATE TRIGGER immutable_observed_thread BEFORE UPDATE OF native_thread_id ON execution_sessions
WHEN OLD.native_thread_id IS NOT NULL AND NEW.native_thread_id IS NOT OLD.native_thread_id
BEGIN SELECT RAISE(ABORT,'native thread cannot be rebound'); END;
CREATE TRIGGER immutable_observed_session BEFORE UPDATE OF native_session_id ON execution_sessions
WHEN OLD.native_session_id IS NOT NULL AND NEW.native_session_id IS NOT OLD.native_session_id
BEGIN SELECT RAISE(ABORT,'native session cannot be rebound'); END;

CREATE TABLE codex_decision_receipts (
  challenge_id TEXT PRIMARY KEY NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  challenge_digest TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  receipt TEXT NOT NULL CHECK(json_valid(receipt))
) STRICT;
CREATE TRIGGER immutable_codex_decision BEFORE UPDATE ON codex_decision_receipts
BEGIN SELECT RAISE(ABORT,'immutable native decision'); END;
CREATE TRIGGER retain_codex_decision BEFORE DELETE ON codex_decision_receipts
BEGIN SELECT RAISE(ABORT,'retain native decision'); END;

-- C04 owns the immutable relationship; C03 owns launch/pipe/cutoff implementation.
CREATE TABLE codex_worker_launches (
  launch_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  execution_session_ref TEXT NOT NULL UNIQUE,
  workspace TEXT NOT NULL UNIQUE,
  supervisor_identity TEXT NOT NULL UNIQUE CHECK(json_valid(supervisor_identity)),
  worker_identity TEXT NOT NULL UNIQUE CHECK(json_valid(worker_identity)),
  ownership TEXT NOT NULL CHECK(json_valid(ownership)),
  FOREIGN KEY(run_id,attempt_id,execution_session_ref)
    REFERENCES execution_session_attempts(run_id,attempt_id,execution_session_ref)
) STRICT;
CREATE TRIGGER immutable_codex_launch BEFORE UPDATE ON codex_worker_launches
BEGIN SELECT RAISE(ABORT,'immutable dedicated worker launch'); END;
CREATE TRIGGER retain_codex_launch BEFORE DELETE ON codex_worker_launches
BEGIN SELECT RAISE(ABORT,'retain original launch identity'); END;

CREATE UNIQUE INDEX codex_dedicated_native_thread ON execution_sessions(native_thread_id) WHERE native_thread_id IS NOT NULL;

-- A durable physical request is claimed before publication to the C03 input queue.
-- A partial publication or an unknown result retains the claim across restart.
CREATE TABLE codex_native_sends (
  launch_id TEXT NOT NULL REFERENCES codex_worker_launches(launch_id),
  request_key TEXT NOT NULL CHECK(json_valid(request_key)),
  input_sequence INTEGER NOT NULL CHECK(input_sequence>=0),
  request TEXT NOT NULL CHECK(json_valid(request)),
  PRIMARY KEY(launch_id,request_key),
  UNIQUE(launch_id,input_sequence)
) STRICT;
CREATE TRIGGER immutable_codex_send BEFORE UPDATE ON codex_native_sends
BEGIN SELECT RAISE(ABORT,'retain original physical request'); END;
CREATE TRIGGER retain_codex_send BEFORE DELETE ON codex_native_sends
BEGIN SELECT RAISE(ABORT,'retain unresolved native exposure'); END;

-- Durable C04 transport handoff, written only by the service's admitted-work
-- transition. These rows do not allocate runs, approve snapshots or reserve funds.
CREATE TABLE codex_service_artifacts (
  digest TEXT PRIMARY KEY NOT NULL,
  byte_length TEXT NOT NULL,
  media_type TEXT NOT NULL,
  bytes BLOB NOT NULL
) STRICT;
CREATE TABLE codex_service_work (
  execution_session_ref TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  admission TEXT NOT NULL CHECK(json_valid(admission)),
  admission_ref TEXT NOT NULL CHECK(json_valid(admission_ref)),
  lineage TEXT CHECK(lineage IS NULL OR json_valid(lineage)),
  checkpoint_file TEXT,
  predecessor_attempt_id TEXT,
  eligibility TEXT NOT NULL CHECK(eligibility IN ('eligible','retired','held')),
  delivery TEXT NOT NULL DEFAULT 'pending' CHECK(delivery IN ('pending','acknowledged','unknown')),
  receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
  latest_observation_digest TEXT REFERENCES codex_service_artifacts(digest),
  FOREIGN KEY(run_id,attempt_id,execution_session_ref)
    REFERENCES execution_session_attempts(run_id,attempt_id,execution_session_ref),
  FOREIGN KEY(run_id,predecessor_attempt_id) REFERENCES attempt_identities(run_id,attempt_id),
  CHECK(predecessor_attempt_id IS NULL OR predecessor_attempt_id<>attempt_id)
) STRICT;
CREATE TABLE codex_service_observations (
  execution_session_ref TEXT NOT NULL REFERENCES codex_service_work(execution_session_ref),
  evidence_digest TEXT NOT NULL REFERENCES codex_service_artifacts(digest),
  observation TEXT NOT NULL CHECK(json_valid(observation)),
  PRIMARY KEY(execution_session_ref,evidence_digest)
) STRICT;
CREATE TRIGGER immutable_codex_service_work BEFORE UPDATE OF execution_session_ref,run_id,attempt_id,admission,admission_ref,lineage,checkpoint_file,predecessor_attempt_id ON codex_service_work
BEGIN SELECT RAISE(ABORT,'retain admitted handoff'); END;
CREATE TRIGGER retired_codex_service_work BEFORE UPDATE OF eligibility ON codex_service_work
WHEN OLD.eligibility='retired' AND NEW.eligibility<>'retired'
BEGIN SELECT RAISE(ABORT,'retired handoff cannot revive'); END;
CREATE TRIGGER retain_codex_service_work BEFORE DELETE ON codex_service_work
BEGIN SELECT RAISE(ABORT,'retain admitted handoff'); END;
CREATE TRIGGER immutable_codex_service_artifact BEFORE UPDATE ON codex_service_artifacts
BEGIN SELECT RAISE(ABORT,'retain service original'); END;
CREATE TRIGGER retain_codex_service_artifact BEFORE DELETE ON codex_service_artifacts
BEGIN SELECT RAISE(ABORT,'retain service original'); END;
CREATE TRIGGER immutable_codex_service_observation BEFORE UPDATE ON codex_service_observations
BEGIN SELECT RAISE(ABORT,'retain service observation'); END;
CREATE TRIGGER retain_codex_service_observation BEFORE DELETE ON codex_service_observations
BEGIN SELECT RAISE(ABORT,'retain service observation'); END;

CREATE TABLE codex_service_control_inputs (
  kind TEXT NOT NULL CHECK(kind IN ('challenge','notice_origin')),
  id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES run_identities(run_id),
  original_ref TEXT NOT NULL CHECK(json_valid(original_ref)),
  PRIMARY KEY(kind,id,run_id)
) STRICT;
CREATE TRIGGER immutable_codex_service_control_input BEFORE UPDATE ON codex_service_control_inputs
BEGIN SELECT RAISE(ABORT,'retain control input'); END;
CREATE TRIGGER retain_codex_service_control_input BEFORE DELETE ON codex_service_control_inputs
BEGIN SELECT RAISE(ABORT,'retain control input'); END;

-- Service-only admission API. Record the intended launch before native operation.
-- A claimed/unknown launch may only recover its original C03 evidence, never relaunch.
CREATE TABLE codex_admission_intents (
  execution_session_ref TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  launch_id TEXT NOT NULL UNIQUE,
  workspace TEXT NOT NULL UNIQUE,
  original TEXT NOT NULL CHECK(json_valid(original)),
  eligibility TEXT NOT NULL CHECK(eligibility IN ('eligible','held','retired')),
  launch_state TEXT NOT NULL DEFAULT 'pending' CHECK(launch_state IN ('pending','claimed','armed','unknown')),
  ownership TEXT CHECK(ownership IS NULL OR json_valid(ownership)),
  FOREIGN KEY(run_id,project_id) REFERENCES run_identities(run_id,project_id),
  FOREIGN KEY(run_id,attempt_id,execution_session_ref)
    REFERENCES execution_session_attempts(run_id,attempt_id,execution_session_ref),
  CHECK((launch_state='armed')=(ownership IS NOT NULL))
) STRICT;
CREATE TRIGGER immutable_codex_intent BEFORE UPDATE OF execution_session_ref,project_id,run_id,attempt_id,launch_id,workspace,original ON codex_admission_intents
BEGIN SELECT RAISE(ABORT,'retain original admission intent'); END;
CREATE TRIGGER retain_codex_intent BEFORE DELETE ON codex_admission_intents
BEGIN SELECT RAISE(ABORT,'retain admission evidence'); END;
CREATE TRIGGER retired_codex_intent BEFORE UPDATE OF eligibility ON codex_admission_intents
WHEN OLD.eligibility='retired' AND NEW.eligibility<>'retired'
BEGIN SELECT RAISE(ABORT,'retired admission cannot revive'); END;
CREATE TRIGGER no_codex_relaunch BEFORE UPDATE OF launch_state ON codex_admission_intents
WHEN (OLD.launch_state<>'pending' AND NEW.launch_state='pending') OR
     (OLD.launch_state='armed' AND NEW.launch_state<>'armed')
BEGIN SELECT RAISE(ABORT,'retain launch claim'); END;
CREATE TRIGGER immutable_codex_ownership BEFORE UPDATE OF ownership ON codex_admission_intents
WHEN OLD.ownership IS NOT NULL AND NEW.ownership IS NOT OLD.ownership
BEGIN SELECT RAISE(ABORT,'retain launch ownership'); END;
