import { canonicalStringify, isPlainRecord } from './canonical-json.ts';
import { invalid, ProtocolError, protocolFailure, type Failure } from './errors.ts';
import { schemas } from './records.ts';
import { assertUuid, assertVersion } from './scalars.ts';
import { bool, digest, nullable, object, oneOf, text, uuid, version, type WireType } from './schemas.ts';

const { ArtifactRef, IdRef, TextRef } = schemas;
const nullableUuid = nullable(uuid);
const emptyArguments = object({});
const draftQuery = object({ draft_id: nullableUuid });
const planInputs = object({
  milestone: IdRef,
  design_bundle: ArtifactRef,
  resolved_configuration: ArtifactRef,
  local_code_basis: ArtifactRef,
  policy: ArtifactRef,
});
const backupInputs = object({ project_id: uuid, backup_manifest: nullable(ArtifactRef) });

// The named protocol operations in chapter 02 §§7 and 10. HTTP routes and
// privileged user-decision callbacks have separate entry points.
const operations = {
  'plan.read': object({ project_id: uuid, entity_id: uuid, revision: nullable(version) }),
  'plan.propose': object({ base: nullable(IdRef), proposal: ArtifactRef, bundle_draft_id: nullableUuid }),
  'design.bundle.publish': object({ draft_id: uuid, expected_draft_version: version, manifest: ArtifactRef }),
  'plan.validate': planInputs,
  'plan.snapshot': planInputs,
  'approval.present': object({ snapshot_id: uuid }),
  'run.start': object({ snapshot_id: uuid, approval_id: uuid, predecessor_run_id: nullableUuid }),
  'run.pause': emptyArguments,
  'run.resume': emptyArguments,
  'run.terminate': object({ reason: TextRef, recovery_decision_receipt_id: nullableUuid }),
  'binding.release': object({ mode: oneOf('normal', 'recovery'), decision_receipt_id: nullableUuid }),
  'binding.acquire': object({ control_session_ref: uuid, resume: bool }),
  'work.next': object({ capability_manifest_digest: digest }),
  'attempt.acknowledge': object({ attempt_id: uuid, native_request_id: text, acknowledgement: ArtifactRef }),
  'attempt.report': object({ attempt_id: uuid, result: ArtifactRef, manifest: ArtifactRef }),
  'artifact.register': object({ upload_id: uuid, artifact: ArtifactRef }),
  'acceptance.evaluate': object({ run_id: uuid, candidate_manifest: ArtifactRef }),
  'settings.read': draftQuery,
  'settings.update': schemas.SettingsUpdate,
  'project.settings.read': draftQuery,
  'project.settings.update': schemas.ProjectSettingsUpdate,
  'project.basis.observe': object({ scope_manifest: ArtifactRef, previous_basis_id: nullableUuid }),
  'upgrade.preflight': object({ target_release: text }),
  'project.register': object({ root_ref: uuid, environment_id: uuid }),
  'project.import': object({ source_manifest: ArtifactRef, inventory: ArtifactRef, baseline_definition: ArtifactRef }),
  'design.export': object({ project_id: uuid, definition_manifest: ArtifactRef }),
  'design.import': object({ portable_manifest: ArtifactRef, target_root_ref: uuid }),
  'recovery.export': backupInputs,
  'recovery.restore': backupInputs,
};

type Operation = keyof typeof operations;

// Before operation validation the envelope can carry a caller's operation
// string. Once checked, its operation discriminates the exact argument type.
export type Command<K extends string = string> = {
  protocol_version: '1.0';
  command_id: string;
  project_id: string | null;
  run_id: string | null;
  expected_version: number;
  binding_generation: number | null;
} & (K extends Operation
  ? { operation: K; arguments: WireType<(typeof operations)[K]> }
  : { operation: K; arguments: Record<string, unknown> });

const fields = ['protocol_version', 'command_id', 'project_id', 'run_id',
  'expected_version', 'binding_generation', 'operation', 'arguments'];

export function validateCommandEnvelope(input: unknown): Command {
  if (!isPlainRecord(input)) invalid('A command must be a plain object.');
  // Reject accessors and non-JSON values before reading any caller-controlled field.
  const value: Record<string, unknown> = JSON.parse(canonicalStringify(input));
  const keys = Object.keys(value);
  if (keys.length !== fields.length || fields.some((field) => !keys.includes(field))) {
    invalid('The command envelope has missing or unknown fields.');
  }
  if (typeof value.protocol_version !== 'string') invalid('A protocol version is required.');
  if (value.protocol_version !== '1.0') {
    throw new ProtocolError('UNSUPPORTED_PROTOCOL', 'Unsupported command protocol version.');
  }
  assertUuid(value.command_id);
  for (const field of ['project_id', 'run_id']) {
    if (value[field] !== null) assertUuid(value[field]);
  }
  assertVersion(value.expected_version, true);
  if (value.binding_generation !== null) assertVersion(value.binding_generation);
  if (typeof value.operation !== 'string' || value.operation.trim() === '') invalid('An operation is required.');
  if (!isPlainRecord(value.arguments)) invalid('Command arguments must be a plain object.');
  return value as Command;
}

function failureCommandId(input: unknown): string | null {
  if (!isPlainRecord(input)) return null;
  const field = Object.getOwnPropertyDescriptor(input, 'command_id');
  if (!field?.enumerable || !('value' in field)) return null;
  try {
    return assertUuid(field.value);
  } catch (error) {
    if (error instanceof ProtocolError) return null;
    throw error;
  }
}

export function validateCommand(input: unknown): Command<Operation> | Failure {
  try {
    const command = validateCommandEnvelope(input);
    if (!Object.hasOwn(operations, command.operation)) invalid('Unknown command operation.');
    const operation = command.operation as Operation;
    operations[operation].check(command.arguments);
    return command as Command<Operation>;
  } catch (error) {
    if (error instanceof ProtocolError) return protocolFailure(error, failureCommandId(input));
    throw error;
  }
}
