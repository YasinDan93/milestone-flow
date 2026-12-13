import type { ArtifactRef, WorkAssignment, WorkerContinuation, WorkerDispatchReceipt } from '../protocol/records.ts';
import type { AdapterDescriptor } from './adapter-registry.ts';

export interface WorkerTarget {
  execution_session_ref: string;
  attempt_id: string;
  native_session_id: string | null;
  native_turn_id: string | null;
  native_request_id: string | null;
}

export interface WorkerObservation {
  target: WorkerTarget;
  state: 'running' | 'completed' | 'cancelled' | 'failed' | 'unknown';
  receipts: ArtifactRef[];
}

export interface HostAdapter {
  readonly descriptor: AdapterDescriptor & {kind: 'host'};
  submit(assignment: WorkAssignment): Promise<WorkerDispatchReceipt>;
  query(target: WorkerTarget): Promise<WorkerObservation>;
  collect(target: WorkerTarget): Promise<WorkerObservation>;
  cancel(target: WorkerTarget): Promise<WorkerDispatchReceipt>;
  continueExecutionSession(executionSessionRef: string, completion: WorkerContinuation): Promise<WorkerDispatchReceipt>;
}
