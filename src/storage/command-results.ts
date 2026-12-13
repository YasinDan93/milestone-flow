import type Database from 'better-sqlite3';
import { canonicalDigest, canonicalStringify } from '../protocol/canonical-json.ts';
import { validateCommand } from '../protocol/commands.ts';
import type { Command } from '../protocol/commands.ts';
import { ProtocolError, protocolFailure } from '../protocol/errors.ts';
import type { Failure } from '../protocol/errors.ts';
import { validateSuccess } from '../protocol/records.ts';
import type { Success } from '../protocol/records.ts';
import { assertUuid } from '../protocol/scalars.ts';
import type { Schema } from '../protocol/schemas.ts';
import type { ArtifactStore } from './artifacts.ts';
import { appendEvent, appendRegistrationEvent } from './events.ts';
import type { Cursor, EventMetadata } from './events.ts';
import { atomic, nextVersion, projectMeta } from './project-store.ts';

export interface ActorContext {
  actor_ref: string; installation_ref: string;
  control_session_ref: string | null; execution_session_ref: string | null;
  permissions: readonly string[];
}
export type RegisterArguments = Command<'artifact.register'>['arguments'];
export type SqlValue = string | number | bigint | Uint8Array | null;
/** Trusted handler SQL only; no raw connection, retained statements or transaction controls. */
export interface ProjectSql {
  run(sql: string, ...parameters: SqlValue[]): Database.RunResult;
  get(sql: string, ...parameters: SqlValue[]): Record<string, unknown> | undefined;
  all(sql: string, ...parameters: SqlValue[]): Record<string, unknown>[];
}
export interface ProjectEvents {
  append<K extends string, T extends Record<string, unknown>>(
    type: K, payloadSchema: Schema<T>, payload: T, metadata?: EventMetadata,
  ): Cursor;
}
export interface ProjectTransaction {
  readonly state_version: number;
  readonly sql: ProjectSql;
  readonly events: ProjectEvents;
  readonly artifact: { register(arguments_: RegisterArguments): { artifact: RegisterArguments['artifact'] } };
}
/**
 * Synchronous trusted composition, never a wire/client callback. Non-artifact
 * handlers write their own projections and append one schema-checked event.
 * Storage validates the returned result against the originating C01 operation.
 */
export type ProjectTransition = (tx: ProjectTransaction) => Success['result'];

function scopedSql(db: Database.Database, assertActive: () => void): ProjectSql {
  const statement = (sql: string, write: boolean): Database.Statement => {
    assertActive();
    // Feature DDL belongs to the migration runner. Do not expose COMMIT, PRAGMA,
    // ATTACH or transaction handles through the command's bounded capability.
    if (typeof sql !== 'string' || !(write ? /^\s*(?:INSERT|UPDATE|DELETE)\b/i : /^\s*(?:SELECT|WITH)\b/i).test(sql)) {
      throw new ProtocolError('INVALID_ARGUMENT', 'Expected a single project data statement.');
    }
    const query = db.prepare(sql);
    if (!write && !query.readonly) throw new ProtocolError('INVALID_ARGUMENT', 'Expected a read-only query.');
    return query;
  };
  return Object.freeze({
    run: (sql: string, ...parameters: SqlValue[]) => statement(sql, true).run(...parameters),
    get: (sql: string, ...parameters: SqlValue[]) =>
      statement(sql, false).get(...parameters) as Record<string, unknown> | undefined,
    all: (sql: string, ...parameters: SqlValue[]) =>
      statement(sql, false).all(...parameters) as Record<string, unknown>[],
  });
}

function authorize(actor: ActorContext, operation: string): ActorContext {
  assertUuid(actor.actor_ref);
  assertUuid(actor.installation_ref);
  if (actor.control_session_ref !== null) assertUuid(actor.control_session_ref);
  if (actor.execution_session_ref !== null) assertUuid(actor.execution_session_ref);
  if (!Array.isArray(actor.permissions) || !actor.permissions.includes(operation)) {
    throw new ProtocolError('FORBIDDEN', 'Operation is not permitted by this connection.');
  }
  return { ...actor, permissions: [...actor.permissions] };
}

function lookup(db: Database.Database, commandId: string, digest: string): Success | Failure | undefined {
  const row = db.prepare('SELECT request_digest,result FROM command_results WHERE command_id=?')
    .get(commandId) as { request_digest: string; result: string } | undefined;
  if (!row) return undefined;
  if (row.request_digest !== digest) {
    return protocolFailure(new ProtocolError('IDEMPOTENCY_CONFLICT', 'Command identity has another body.'), commandId);
  }
  return JSON.parse(row.result) as Success | Failure;
}

function rejected(error: unknown, commandId: string | null): Failure {
  if (error instanceof ProtocolError) return protocolFailure(error, commandId);
  const sqliteCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const code = sqliteCode.startsWith('SQLITE_CONSTRAINT') ? 'EVIDENCE_INVALID' : 'PROJECT_UNAVAILABLE';
  const result = protocolFailure(new ProtocolError(code, 'Project transaction failed.'), commandId);
  result.reason_code = sqliteCode.startsWith('SQLITE_CONSTRAINT') ? 'storage_constraint' : 'storage_operation_failed';
  result.retryable = code === 'PROJECT_UNAVAILABLE';
  return result;
}

export async function executeOnce(
  db: Database.Database, artifacts: ArtifactStore, projectId: string,
  input: Command, context: ActorContext, transition: ProjectTransition, checkOpen: () => void,
): Promise<Success | Failure> {
  let commandId: string | null = null;
  try {
    const command = validateCommand(input);
    if ('code' in command) return command;
    commandId = command.command_id;
    const actor = authorize(context, command.operation);
    if (command.project_id !== projectId) throw new ProtocolError('FORBIDDEN', 'Command belongs to another project.');
    const canonical = canonicalStringify(command);
    if (Buffer.byteLength(canonical) > 256 * 1024) throw new ProtocolError('INVALID_ARGUMENT', 'Command exceeds bound.');
    const digest = canonicalDigest(command);
    checkOpen();
    // Access was revalidated above; replay precedes version and artifact checks.
    const prior = lookup(db, commandId, digest);
    if (prior) return prior;
    const args = command.operation === 'artifact.register' ? command.arguments : undefined;
    if (args) try {
      // Streaming verification is outside the write transaction. Completed uploads
      // and their published objects are immutable under the storage custodian.
      await artifacts.verifyUpload(args.upload_id, args.artifact);
    } catch (error) {
      checkOpen();
      const replay = lookup(db, commandId, digest);
      if (replay) return replay;
      throw error instanceof ProtocolError ? error
        : new ProtocolError('EVIDENCE_INVALID', 'Completed artifact is unavailable.');
    }
    checkOpen();
    return atomic(db, () => {
      // BEGIN IMMEDIATE serializes independently opened processes, not just promises.
      const replay = lookup(db, command.command_id, digest);
      if (replay) return replay;
      const meta = projectMeta(db);
      if (meta.state_version !== command.expected_version) {
        const failure = protocolFailure(new ProtocolError('VERSION_CONFLICT', 'Project version changed.'), command.command_id);
        failure.current_version = meta.state_version || null;
        return failure;
      }
      const version = nextVersion(db);
      let active = true;
      let registered = false;
      let eventCursor: Cursor | undefined;
      const assertActive = (): void => {
        if (!active || !db.inTransaction) {
          throw new ProtocolError('INVALID_ARGUMENT', 'Project capability has left its transaction.');
        }
      };
      const capability: ProjectTransaction = Object.freeze({
        state_version: version,
        sql: scopedSql(db, assertActive),
        events: Object.freeze({
          append<K extends string, T extends Record<string, unknown>>(
            type: K, payloadSchema: Schema<T>, payload: T, metadata?: EventMetadata,
          ): Cursor {
            assertActive();
            if (args || eventCursor) {
              throw new ProtocolError('INVALID_ARGUMENT', 'Exactly one event belongs to this command.');
            }
            eventCursor = appendEvent(db, command.command_id, actor, version, type, payloadSchema, payload, metadata);
            return { ...eventCursor };
          },
        }),
        artifact: Object.freeze({
          register(value: RegisterArguments) {
            assertActive();
            if (!args || registered || canonicalStringify(value) !== canonicalStringify(args)) {
              throw new ProtocolError('INVALID_ARGUMENT', 'Artifact capability is scoped to this command and transaction.');
            }
            const result = artifacts.register(value.upload_id, value.artifact, version);
            registered = true;
            return result;
          },
        }),
      });
      let result: Success['result'];
      try { result = transition(capability); } finally { active = false; }
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new ProtocolError('INVALID_ARGUMENT', 'Transition must complete synchronously.');
      }
      if (args) {
        if (!registered || canonicalStringify(result) !== canonicalStringify({ artifact: args.artifact })) {
          throw new ProtocolError('INVALID_ARGUMENT', 'Transition must register and return its exact artifact.');
        }
        eventCursor = appendRegistrationEvent(db, command.command_id, actor, version, args);
      }
      if (!eventCursor) throw new ProtocolError('INVALID_ARGUMENT', 'Transition must append its typed event.');
      const candidate: Success = {
        protocol_version: '1.0', command_id: command.command_id,
        state_version: version, event_cursor: eventCursor, result,
      };
      const response = validateSuccess(command, candidate);
      if ('code' in response) {
        throw new ProtocolError('INVALID_ARGUMENT', 'Transition returned an invalid result.');
      }
      // This last write deliberately shares the same transaction as every effect.
      db.prepare('INSERT INTO command_results(command_id,request_digest,result) VALUES(?,?,?)')
        .run(command.command_id, digest, canonicalStringify(response));
      return response;
    });
  } catch (error) { return rejected(error, commandId); }
}
