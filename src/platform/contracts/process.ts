/** Internal v1 inbox. Public v1 ArtifactRef uses a decimal string; this frozen
 * internal ownership reference deliberately uses a safe integer byte length. */
export interface SupervisorIdentityRef {
  digest: string;
  byte_length: number;
  media_type: string;
}
export interface SupervisorInboxFrameV1 {
  version: 1;
  launch_id: string;
  attempt_id: string;
  execution_session_ref: string;
  boot_id: string;
  supervisor_identity_ref: SupervisorIdentityRef;
  seq: number;
  stream: 'stdin' | 'stdout' | 'stderr' | 'supervisor';
  stream_offset: number;
  kind: 'bytes' | 'stream_eof' | 'process_exit';
  payload_sha256: string;
  payload_bytes: number;
}
export interface CommitV1 {
  version: 1; launch_id: string; seq: number; header_sha256: string; payload_sha256: string;
}
export interface NativeProcessIdentity {
  pid: number; ppid: number; pgid: number; boot_id: string; start_sec: string; start_usec: string;
}
export interface AttemptClockAndProcessScope {
  launch_id: string; attempt_id: string; execution_session_ref: string;
  boot_id: string; verify_boot_id: string;
  owner_instance_id?: string;
  cancel_at_ticks: string; cutoff_ticks: string;
  timebase: { numer: number; denom: number };
  private_launch_dir: string; control_root: string;
  worker: { executable: string; argv: string[]; cwd: string; cancel_signal: 'SIGTERM' | 'SIGINT'; environment?: Record<string,string> };
}
export interface SupervisorReceipt {
  launch_id: string;
  disposition: 'armed' | 'held';
  supervisor_pid?: number;
  supervisor_identity_ref?: SupervisorIdentityRef;
  reason?: string;
}
export interface PlatformProcess {
  armSupervisor(scope: AttemptClockAndProcessScope): Promise<SupervisorReceipt>;
}

/** Service-owned fixed batch. Absence means interactive: never close on a turn alone.
 * Declare before the first input; request IDs are typed native wire identities. */
export type NativeWireId = string | number;
export interface NativeBatchOperationV1 {
  kind: 'turn' | 'cancel';
  request_id: NativeWireId;
  read_request_id: NativeWireId;
  /** For the sole cancellation, the original turn/start request. */
  start_request_id?: NativeWireId;
}
export interface SupervisorBatchPlanV1 {
  version: 1;
  operations: NativeBatchOperationV1[];
}
export interface SupervisorInputSealV1 {
  version: 1;
  launch_id: string; attempt_id: string; execution_session_ref: string; boot_id: string;
  supervisor_identity_ref: SupervisorIdentityRef;
  batch_sha256: string;
  observation_sha256: string;
  final_commit_seq: number;
  final_commit_sha256: string;
  high_water_sequence: number;
  wire_bytes: number;
  wire_sha256: string;
}
export interface SupervisorInputClosureV1 {
  seal: SupervisorInputSealV1 | null;
  delivered: boolean;
  reason: string;
  delivered_bytes: number | null;
}
