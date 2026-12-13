-- Control v12 uses application-level pairing; there is no cross-store FK.
CREATE TABLE account_reservations (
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
  UNIQUE(project_id,operation_id)
) STRICT;
CREATE UNIQUE INDEX account_reservations_live_attempt ON account_reservations(project_id,attempt_id) WHERE status='held';
CREATE INDEX account_reservations_capacity ON account_reservations(account_group_id,status);
CREATE INDEX account_reservations_scope ON account_reservations(resource_scope_id,class,status);
CREATE TRIGGER account_reservations_identity BEFORE UPDATE ON account_reservations
WHEN NEW.reservation_id IS NOT OLD.reservation_id OR NEW.operation_id IS NOT OLD.operation_id
 OR NEW.project_id IS NOT OLD.project_id OR NEW.run_id IS NOT OLD.run_id OR NEW.attempt_id IS NOT OLD.attempt_id
 OR NEW.account_group_id IS NOT OLD.account_group_id OR NEW.resource_scope_id IS NOT OLD.resource_scope_id
 OR NEW.class IS NOT OLD.class OR NEW.evidence_ref IS NOT OLD.evidence_ref
 OR NEW.capacity_basis IS NOT OLD.capacity_basis OR NEW.request_body IS NOT OLD.request_body
 OR NEW.admission_body IS NOT OLD.admission_body OR NEW.approval IS NOT OLD.approval OR NEW.hold IS NOT OLD.hold
 OR (OLD.status <> 'held' AND NEW.status <> OLD.status)
 OR (OLD.settlement_body IS NOT NULL AND NEW.settlement_body IS NOT OLD.settlement_body)
BEGIN SELECT RAISE(ABORT,'immutable reservation identity, deadline or receipt'); END;
CREATE TRIGGER account_reservations_retain BEFORE DELETE ON account_reservations
BEGIN SELECT RAISE(ABORT,'account exposure must survive project loss'); END;

CREATE TABLE account_reservations_conflicts (
  reservation_id TEXT NOT NULL REFERENCES account_reservations(reservation_id),
  digest TEXT NOT NULL,
  body TEXT NOT NULL CHECK(json_valid(body)),
  PRIMARY KEY(reservation_id,digest)
) STRICT;
