import type { MessageKey, MessageParameters } from '../locales/messages.ts';
import type { ArtifactRef } from './records.ts';

export const errorCodes = [
  'INVALID_ARGUMENT', 'UNSUPPORTED_PROTOCOL', 'FORBIDDEN', 'APPROVAL_REQUIRED',
  'VERSION_CONFLICT', 'IDEMPOTENCY_CONFLICT', 'STALE_BINDING', 'STALE_ATTEMPT',
  'CAPACITY_BLOCKED', 'USAGE_UNRESOLVED', 'MAINTENANCE_ACTIVE', 'PROJECT_UNAVAILABLE',
  'EVIDENCE_INVALID', 'PATH_CONFLICT', 'EFFECT_UNRESOLVED', 'CURSOR_EXPIRED',
] as const;
export type ErrorCode = (typeof errorCodes)[number];
export type ProtocolErrorCode = ErrorCode
  | 'INCOMPATIBLE_VERSION'
  | 'UNSUPPORTED_CAPABILITY'
  | 'CONFLICT';

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  readonly reason_code: string | null;
  readonly parameters?: MessageParameters;

  constructor(
    code: ProtocolErrorCode,
    message: string,
    reason_code: string | null = null,
    parameters?: MessageParameters,
  ) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.reason_code = reason_code;
    if (parameters !== undefined) this.parameters = parameters;
  }
}

export function invalid(message: string): never {
  throw new ProtocolError('INVALID_ARGUMENT', message);
}

export interface Failure {
  protocol_version: '1.0';
  command_id: string | null;
  code: ErrorCode;
  reason_code: string | null;
  message_key: MessageKey;
  parameters: MessageParameters;
  retryable: boolean;
  current_version: number | null;
  evidence: ArtifactRef[];
}

// Converts validation errors before admission. There is no committed version or evidence.
export function protocolFailure(error: ProtocolError, commandId: string | null = null): Failure {
  let code: ErrorCode;
  switch (error.code) {
    case 'INCOMPATIBLE_VERSION': code = 'UNSUPPORTED_PROTOCOL'; break;
    case 'UNSUPPORTED_CAPABILITY':
    case 'CONFLICT': code = 'INVALID_ARGUMENT'; break;
    default: code = error.code;
  }
  return {
    protocol_version: '1.0', command_id: commandId, code,
    reason_code: error.reason_code ?? (code === error.code ? null : error.code),
    message_key: `error.${code.toLowerCase()}` as Failure['message_key'],
    parameters: error.parameters ? { ...error.parameters } : {}, retryable: false, current_version: null, evidence: [],
  };
}
