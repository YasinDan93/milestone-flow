import { canonicalStringify, isPlainRecord } from '../../protocol/canonical-json.ts';
import { invalid, ProtocolError } from '../../protocol/errors.ts';

export type CapabilityStatus = 'supported' | 'unsupported' | 'unverified';

export const STANDARD_CAPABILITIES = [
  'control_plane.http',
  'control_plane.mcp',
  'control_plane.sse',
  'execution.isolated_workspace_write',
  'execution.readonly_review',
  'execution.process_tree_cancel',
  'execution.structured_output',
  'execution.native_usage_meter',
  'execution.session_resume',
  'execution.reasoning_effort',
] as const;

export type StandardCapability = (typeof STANDARD_CAPABILITIES)[number];

export interface ControlPlaneDeclaration {
  discovery: 'discovery.json';
  transports: ('http' | 'mcp' | 'sse')[];
  direct_sqlite_write: false;
  approval_authority: 'service_verified_only';
}

export interface SafetyBoundaryDeclaration {
  workspace_isolation: 'strict_sandbox' | 'copy_only';
  network_default: 'denied';
  unauthorized_mcp_disabled: boolean;
  raw_config_secret_redacted: boolean;
  process_tree_owned: boolean;
}

export interface ReviewEvidenceDeclaration {
  provides_native_session: boolean;
  isolation_evidence_kind: 'isolated_process' | 'isolated_context' | 'none';
}

export interface AdapterManifest {
  manifest_version: 1;
  adapter_id: string;
  kind: 'host' | 'worker' | 'reviewer';
  display_name: string;
  protocol_major: 1;
  adapter_version: string;
  control_plane: ControlPlaneDeclaration;
  capabilities: Record<string, CapabilityStatus>;
  safety_boundaries: SafetyBoundaryDeclaration;
  /** Explicit declaration by reviewer adapters of what independence/isolation evidence they provide (D13). */
  review_evidence?: ReviewEvidenceDeclaration;
}

export interface ObservedUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  total_tokens: number | null;
  meter_source: 'native' | 'unknown';
}

export interface AdapterEnvironmentProbe {
  adapter_id: string;
  available: boolean;
  executable_path: string | null;
  observed_version: string | null;
  capabilities: Record<string, CapabilityStatus>;
  notes: string[];
}

export type ReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra'
  | 'persistent';

export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);

export function isValidReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (VALID_REASONING_EFFORTS as readonly string[]).includes(value);
}

export interface WorkerLaunchRequest {
  attempt_id: string;
  run_id: string;
  project_id: string;
  workspace_dir: string;
  mode: 'readOnly' | 'workspaceWrite';
  model: string;
  reasoning_effort?: ReasoningEffort | null;
  prompt: string;
  timeout_seconds: number;
  max_output_bytes?: number;
}

export interface WorkerCancelResult {
  acknowledged: boolean;
  process_tree_terminated: boolean;
  reason: string;
}

export interface WorkerResult {
  attempt_id: string;
  adapter_id: string;
  status: 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'unknown';
  exit_code: number | null;
  signal: string | null;
  output_text: string;
  structured_output: Record<string, unknown> | null;
  usage: ObservedUsage | null;
  duration_ms: number;
  native_session_id: string | null;
  native_turn_id: string | null;
  observed_cli_version: string | null;
  safety_violations: string[];
  diagnostics: Record<string, unknown>;
}

export interface WorkerHandle {
  readonly attempt_id: string;
  readonly adapter_id: string;
  readonly pid: number | null;
  wait(): Promise<WorkerResult>;
  cancel(reason: string): Promise<WorkerCancelResult>;
}

export interface WorkerAdapter {
  readonly manifest: AdapterManifest;
  inspectEnvironment(preferredExecutable?: string): Promise<AdapterEnvironmentProbe>;
  launch(request: WorkerLaunchRequest): Promise<WorkerHandle>;
}

export interface ReviewFinding {
  severity: 'critical' | 'important' | 'minor';
  title: string;
  detail: string;
  file?: string | null;
  line?: number | null;
  category?: 'execution' | 'design' | 'security' | 'test';
}

export interface ReviewPacket {
  review_id: string;
  project_id: string;
  run_id: string;
  scope_kind: 'design' | 'card' | 'package' | 'milestone' | 'fault_adjudication';
  workspace_dir: string;
  prompt: string;
  changed_files: string[];
  /** Optional relative paths explicitly deleted by this candidate (verified absent in workspace_dir). */
  deleted_files?: string[];
  /** Optional host-computed unified diffs keyed by relative path (used for deleted files and large >48 KiB modified files). */
  file_diffs?: Readonly<Record<string, string>>;
  model?: string | null;
  reasoning_effort?: ReasoningEffort | null;
  timeout_seconds: number;
  /** Optional absolute paths that the reviewer MUST NOT read directly (e.g., mutable formal workspace root). */
  denied_read_paths?: readonly string[];
}

export interface ReviewIsolationEvidence {
  mode: string;
  ephemeral: boolean;
  readonly_sandbox: boolean;
  process_pid?: number | null;
  executable?: string | null;
  context_id?: string | null;
  read_deny_sandbox_applied?: boolean;
  read_deny_mechanism?: string;
  process_tree_terminated?: boolean;
}

export interface ReviewFindingLocalization {
  title: string;
  detail: string;
}

export interface ReviewVerdictLocaleEntry {
  summary: string;
  findings: ReviewFindingLocalization[];
}

export type ReviewVerdictLocalizedMap = Partial<Record<'zh-CN', ReviewVerdictLocaleEntry>>;

export interface ReviewVerdict {
  review_id: string;
  adapter_id: string;
  outcome: 'pass' | 'changes_required' | 'insufficient_evidence' | 'unavailable' | 'timed_out' | 'invalid_output';
  fault_classification: 'none' | 'execution_fault' | 'design_fault' | 'environment_fault';
  summary: string;
  findings: ReviewFinding[];
  localized?: ReviewVerdictLocalizedMap | null;
  raw_output_excerpt: string;
  usage: ObservedUsage | null;
  duration_ms: number;
  observed_cli_version: string | null;
  native_session_id?: string | null;
  native_turn_id?: string | null;
  isolation_evidence?: ReviewIsolationEvidence | null;
}

export interface AdapterEnvironmentProbeOptions {
  readonly denied_read_paths?: readonly string[];
  readonly workspace_dir?: string;
}

export interface ReviewerAdapter {
  readonly manifest: AdapterManifest;
  inspectEnvironment(
    preferredExecutable?: string,
    probeOptions?: AdapterEnvironmentProbeOptions,
  ): Promise<AdapterEnvironmentProbe>;
  review(packet: ReviewPacket): Promise<ReviewVerdict>;
}

const VALID_CAPABILITY_STATUSES = new Set<CapabilityStatus>(['supported', 'unsupported', 'unverified']);
const VALID_TRANSPORTS = new Set(['http', 'mcp', 'sse']);
const ADAPTER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function validateAdapterManifest(input: unknown): AdapterManifest {
  if (!isPlainRecord(input)) invalid('Adapter manifest must be a plain object.');
  canonicalStringify(input);

  const requiredKeys = [
    'manifest_version',
    'adapter_id',
    'kind',
    'display_name',
    'protocol_major',
    'adapter_version',
    'control_plane',
    'capabilities',
    'safety_boundaries',
  ];
  const allowedOptionalKeys = new Set(['review_evidence']);
  const keys = Object.keys(input);
  if (
    !requiredKeys.every((k) => keys.includes(k)) ||
    keys.some((k) => !requiredKeys.includes(k) && !allowedOptionalKeys.has(k))
  ) {
    invalid('Adapter manifest has missing or unexpected fields.');
  }
  if (input.manifest_version !== 1) {
    throw new ProtocolError('INCOMPATIBLE_VERSION', 'Unsupported adapter manifest version.');
  }
  if (input.protocol_major !== 1) {
    throw new ProtocolError('INCOMPATIBLE_VERSION', 'Unsupported adapter protocol major version.');
  }
  if (typeof input.adapter_id !== 'string' || !ADAPTER_ID_PATTERN.test(input.adapter_id)) {
    invalid('Adapter identifier must be lowercase alphanumeric with optional ._- separators.');
  }
  if (input.kind !== 'host' && input.kind !== 'worker' && input.kind !== 'reviewer') {
    invalid('Adapter kind must be host, worker, or reviewer.');
  }
  if (typeof input.display_name !== 'string' || input.display_name.trim() === '') {
    invalid('Adapter display_name is required.');
  }
  if (typeof input.adapter_version !== 'string' || input.adapter_version.trim() === '') {
    invalid('Adapter version is required.');
  }

  const cp = input.control_plane;
  if (!isPlainRecord(cp)) invalid('Adapter control_plane declaration is required.');
  if (cp.discovery !== 'discovery.json') invalid('Control plane discovery must be discovery.json.');
  if (cp.direct_sqlite_write !== false) {
    throw new ProtocolError('FORBIDDEN', 'Adapters must never write directly to Milestone Flow SQLite stores.');
  }
  if (cp.approval_authority !== 'service_verified_only') {
    throw new ProtocolError('FORBIDDEN', 'Approval authority must remain service_verified_only.');
  }
  if (!Array.isArray(cp.transports) || cp.transports.length === 0
    || cp.transports.some((t) => typeof t !== 'string' || !VALID_TRANSPORTS.has(t))
    || new Set(cp.transports).size !== cp.transports.length) {
    invalid('Control plane transports must be unique non-empty values from http, mcp, sse.');
  }

  const caps = input.capabilities;
  if (!isPlainRecord(caps) || Object.keys(caps).length === 0) {
    invalid('Adapter capabilities map must be non-empty.');
  }
  for (const [name, status] of Object.entries(caps)) {
    if (name.trim() === '' || typeof status !== 'string' || !VALID_CAPABILITY_STATUSES.has(status as CapabilityStatus)) {
      invalid(`Capability ${name} must have status supported, unsupported, or unverified.`);
    }
  }

  const sb = input.safety_boundaries;
  if (!isPlainRecord(sb)) invalid('Adapter safety_boundaries declaration is required.');
  if (sb.workspace_isolation !== 'strict_sandbox' && sb.workspace_isolation !== 'copy_only') {
    invalid('Safety workspace_isolation must be strict_sandbox or copy_only.');
  }
  if (sb.network_default !== 'denied') {
    throw new ProtocolError('FORBIDDEN', 'Adapter network_default must be denied.');
  }
  for (const flag of ['unauthorized_mcp_disabled', 'raw_config_secret_redacted', 'process_tree_owned'] as const) {
    if (typeof sb[flag] !== 'boolean') {
      invalid(`Safety boundary ${flag} must be a boolean.`);
    }
  }

  if (input.review_evidence !== undefined) {
    const re = input.review_evidence;
    if (!isPlainRecord(re)) invalid('Adapter review_evidence declaration must be a plain object.');
    if (typeof re.provides_native_session !== 'boolean') {
      invalid('review_evidence.provides_native_session must be a boolean.');
    }
    if (
      re.isolation_evidence_kind !== 'isolated_process' &&
      re.isolation_evidence_kind !== 'isolated_context' &&
      re.isolation_evidence_kind !== 'none'
    ) {
      invalid('review_evidence.isolation_evidence_kind must be isolated_process, isolated_context, or none.');
    }
  }

  return structuredClone(input) as unknown as AdapterManifest;
}

export function requireSupportedCapability(manifest: AdapterManifest, capability: string): void {
  if (typeof capability !== 'string' || capability.trim() === '') {
    invalid('Capability name is required.');
  }
  const status = manifest.capabilities[capability];
  if (status !== 'supported') {
    throw new ProtocolError(
      'UNSUPPORTED_CAPABILITY',
      `Adapter "${manifest.adapter_id}" cannot perform "${capability}" (status: ${status ?? 'unverified'}).`,
    );
  }
}

const WINDOWS_UNC_ADAPTER_PATH_RE = /^\\\\[^\\/?.\s][^\\/\s]*\\[^\\/?.\s][^\\/\s]*(?:[\\/]|$)/;

function isAbsoluteAdapterPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || WINDOWS_UNC_ADAPTER_PATH_RE.test(value);
  }
  return value.startsWith('/');
}

export function validateWorkerLaunchRequest(request: WorkerLaunchRequest): WorkerLaunchRequest {
  if (!isPlainRecord(request)) invalid('Worker launch request must be a plain object.');
  if (typeof request.attempt_id !== 'string' || !request.attempt_id.trim()) invalid('attempt_id is required.');
  if (typeof request.run_id !== 'string' || !request.run_id.trim()) invalid('run_id is required.');
  if (typeof request.project_id !== 'string' || !request.project_id.trim()) invalid('project_id is required.');
  if (!isAbsoluteAdapterPath(request.workspace_dir)) {
    invalid('workspace_dir must be an absolute path.');
  }
  if (request.mode !== 'readOnly' && request.mode !== 'workspaceWrite') {
    invalid('Worker mode must be readOnly or workspaceWrite.');
  }
  if (typeof request.model !== 'string' || !request.model.trim()) invalid('model is required.');
  if (request.reasoning_effort !== undefined && request.reasoning_effort !== null
    && !isValidReasoningEffort(request.reasoning_effort)) {
    invalid(`reasoning_effort must be one of ${VALID_REASONING_EFFORTS.join(', ')}, or null.`);
  }
  if (typeof request.prompt !== 'string' || !request.prompt.trim()) invalid('prompt is required.');
  if (!Number.isSafeInteger(request.timeout_seconds) || request.timeout_seconds < 1 || request.timeout_seconds > 14400) {
    invalid('timeout_seconds must be an integer between 1 and 14400.');
  }
  if (request.max_output_bytes !== undefined
    && (!Number.isSafeInteger(request.max_output_bytes) || request.max_output_bytes < 1024 || request.max_output_bytes > 50 * 1024 * 1024)) {
    invalid('max_output_bytes must be between 1024 and 52428800.');
  }
  return structuredClone(request);
}

export function validateReviewPacket(packet: ReviewPacket): ReviewPacket {
  if (!isPlainRecord(packet)) invalid('Review packet must be a plain object.');
  if (typeof packet.review_id !== 'string' || !packet.review_id.trim()) invalid('review_id is required.');
  if (typeof packet.project_id !== 'string' || !packet.project_id.trim()) invalid('project_id is required.');
  if (typeof packet.run_id !== 'string' || !packet.run_id.trim()) invalid('run_id is required.');
  if (!['design', 'card', 'package', 'milestone', 'fault_adjudication'].includes(packet.scope_kind)) {
    invalid('Unsupported review scope_kind.');
  }
  if (!isAbsoluteAdapterPath(packet.workspace_dir)) {
    invalid('Review workspace_dir must be an absolute path.');
  }
  if (typeof packet.prompt !== 'string' || !packet.prompt.trim()) invalid('Review prompt is required.');
  if (!Array.isArray(packet.changed_files) || packet.changed_files.some((f) => typeof f !== 'string')) {
    invalid('changed_files must be an array of strings.');
  }
  if (!Number.isSafeInteger(packet.timeout_seconds) || packet.timeout_seconds < 1 || packet.timeout_seconds > 7200) {
    invalid('Review timeout_seconds must be an integer between 1 and 7200.');
  }
  if (packet.denied_read_paths !== undefined) {
    if (!Array.isArray(packet.denied_read_paths) || packet.denied_read_paths.some((p) => !isAbsoluteAdapterPath(p))) {
      invalid('Review denied_read_paths must be an array of absolute path strings.');
    }
  }
  return structuredClone(packet);
}

function ownDataProperty<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  for (let owner: object | null = obj; owner && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
    const desc = Object.getOwnPropertyDescriptor(owner, key);
    if (desc) {
      if (typeof desc.get === 'function') invalid(`Adapter member ${String(key)} must be a data property, not a getter.`);
      return desc.value as T[K];
    }
  }
  return undefined;
}

/** Pure in-memory directory for Execution Plane adapters. Registration validates manifests
 * and method shapes without invoking external processes or network I/O. */
export class AdapterDirectory {
  readonly #workers = new Map<string, { manifest: AdapterManifest; adapter: WorkerAdapter }>();
  readonly #reviewers = new Map<string, { manifest: AdapterManifest; adapter: ReviewerAdapter }>();

  registerWorker(adapter: WorkerAdapter): AdapterManifest {
    if (!adapter || typeof adapter !== 'object') invalid('A worker adapter instance is required.');
    const manifest = validateAdapterManifest(ownDataProperty(adapter, 'manifest'));
    if (manifest.kind !== 'worker' && manifest.kind !== 'host') {
      invalid('Worker adapter manifest kind must be worker or host.');
    }
    if (typeof ownDataProperty(adapter, 'inspectEnvironment') !== 'function'
      || typeof ownDataProperty(adapter, 'launch') !== 'function') {
      invalid('Worker adapter must expose inspectEnvironment and launch functions.');
    }
    if (this.#workers.has(manifest.adapter_id)) {
      throw new ProtocolError('CONFLICT', `Worker adapter "${manifest.adapter_id}" is already registered.`);
    }
    this.#workers.set(manifest.adapter_id, { manifest, adapter });
    return structuredClone(manifest);
  }

  registerReviewer(adapter: ReviewerAdapter): AdapterManifest {
    if (!adapter || typeof adapter !== 'object') invalid('A reviewer adapter instance is required.');
    const manifest = validateAdapterManifest(ownDataProperty(adapter, 'manifest'));
    if (manifest.kind !== 'reviewer' && manifest.kind !== 'host') {
      invalid('Reviewer adapter manifest kind must be reviewer or host.');
    }
    if (typeof ownDataProperty(adapter, 'inspectEnvironment') !== 'function'
      || typeof ownDataProperty(adapter, 'review') !== 'function') {
      invalid('Reviewer adapter must expose inspectEnvironment and review functions.');
    }
    if (this.#reviewers.has(manifest.adapter_id)) {
      throw new ProtocolError('CONFLICT', `Reviewer adapter "${manifest.adapter_id}" is already registered.`);
    }
    this.#reviewers.set(manifest.adapter_id, { manifest, adapter });
    return structuredClone(manifest);
  }

  getWorker(adapterId: string, requiredCapability?: string): WorkerAdapter {
    const entry = this.#workers.get(adapterId);
    if (!entry) throw new ProtocolError('UNSUPPORTED_CAPABILITY', `Worker adapter "${adapterId}" is not registered.`);
    if (requiredCapability) requireSupportedCapability(entry.manifest, requiredCapability);
    return entry.adapter;
  }

  getReviewer(adapterId: string, requiredCapability?: string): ReviewerAdapter {
    const entry = this.#reviewers.get(adapterId);
    if (!entry) throw new ProtocolError('UNSUPPORTED_CAPABILITY', `Reviewer adapter "${adapterId}" is not registered.`);
    if (requiredCapability) requireSupportedCapability(entry.manifest, requiredCapability);
    return entry.adapter;
  }

  listManifests(): AdapterManifest[] {
    const manifests: AdapterManifest[] = [];
    for (const entry of this.#workers.values()) manifests.push(structuredClone(entry.manifest));
    for (const entry of this.#reviewers.values()) manifests.push(structuredClone(entry.manifest));
    return manifests.sort((a, b) => a.adapter_id.localeCompare(b.adapter_id));
  }
}

export interface AdapterReadinessEvaluation {
  execution_ready: boolean;
  available: boolean;
  missing_capabilities: string[];
  reason: string | null;
}

/** Pure domain capability readiness evaluator: combines live `AdapterEnvironmentProbe` with required
 * capabilities so targets missing any required capability fail closed with explicit missing list and 0 dispatches! */
export function evaluateAdapterExecutionReadiness(
  probe: AdapterEnvironmentProbe,
  requiredCapabilities: readonly string[],
): AdapterReadinessEvaluation {
  const missing: string[] = [];
  for (const cap of requiredCapabilities) {
    if (probe.capabilities[cap] !== 'supported') {
      missing.push(cap);
    }
  }
  if (!probe.available) {
    return {
      execution_ready: false,
      available: false,
      missing_capabilities: missing,
      reason: `adapter_unavailable:${probe.adapter_id}${probe.notes.length > 0 ? ` (${probe.notes[0]})` : ''}`,
    };
  }
  if (missing.length > 0) {
    return {
      execution_ready: false,
      available: true,
      missing_capabilities: missing,
      reason: `missing_required_capabilities:${missing.join(',')}`,
    };
  }
  return {
    execution_ready: true,
    available: true,
    missing_capabilities: [],
    reason: null,
  };
}
