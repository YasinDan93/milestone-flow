import { canonicalStringify } from './canonical-json.ts';
import { isMessageKey } from '../locales/messages.ts';
import { errorCodes, invalid, ProtocolError, protocolFailure } from './errors.ts';
import type { Failure } from './errors.ts';
import {
  anyOf, bool, constant, count, digest, draftOf, integer, list, nonnegative, nullable, object, oneOf,
  checkResourceUnit, optionalFields, parameters, refine, relPath, selfHashed, shared, unique, text, time, uuid, variants, version,
} from './schemas.ts';
import type { Schema, WireType } from './schemas.ts';

const {
  locale, kind, reviewMode, maybeUuid, maybeText, maybeVersion, ids,
  texts, languages, ArtifactRef, maybeArtifact, artifacts, TextRef, IdRef,
  refs, DefinitionTarget, Cursor, ValidationIssue, issues, Provenance, MaterialRef,
  OutputSpec, AcceptanceCriterion, unitFields, Limit, Amount,
} = shared;

const Definition = selfHashed(refine(object({
  schema_version: oneOf('1.0'), id: uuid, kind, parent_id: maybeUuid, revision: version,
  display_id: text, title: text, goal: TextRef, background: nullable(TextRef),
  intended_outcomes: list(TextRef), description: TextRef, scope: TextRef, inputs: list(MaterialRef),
  outputs: list(OutputSpec), dependencies: refs, acceptance: list(AcceptanceCriterion),
  allowed_paths: list(relPath), design_content_languages: nullable(languages), provenance: list(Provenance),
  previous_revision: maybeVersion, content_digest: digest,
}), value => {
  const project = value.kind === 'project';
  if (project !== (value.parent_id === null)) invalid('Only the project root has no parent.');
  if (project !== (value.design_content_languages !== null)) invalid('Only the project root selects design languages.');
}, true), 'content_digest');
const DefinitionHead = object({ entity_id: uuid, revision: version, state_version: version });
const CheckDefinition = object({ check_id: uuid, criterion_ids: ids, task_spec: ArtifactRef, expected_result_schema: ArtifactRef });
const DesignTranslation = object({
  translation_id: uuid, source: IdRef, field_pointer: text, source_text_digest: digest,
  locale, text: TextRef, reused_from_translation_id: maybeUuid, reuse_evidence: maybeArtifact,
});
const DesignBundleDraft = object({
  draft_id: uuid, project_id: uuid, draft_version: version, predecessor_bundle_id: maybeUuid,
  source_revisions: refs, selected_languages: languages,
  state: oneOf('drafting', 'translating', 'validating', 'blocked'), issues,
});
const DesignBundleManifest = selfHashed(object({
  bundle_id: uuid, project_id: uuid, source_revisions: refs, language_selection_revision: IdRef,
  selected_languages: languages, source_manifest: ArtifactRef, language_files: list(object({ locale, manifest: ArtifactRef })),
  translation_refs: artifacts, completeness_evidence: ArtifactRef, translation_consistency_evidence: ArtifactRef,
  digest,
}), 'digest');

const ReviewerProfile = object({
  profile_id: uuid, revision: version, enabled: bool, label: text, adapter_id: text,
  executable_ref: uuid, native_identity_ref: uuid, model_id: text, reasoning: maybeText,
  account_group_id: uuid, credential_ref: maybeText, tag_ids: texts, purpose_ids: texts,
  priority: integer, capability_evidence: artifacts,
});
const ReviewTag = selfHashed(object({
  tag_id: text, revision: version, name: text, description: text, priority: integer, definition_digest: digest,
}), 'definition_digest');
const ImplementationSelection = object({
  worker_route_id: uuid, profile_ref: uuid, model_id: text, reasoning: maybeText,
  capability_version: text, capability_evidence: artifacts,
});
const ImplementationRoles = object({
  implementation: ImplementationSelection, complex_implementation: ImplementationSelection,
  explicit_repair_override: nullable(ImplementationSelection),
});
const TagAssignment = object({
  assignment_id: uuid, target: IdRef, review_node_id: uuid,
  matched_tags: list(object({ tag_id: text, revision: version, definition_digest: digest })),
  reason: TextRef, governing_tag_id: maybeText, assignment_source: ArtifactRef,
});
const AccountGroup = object({
  account_group_id: uuid, label: text, native_account_ref: uuid, observation_policy_ref: ArtifactRef,
  capacity_policy_ref: ArtifactRef,
});
const SettingsValues = refine(object({
  locale, login_startup: bool, work_root_ref: uuid, host_connection_ids: ids, worker_route_ids: ids,
  model_mode: oneOf('default', 'custom'), default_configuration: ArtifactRef, custom_draft_id: maybeUuid,
  implementation_roles: ImplementationRoles, reviewer_profiles: list(ReviewerProfile), review_tags: list(ReviewTag),
  account_groups: list(AccountGroup), review_default: reviewMode,
  concurrency: object({ writing_attempts_per_project: integer, total_active_operations: integer }),
}), value => {
  const tags = value.review_tags.map(tag => tag.tag_id);
  unique(tags, 'tag ID');
  unique(value.reviewer_profiles.map(profile => profile.profile_id), 'reviewer ID');
  const knownTags = new Set(tags);
  for (const profile of value.reviewer_profiles) {
    if (profile.tag_ids.some(tag => !knownTags.has(tag))) invalid('Unknown tag in reviewer profile.');
  }
  if (value.concurrency.writing_attempts_per_project < 1 || value.concurrency.total_active_operations < 1) {
    invalid('Effective concurrency must be positive.');
  }
}, true);
const SettingsDraft = object({
  draft_id: uuid, base_effective_revision: version, draft_version: version,
  values: draftOf(SettingsValues), validation_issues: issues,
});
const SettingsRevision = selfHashed(object({
  revision: version, values: SettingsValues, digest, applied_at: time, actor_ref: uuid,
  predecessor_revision: maybeVersion,
}), 'digest');
const ProjectReviewerChoice = object({
  choice_id: uuid, base_profile_id: maybeUuid, route_ref: uuid, label: text, enabled: bool,
  model_id: text, reasoning: maybeText, account_group_id: uuid, tag_ids: texts,
  purpose_ids: texts, priority: integer,
});
const ProjectExecutionOverrides = optionalFields({
  implementation_roles: ImplementationRoles, reviewer_choices: list(ProjectReviewerChoice),
  review_tags: list(ReviewTag), review_default: reviewMode,
  writing_attempts_per_project: refine(integer, amount => {
    if (amount < 1) invalid('Effective project concurrency must be positive.');
  }, true),
  workflow_policy: ArtifactRef,
});
const settingsMode = oneOf('inherit', 'custom');
const ProjectSettingsDraft = object({
  draft_id: uuid, project_id: uuid, draft_version: version, base_machine_revision: version,
  base_project_revision: maybeVersion, mode: settingsMode, overrides: draftOf(ProjectExecutionOverrides), issues,
});
const ProjectSettingsRevision = selfHashed(object({
  project_id: uuid, revision: version, mode: settingsMode, overrides: ProjectExecutionOverrides, digest, applied_at: time,
}), 'digest');
const ResolvedConfiguration = selfHashed(object({
  machine_revision: version, project_revision: maybeVersion, execution_values: ArtifactRef,
  field_provenance: ArtifactRef, digest,
}), 'digest');
const applyDraft = object({ mode: oneOf('apply_draft'), draft_id: uuid, expected_draft_version: version });
const SettingsUpdate = variants('mode', {
  apply_draft: applyDraft, set_locale: object({ mode: oneOf('set_locale'), locale }),
  save_draft: object({
    mode: oneOf('save_draft'), draft_id: maybeUuid, base_effective_revision: version,
    expected_draft_version: nonnegative, values: draftOf(SettingsValues),
  }),
});
const ProjectSettingsUpdate = variants('mode', {
  apply_draft: applyDraft, save_draft: object({ mode: oneOf('save_draft'), draft: ProjectSettingsDraft }),
  clear_overrides: object({
    mode: oneOf('clear_overrides'), field_pointers: texts, expected_project_revision: version,
  }),
});
const SettingsResult = object({ effective: SettingsRevision, draft: nullable(SettingsDraft), issues });
const AvailabilityObservation = object({
  profile_id: uuid, observed_at: time, status: oneOf('available', 'unavailable', 'unverified'),
  reason_code: maybeText, evidence: artifacts,
});

const ResourcePolicy = object({
  resource_scope_id: uuid, normal_limit: list(Limit), overhead_limit: nullable(list(Limit)),
  provider_actual_capacity: artifacts, admission_expires_at: nullable(time),
  admission_policy: ArtifactRef, stop_policy: ArtifactRef,
});
const PlanSnapshot = selfHashed(object({
  snapshot_id: uuid, project_id: uuid, milestone: IdRef, definitions: refs, design_bundle: ArtifactRef,
  local_code_basis: ArtifactRef, source_manifest: ArtifactRef, graph_manifest: ArtifactRef,
  check_manifest: ArtifactRef, allowed_change_manifest: ArtifactRef, recipient_manifest: ArtifactRef,
  settings_revision: version, project_settings_revision: maybeVersion, effective_settings: ArtifactRef,
  resolved_configuration: ArtifactRef, resource_policy: ResourcePolicy, review_policy: ArtifactRef,
  evaluation_policy: ArtifactRef, workflow_version: text, digest, parent_snapshot_id: maybeUuid,
  revision_diff: maybeArtifact,
}), 'digest');
const DecisionChallenge = refine(object({
  challenge_id: uuid, kind: oneOf('approval', 'acceptance', 'recovery'), snapshot_digest: digest,
  candidate_digest: nullable(digest), question_digest: digest, scope_digest: digest,
  nonce: refine(text, value => {
    if (!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)) invalid('Expected a 256-bit base64url nonce.');
  }),
  expires_at: time, allowed_decisions: texts,
}), value => {
  const decisions = value.allowed_decisions;
  unique(decisions, 'challenge decision');
  if (!decisions.length || decisions.some(choice => !choice.trim())) invalid('A challenge needs explicit choices.');
  const expected = value.kind === 'approval' ? ['approve','decline']
    : value.kind === 'acceptance' ? ['accept','changes_requested'] : null;
  if (expected && (expected.length !== decisions.length || !expected.every(choice => decisions.includes(choice)))) {
    invalid('Challenge choices do not match its kind.');
  }
  if (value.kind === 'acceptance' && value.candidate_digest === null) invalid('Acceptance must name a candidate.');
}, true);
const DecisionReceipt = object({
  receipt_id: uuid, challenge_id: uuid, decision: text, received_at: time, adapter_id: text,
  verified_actor_ref: uuid, verified_session_ref: uuid, native_receipt_ref: ArtifactRef, authenticity_evidence: ArtifactRef,
});
const Approval = object({
  approval_id: uuid, snapshot_id: uuid, snapshot_digest: digest, decision_receipt_id: uuid,
  scope_digest: digest, valid_from: time, admission_expires_at: nullable(time), revocation_receipt_id: maybeUuid,
});
const ApprovalInheritance = object({
  inheritance_id: uuid, approval_id: uuid, parent_snapshot_id: uuid, derived_snapshot_id: uuid,
  diff_digest: digest, rule_version: text, check_evidence: ArtifactRef, recorded_at: time,
});
const scope = oneOf('exact', 'subtree');
const EffectTarget = variants('kind', {
  local_path: object({ kind: oneOf('local_path'), environment_id: uuid, project_id: uuid, path: relPath, scope, conflict_key: digest }),
  remote_resource: object({
    kind: oneOf('remote_resource'), adapter_id: text, authority_namespace: text,
    resource_identity: texts, scope, conflict_key: digest,
  }),
});
const AttemptWriteScope = object({
  scope_id: uuid, attempt_id: uuid, environment_id: uuid, workspace_root_ref: uuid,
  allowed_paths: list(relPath), readonly_input_manifest: ArtifactRef, denied_root_refs: ids,
  binding_generation: version, expires_at: nullable(time),
});
const failureMessageKey: Schema<Failure['message_key']> = {
  check(value) { if (!isMessageKey(value)) invalid('Unknown localized failure message.'); },
};
const FailureRecord = refine(object({
  protocol_version: oneOf('1.0'), command_id: maybeUuid, code: oneOf(...errorCodes), reason_code: maybeText,
  message_key: failureMessageKey, parameters, retryable: bool, current_version: maybeVersion, evidence: artifacts,
}), value => {
  const preparation = value.code === 'FORBIDDEN' && value.reason_code === 'preparation_only'
    && value.message_key === 'preparation.execution_unavailable';
  if (!preparation && value.message_key !== 'error.' + value.code.toLowerCase()) invalid('Unknown guidance for this error code.');
}, true);
const ProjectSummary = object({
  project_id: uuid, title: text, availability: oneOf('available', 'unavailable'),
  current_run_ids: ids, source_updated_at: time, state_version: maybeVersion,
});
const WorkAssignment = object({
  attempt_id: uuid, step_id: uuid, snapshot_id: uuid, execution_session_ref: uuid,
  write_scope_id: maybeUuid, input_manifest: ArtifactRef, task_packet: ArtifactRef,
  budget_reservation_id: uuid, account_reservation_id: maybeUuid, binding_generation: version,
  expected_result_schema: ArtifactRef,
});
const ExecutionSession = object({
  execution_session_ref: uuid, run_id: uuid, worker_route_id: uuid, execution_environment_id: uuid,
  launch_binding_generation: version, native_session_id: maybeText, native_turn_id: maybeText,
  native_request_id: maybeText, status: oneOf('created', 'active', 'idle', 'unavailable', 'closed'), evidence: artifacts,
});
const WorkerContinuation = object({ completion_receipt: ArtifactRef, next_assignment: WorkAssignment });
const WorkerDispatchReceipt = object({
  delivery: oneOf('acknowledged', 'unknown'), native_session_id: maybeText, native_request_id: maybeText,
  native_turn_id: maybeText, acknowledgement: maybeArtifact,
});
const UsageObservation = refine(object({
  observation_id: uuid, attempt_id: uuid, source_namespace: text, native_meter_id: text, native_sequence: text,
  measurement_mode: oneOf('delta', 'cumulative'), ...unitFields, amount: nullable(count),
  certainty: oneOf('known', 'partial', 'unknown'), observed_at: time, provider_at: nullable(time),
  original_receipt: ArtifactRef,
}), value => {
  checkResourceUnit(value);
  if ((value.certainty === 'unknown') !== (value.amount === null)) invalid('Usage certainty and amount disagree.');
}, true);
const BudgetSummary = object({
  resource_scope_id: uuid, class: oneOf('normal', 'overhead'), settled: list(Amount), held: list(Amount),
  unresolved_attempt_ids: ids, limit: nullable(list(Limit)),
});
const ArtifactUpload = object({ expected: ArtifactRef, purpose: text, attempt_id: maybeUuid });
const MaintenanceInboxEntry = selfHashed(object({
  inbox_id: uuid, format_version: oneOf('1.0'), project_id: uuid, attempt_id: uuid, source_namespace: text,
  native_receipt_id: text, kind: text, received_at: time, original: ArtifactRef, entry_digest: digest,
}), 'entry_digest');
const LocalCodeBasis = object({
  basis_id: uuid, project_id: uuid, environment_id: uuid,
  head: object({
    kind: oneOf('branch', 'detached', 'unborn', 'not_git'), ref_name: maybeText,
    object_format: nullable(oneOf('sha1', 'sha256')), commit_oid: maybeText,
  }),
  scope_manifest: ArtifactRef, index_manifest: ArtifactRef, worktree_manifest: ArtifactRef,
  untracked_manifest: ArtifactRef, exclusions: ArtifactRef, observed_at: time, predecessor_basis_id: maybeUuid,
  fingerprint: digest,
});
const LocalFileObservation = object({
  path: relPath, kind: oneOf('file', 'symlink', 'absent'), digest: nullable(digest), mode: maybeText,
  index_stage: nullable(refine(nonnegative, stage => { if (stage > 3) invalid('Invalid index stage.'); })),
});
const BaselineInventoryEntry = object({
  path: relPath, kind: oneOf('source', 'config', 'generated', 'dependency', 'other'), digest: nullable(digest),
  disposition: oneOf('mapped', 'excluded', 'unreadable', 'unresolved'), card_ids: ids, reason: maybeText,
});

// Frozen policy artifacts are shared wire records as well, independently of the services that apply them.
const ReviewPolicy = object({
  version: text, independent_review: object({
    mode: reviewMode, node_roles: refine(list(object({ node_id: uuid, purpose: text, role_ref: maybeArtifact })),
      roles => unique(roles.map(role => role.node_id), 'review node')),
  }),
  estimate_comparison: object({
    mode: oneOf('disabled', 'blind_10_20'), primary_role_ref: maybeArtifact,
    conditional_role_ref: maybeArtifact, applicability_ref: maybeArtifact,
  }),
});
const EvaluationPolicy = object({
  version: text, scale: constant(100), design_weights: constant([25, 25, 20, 20, 10]),
  implementation_weights: constant([40, 25, 15, 10, 10]), factor_basis_points: constant([0, 5000, 7500, 10000]),
  fail_below: constant(60), pass_at_least: constant(80), summary_basis_points: constant([4000, 6000]),
  current_musts_ref: ArtifactRef, responsibility_rules_ref: ArtifactRef,
});
const WorkloadEstimate = object({
  estimate_id: uuid, source_kind: oneOf('host_planning', 'independent_whole_review'),
  actor_ref: ArtifactRef, scope_ref: ArtifactRef, revision: version, assumptions_ref: ArtifactRef,
  disjoint_units_ref: ArtifactRef, shared_overhead_ref: ArtifactRef, total: nullable(Amount),
  confidence: oneOf('supported', 'provisional', 'unknown'), evidence_ref: ArtifactRef,
});
const EstimateComparison = object({
  status: oneOf('not_applicable', 'pending', 'blocked', 'primary_agreement', 'conditional_required',
    'conditional_agreement', 'human_replan'),
  reason: text, commitment_ref: maybeArtifact, primary_estimate_id: maybeUuid,
  conditional_estimate_id: maybeUuid, comparison_ref: maybeArtifact,
});
const ResourceAdmissionPolicy = object({
  version: text, authority_mode: oneOf('strict-metered', 'mixed-bounded'),
  partitions: list(object({
    partition_id: uuid, route_refs: artifacts, metering_state: oneOf('metered', 'declared-unmetered'),
    enforcement_semantics: oneOf('admission-reservation-reconcile', 'enforced-upper-bound'),
    limit_refs: artifacts, reservation_basis_ref: ArtifactRef,
  })),
  unknown_usage_rule: oneOf('hold_affected', 'approved_mixed_partition'), approval_binding_ref: ArtifactRef,
});

const runResultFields = {run_id: uuid, intent: text, lifecycle: text, wait_reason: maybeText};
const projectSettingsResult = object({effective: nullable(ProjectSettingsRevision), draft: nullable(ProjectSettingsDraft),
  resolved: nullable(ResolvedConfiguration), issues});
// Copy/import and recovery result manifests are defined by their producing cards.
const results = {
  'design.export': object({format: oneOf('portable-design/1'), project: uuid, manifest: ArtifactRef,
    entries: list(object({kind: text, artifact: ArtifactRef})), objects: list(object({digest, artifact: ArtifactRef}))}),
  'design.import': object({project_id: uuid, source_to_target: list(object({source: IdRef, target: IdRef}))}),
  'plan.read': object({definition: Definition, head: DefinitionHead, state_version: version}),
  'plan.propose': object({revision: IdRef, bundle_draft_id: uuid, issues}),
  'design.bundle.publish': object({bundle_id: uuid, digest}),
  'plan.validate': object({valid: bool, issues}), 'plan.snapshot': object({snapshot_id: uuid, digest}),
  'approval.present': object({challenge: DecisionChallenge}),
  'run.start': object(runResultFields), 'run.resume': object(runResultFields),
  'run.pause': object({...runResultFields, in_flight_attempt_ids: ids}),
  'run.terminate': object({run_id: uuid, obligation_ids: ids}),
  'binding.release': object({generation: version, status: oneOf('released')}),
  'binding.acquire': object({generation: version, status: oneOf('bound')}),
  'work.next': object({assignment: nullable(WorkAssignment), wait_reason: maybeText}),
  'attempt.acknowledge': object({recorded: bool}),
  'attempt.report': object({receipt_id: uuid, disposition: oneOf('candidate','evidence_only','rejected')}),
  'artifact.register': object({artifact: ArtifactRef}),
  'acceptance.evaluate': object({eligible: bool, issues, evidence_digest: digest}),
  'settings.read': SettingsResult, 'settings.update': SettingsResult,
  'project.settings.read': projectSettingsResult, 'project.settings.update': projectSettingsResult,
  'project.basis.observe': object({basis_id: uuid, manifest: ArtifactRef, changed_paths: ArtifactRef, issues}),
  'upgrade.preflight': object({eligible: bool, blocking_runs: ids, unavailable_projects: ids, issues, maintenance_epoch: version}),
  'project.register': object({project_id: uuid, availability: oneOf('available','unavailable')}),
  'project.import': object({milestone_id: uuid, import_id: uuid, issues}),
  'recovery.export': object({backup_id: uuid, project_id: uuid, scope: oneOf('project','installation'), backup_dir: text, manifest_digest: digest, files_exported: integer}),
  'recovery.restore': object({restored_project_id: uuid, scope: oneOf('project','installation'), new_epoch: uuid, files_restored: integer, replayed_spool_ids: ids}),
};
function successEnvelope<T>(result: Schema<T>) {
  return object({protocol_version: oneOf('1.0'), command_id: uuid, state_version: version, event_cursor: Cursor, result});
}
const success = successEnvelope(anyOf(results));
export type Success = WireType<typeof success>;

// The producer supplies its exact versioned payload schema. An unknown event never
// acquires a generic payload schema simply because its envelope is well-formed.
export function eventSchema<K extends string, T extends Record<string, unknown>>(eventType: K, payload: Schema<T>) {
  return object({sequence: count, event_id: uuid, command_id: uuid, aggregate_id: uuid, state_version: version,
    actor_ref: uuid, control_session_ref: maybeUuid, execution_session_ref: maybeUuid, type: oneOf(eventType),
    occurred_at: time, reason_code: maybeText, evidence: artifacts, payload});
}
export type WorkflowEvent<K extends string, T extends Record<string, unknown>> = WireType<ReturnType<typeof eventSchema<K,T>>>;

/** Validate a response for the specific originating request before recording it. */
export function validateSuccess(command: {operation: string; command_id: string}, input: unknown): Success | Failure {
  try {
    if (!Object.hasOwn(results, command.operation)) invalid('This operation has no published result schema.');
    const value: unknown = JSON.parse(canonicalStringify(input));
    successEnvelope(results[command.operation as keyof typeof results] as Schema<Success['result']>).check(value);
    const response = value as Success;
    if (response.command_id !== command.command_id) invalid('Response belongs to another command.');
    return response;
  } catch (error) {
    if (error instanceof ProtocolError) return protocolFailure(error);
    throw error;
  }
}

export const schemas = {
  ArtifactRef, TextRef, IdRef, DefinitionTarget, Cursor, ValidationIssue, Provenance, MaterialRef,
  OutputSpec, AcceptanceCriterion, Definition, DefinitionHead, CheckDefinition, DesignTranslation,
  DesignBundleDraft, DesignBundleManifest, ReviewerProfile, ReviewTag, ImplementationSelection,
  ImplementationRoles, TagAssignment, AccountGroup, SettingsValues, SettingsDraft, SettingsRevision,
  ProjectReviewerChoice, ProjectExecutionOverrides, ProjectSettingsDraft, ProjectSettingsRevision,
  ResolvedConfiguration, SettingsUpdate, ProjectSettingsUpdate, SettingsResult, AvailabilityObservation, Limit, Amount,
  ResourcePolicy, PlanSnapshot, DecisionChallenge, DecisionReceipt, Approval, ApprovalInheritance,
  EffectTarget, AttemptWriteScope, Failure: FailureRecord, Success: success, ProjectSummary, WorkAssignment,
  ExecutionSession, WorkerContinuation, WorkerDispatchReceipt, UsageObservation, BudgetSummary,
  ArtifactUpload, MaintenanceInboxEntry, LocalCodeBasis, LocalFileObservation, BaselineInventoryEntry,
  ReviewPolicy, EvaluationPolicy, WorkloadEstimate,
  EstimateComparison, ResourceAdmissionPolicy,
};
export type RecordKind = keyof typeof schemas;
export type RecordOf<K extends RecordKind> = WireType<(typeof schemas)[K]>;
export type ContractRecord = RecordOf<RecordKind>;
export type ArtifactRef = RecordOf<'ArtifactRef'>;
export type WorkAssignment = RecordOf<'WorkAssignment'>;
export type WorkerContinuation = RecordOf<'WorkerContinuation'>;
export type WorkerDispatchReceipt = RecordOf<'WorkerDispatchReceipt'>;

function checkedRecord(kind: string, input: unknown): ContractRecord {
  if (typeof kind !== 'string' || !Object.hasOwn(schemas, kind)) invalid('Unknown record kind.');
  // Validate descriptors and Unicode first, then deliver the exact JSON snapshot we checked.
  const record: unknown = JSON.parse(canonicalStringify(input));
  schemas[kind as RecordKind].check(record);
  return record as ContractRecord;
}

export function assertRecord(kind: string, input: unknown): void {
  checkedRecord(kind, input);
}

export function validateRecord<K extends RecordKind>(kind: K, value: unknown): RecordOf<K> | Failure {
  try {
    return checkedRecord(kind, value) as RecordOf<K>;
  } catch (error) {
    if (error instanceof ProtocolError) return protocolFailure(error);
    throw error;
  }
}
