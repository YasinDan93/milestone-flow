import { assertUnicodeScalarText, canonicalDigest, canonicalStringify, isPlainRecord } from './canonical-json.ts';
import { invalid, ProtocolError } from './errors.ts';
import { assertRelPath, assertUuid, assertVersion } from './scalars.ts';

/** Single source for the runtime wire check and its TypeScript representation. */
export interface Schema<T> {
  readonly wireType?: T;
  check(value: unknown, draft?: boolean): void;
}

export type WireType<S> = S extends Schema<infer T> ? T : never;
type Fields = Record<string, Schema<unknown>>;
type ObjectType<F extends Fields> = { [K in keyof F]: WireType<F[K]> };
type DeepDraft<T> = T extends (infer Item)[] ? DeepDraft<Item>[]
  : T extends object ? { [K in keyof T]?: DeepDraft<T[K]> } : T;

export function object<F extends Fields>(fields: F): Schema<ObjectType<F>> {
  return {
    check(value, draft) {
      if (!isPlainRecord(value)) invalid('Expected a JSON object.');
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(fields, key)) invalid('Unknown field: ' + key);
      }
      for (const [key, schema] of Object.entries(fields)) {
        if (Object.hasOwn(value, key)) schema.check(value[key], draft);
        else if (!draft) invalid('Missing field: ' + key);
      }
    },
  };
}

/** For patch records whose own fields are optional but supplied values are complete. */
export function optionalFields<F extends Fields>(fields: F): Schema<Partial<ObjectType<F>>> {
  return {
    check(value, draft) {
      if (!isPlainRecord(value)) invalid('Expected a JSON object.');
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(fields, key)) invalid('Unknown field: ' + key);
        fields[key]!.check(value[key], draft);
      }
    },
  };
}

export function draftOf<T>(schema: Schema<T>): Schema<DeepDraft<T>> {
  return { check(value) { schema.check(value, true); } };
}

export function list<T>(item: Schema<T>): Schema<T[]> {
  return {
    check(value, draft) {
      if (!Array.isArray(value)) invalid('Expected a JSON array.');
      for (const entry of value) item.check(entry, draft);
    },
  };
}

export function nullable<T>(schema: Schema<T>): Schema<T | null> {
  return { check(value, draft) { if (value !== null) schema.check(value, draft); } };
}

export function oneOf<const Choices extends readonly string[]>(...choices: Choices): Schema<Choices[number]> {
  return {
    check(value) {
      if (typeof value !== 'string' || !choices.includes(value)) invalid('Unknown protocol value.');
    },
  };
}

export function variants<F extends Fields>(key: string, choices: F): Schema<WireType<F[keyof F]>> {
  return {
    check(value, draft) {
      if (!isPlainRecord(value)) invalid('Expected a discriminated object.');
      const kind = value[key];
      if (typeof kind !== 'string' || !Object.hasOwn(choices, kind)) invalid('Unknown ' + key + '.');
      choices[kind]!.check(value, draft);
    },
  };
}

/** Used when decoding a standalone envelope that doesn't repeat the operation name. */
export function anyOf<F extends Fields>(choices: F): Schema<WireType<F[keyof F]>> {
  const alternatives = [...new Set(Object.values(choices))];
  return {check(value) {
    for (const schema of alternatives) {
      try {
        schema.check(value);
        return;
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
      }
    }
    invalid('No published operation result matches these fields.');
  }};
}

export function refine<T>(schema: Schema<T>, validate: (value: T) => void, completeOnly = false): Schema<T> {
  return {
    check(value, draft) {
      schema.check(value, draft);
      // An intentionally incomplete draft may lack operands for whole-record invariants.
      if (!draft || !completeOnly) validate(value as T);
    },
  };
}

export function constant<const T extends number | readonly number[]>(expected: T): Schema<T> {
  const representation = canonicalStringify(expected);
  return { check(value) { if (canonicalStringify(value) !== representation) invalid('Invalid policy constant.'); } };
}

export const text: Schema<string> = {
  check(value) {
    if (typeof value !== 'string') invalid('Expected a string.');
    assertUnicodeScalarText(value);
  },
};
export const bool: Schema<boolean> = {
  check(value) { if (typeof value !== 'boolean') invalid('Expected a boolean.'); },
};
export const integer: Schema<number> = {
  check(value) { if (!Number.isSafeInteger(value)) invalid('Expected a safe integer.'); },
};
export const uuid: Schema<string> = { check: assertUuid };
export const relPath: Schema<string> = { check: assertRelPath };
export const version: Schema<number> = { check(value) { assertVersion(value); } };
export const nonnegative: Schema<number> = { check(value) { assertVersion(value, true); } };
export const count = refine(text, value => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) invalid('Expected an unsigned decimal Count.');
});
export const digest = refine(text, value => {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) invalid('Expected a lowercase SHA-256 digest.');
});
export const time = refine(text, value => {
  const fields = /^(\d{4}-\d\d-\d\d)[Tt](\d\d:\d\d:\d\d\.\d{3})(?:[Zz]|\+00:00)$/.exec(value);
  if (!fields) invalid('Expected an RFC 3339 UTC timestamp with milliseconds.');
  const normalized = fields[1] + 'T' + fields[2] + 'Z';
  const timestamp = new Date(normalized);
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== normalized) invalid('Invalid UTC date or time.');
});
export const parameters: Schema<Record<string, string | number | boolean | null>> = {
  check(value) {
    if (!isPlainRecord(value)) invalid('Expected a parameter map.');
    for (const entry of Object.values(value)) {
      if (entry === null || typeof entry === 'boolean' || Number.isSafeInteger(entry)) continue;
      text.check(entry);
    }
  },
};

export function selfHashed<T extends Record<string, unknown>>(schema: Schema<T>, field: keyof T & string): Schema<T> {
  return refine(schema, value => {
    const { [field]: declared, ...body } = value;
    if (canonicalDigest(body) !== declared) {
      throw new ProtocolError('EVIDENCE_INVALID', 'Content digest mismatch in ' + field + '.');
    }
  }, true);
}

export function unique<T>(values: T[], label: string): void {
  if (new Set(values).size !== values.length) invalid('Duplicate ' + label + '.');
}

const locale = oneOf('en', 'zh-CN');
const kind = oneOf('project', 'milestone', 'package', 'card');
const reviewMode = oneOf('disabled', 'when_configured', 'required');
const resourceUnit = oneOf('tokens', 'invocations', 'cost');
const maybeUuid = nullable(uuid);
const maybeText = nullable(text);
const maybeVersion = nullable(version);
const ids = list(uuid);
const texts = list(text);
const languages = refine(list(locale), values => {
  unique(values, 'design language');
  if (!values.includes('en')) invalid('The English design baseline is required.');
});

const ArtifactRef = object({ digest, byte_length: count, media_type: text });
const maybeArtifact = nullable(ArtifactRef);
const artifacts = list(ArtifactRef);
const TextRef = object({ artifact: ArtifactRef, language: maybeText });
const IdRef = object({ id: uuid, revision: version, digest });
const refs = list(IdRef);
const DefinitionTarget = object({ project_id: uuid, kind, revision: IdRef });
const Cursor = object({ store_id: uuid, epoch: uuid, sequence: count });
const ValidationIssue = object({ code: text, pointer: text, message_key: text, parameters, evidence: artifacts });
const issues = list(ValidationIssue);

const Provenance = object({
  source_kind: oneOf('authored', 'legacy', 'design_copy', 'baseline_import'),
  origin_project_id: maybeText, origin_entity_id: maybeText, origin_revision: maybeText,
  source_artifact: maybeArtifact,
});
const MaterialRef = object({
  material_id: uuid, role: oneOf('design', 'input', 'fixture', 'acceptance'), required: bool,
  artifact: maybeArtifact, unresolved_reason: maybeText,
});
const OutputSpec = object({
  output_id: uuid, kind: oneOf('file', 'artifact', 'observation'), path: nullable(relPath),
  description: TextRef, required: bool,
});
const AcceptanceCriterion = object({
  criterion_id: uuid, definition: TextRef, check_refs: ids, required_material_ids: ids,
});

export function checkResourceUnit(value: { unit: string, scale: number, currency: string | null }): void {
  if (value.unit === 'cost') {
    if (!value.currency) invalid('A cost requires its currency.');
  } else if (value.currency !== null || value.scale !== 0) invalid('Tokens and invocations are unscaled counts without currency.');
}
const unitFields = { unit: resourceUnit, scale: nonnegative, currency: maybeText };
const Limit = refine(object({ ...unitFields, ceiling: count }), checkResourceUnit, true);
const Amount = refine(object({ ...unitFields, amount: count }), checkResourceUnit, true);

export const shared = {
  locale, kind, reviewMode, maybeUuid, maybeText, maybeVersion, ids,
  texts, languages, ArtifactRef, maybeArtifact, artifacts, TextRef, IdRef,
  refs, DefinitionTarget, Cursor, ValidationIssue, issues, Provenance, MaterialRef,
  OutputSpec, AcceptanceCriterion, unitFields, Limit, Amount,
};
