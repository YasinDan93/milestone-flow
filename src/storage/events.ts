import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { canonicalStringify } from '../protocol/canonical-json.ts';
import { ProtocolError, protocolFailure } from '../protocol/errors.ts';
import type { Failure } from '../protocol/errors.ts';
import { assertRecord, eventSchema, schemas } from '../protocol/records.ts';
import type { ArtifactRef, RecordOf, WorkflowEvent } from '../protocol/records.ts';
import { object, uuid } from '../protocol/schemas.ts';
import type { Schema } from '../protocol/schemas.ts';
import type { ActorContext } from './command-results.ts';
import { projectMeta } from './project-store.ts';

export type Cursor = RecordOf<'Cursor'>;
const registrationPayload = object({ upload_id: uuid, artifact: schemas.ArtifactRef });
/** Each producer supplies its versioned payload schema at the trusted append port. */
export type StoredEvent = WorkflowEvent<string, Record<string, unknown>>;
export interface EventMetadata {
  reason_code?: string | null;
  evidence?: readonly ArtifactRef[];
}

export function currentCursor(db: Database.Database): Cursor {
  const meta = projectMeta(db);
  return { store_id: meta.store_id, epoch: meta.epoch, sequence: meta.event_sequence };
}

export function appendRegistrationEvent(
  db: Database.Database, commandId: string, actor: ActorContext, stateVersion: number,
  payload: { upload_id: string; artifact: ArtifactRef },
): Cursor {
  return appendEvent(db, commandId, actor, stateVersion, 'artifact.registered',
    registrationPayload, payload, { evidence: [payload.artifact] });
}

/** Only the command transaction appends; envelope identities never come from payloads. */
export function appendEvent<K extends string, T extends Record<string, unknown>>(
  db: Database.Database, commandId: string, actor: ActorContext, stateVersion: number,
  type: K, payloadSchema: Schema<T>, payload: T, metadata: EventMetadata = {},
): Cursor {
  if (!db.inTransaction) throw new ProtocolError('INVALID_ARGUMENT', 'Event requires an active transaction.');
  if (typeof type !== 'string' || !type.trim() || !payloadSchema || typeof payloadSchema.check !== 'function') {
    throw new ProtocolError('INVALID_ARGUMENT', 'A named event and its payload schema are required.');
  }
  const meta = projectMeta(db);
  const sequence = BigInt(meta.event_sequence) + 1n;
  if (sequence > 9223372036854775807n) throw new ProtocolError('PROJECT_UNAVAILABLE', 'Event sequence exhausted.');
  const event: StoredEvent = {
    sequence: String(sequence), event_id: randomUUID(), command_id: commandId,
    aggregate_id: meta.project_id, state_version: stateVersion,
    actor_ref: actor.actor_ref, control_session_ref: actor.control_session_ref,
    execution_session_ref: actor.execution_session_ref, type,
    occurred_at: new Date().toISOString(), reason_code: metadata.reason_code ?? null,
    evidence: [...(metadata.evidence ?? [])], payload,
  };
  const body = canonicalStringify(event);
  // Check the exact JSON bytes that will be retained, detached from handler objects.
  eventSchema(type, payloadSchema).check(JSON.parse(body));
  if (Buffer.byteLength(body) > 32 * 1024) throw new ProtocolError('INVALID_ARGUMENT', 'Event metadata exceeds bound.');
  db.prepare('INSERT INTO events(sequence,event_id,command_id,aggregate_id,state_version,body) VALUES(?,?,?,?,?,?)')
    .run(sequence, event.event_id, commandId, meta.project_id, stateVersion, body);
  db.prepare('UPDATE project_meta SET event_sequence=? WHERE singleton=1').run(String(sequence));
  return { store_id: meta.store_id, epoch: meta.epoch, sequence: String(sequence) };
}

export function eventsAfter(db: Database.Database, input: Cursor): StoredEvent[] | Failure {
  try {
    assertRecord('Cursor', input);
    // A read transaction ties identity, epoch, retention and rows together.
    return db.transaction(() => {
      const current = currentCursor(db);
      if (input.store_id !== current.store_id || input.epoch !== current.epoch
        || BigInt(input.sequence) > BigInt(current.sequence)) {
        throw new ProtocolError('CURSOR_EXPIRED', 'Cursor no longer belongs to this authority.');
      }
      const rows = db.prepare('SELECT body FROM events WHERE sequence>? ORDER BY sequence')
        .all(BigInt(input.sequence)) as { body: string }[];
      return rows.map(row => JSON.parse(row.body) as StoredEvent);
    })();
  } catch (error) {
    if (error instanceof ProtocolError) return protocolFailure(error);
    return protocolFailure(new ProtocolError('PROJECT_UNAVAILABLE', 'Cannot read event authority.'));
  }
}
