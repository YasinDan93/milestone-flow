-- Project v11 consumes verified v3 identities.
CREATE TABLE budget_reservations (
  reservation_id TEXT PRIMARY KEY NOT NULL,
  operation_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  account_group_id TEXT NOT NULL,
  resource_scope_id TEXT NOT NULL,
  class TEXT NOT NULL CHECK(class IN ('normal','overhead')),
  evidence_ref TEXT NOT NULL CHECK(length(evidence_ref)>0),
  capacity_basis TEXT NOT NULL CHECK(json_valid(capacity_basis)),
  request_body TEXT NOT NULL CHECK(json_valid(request_body)),
  admission_body TEXT NOT NULL CHECK(json_valid(admission_body)),
  approval TEXT NOT NULL CHECK(json_valid(approval)),
  hold TEXT NOT NULL CHECK(json_valid(hold)),
  amounts TEXT NOT NULL CHECK(json_valid(amounts) AND json_type(amounts)='array'),
  resource_records TEXT NOT NULL CHECK(json_valid(resource_records) AND json_type(resource_records)='array'),
  status TEXT NOT NULL CHECK(status IN ('held','settled','released')),
  phase TEXT NOT NULL CHECK(phase IN ('prepared','confirmed','settling')),
  receipt_id TEXT,
  settlement_body TEXT CHECK(settlement_body IS NULL OR json_valid(settlement_body)),
  settlement_result TEXT CHECK(settlement_result IS NULL OR json_valid(settlement_result)),
  blocked_reason TEXT,
  UNIQUE(project_id,operation_id),
  FOREIGN KEY(run_id,project_id) REFERENCES run_identities(run_id,project_id),
  FOREIGN KEY(run_id,attempt_id) REFERENCES attempt_identities(run_id,attempt_id)
) STRICT;
CREATE UNIQUE INDEX budget_reservations_live_attempt ON budget_reservations(project_id,attempt_id) WHERE status='held';
CREATE INDEX budget_reservations_capacity ON budget_reservations(account_group_id,status);
CREATE INDEX budget_reservations_scope ON budget_reservations(resource_scope_id,class,status);
CREATE TRIGGER budget_reservations_identity BEFORE UPDATE ON budget_reservations
WHEN NEW.reservation_id IS NOT OLD.reservation_id OR NEW.operation_id IS NOT OLD.operation_id
 OR NEW.project_id IS NOT OLD.project_id OR NEW.run_id IS NOT OLD.run_id OR NEW.attempt_id IS NOT OLD.attempt_id
 OR NEW.account_group_id IS NOT OLD.account_group_id OR NEW.resource_scope_id IS NOT OLD.resource_scope_id
 OR NEW.class IS NOT OLD.class OR NEW.evidence_ref IS NOT OLD.evidence_ref
 OR NEW.capacity_basis IS NOT OLD.capacity_basis OR NEW.request_body IS NOT OLD.request_body
 OR NEW.admission_body IS NOT OLD.admission_body OR NEW.approval IS NOT OLD.approval OR NEW.hold IS NOT OLD.hold
 OR (OLD.status <> 'held' AND NEW.status <> OLD.status)
 OR (OLD.settlement_body IS NOT NULL AND NEW.settlement_body IS NOT OLD.settlement_body)
BEGIN SELECT RAISE(ABORT,'immutable reservation identity, deadline or receipt'); END;

CREATE TABLE budget_reservations_conflicts (
  reservation_id TEXT NOT NULL REFERENCES budget_reservations(reservation_id),
  digest TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(reservation_id,digest)
) STRICT;
