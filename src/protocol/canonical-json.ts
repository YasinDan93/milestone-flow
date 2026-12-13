import { createHash } from 'node:crypto';
import { invalid } from './errors.ts';

export function assertUnicodeScalarText(text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) invalid('Unpaired high surrogate.');
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      invalid('Unpaired low surrogate.');
    }
  }
}

function quote(text: string): string {
  assertUnicodeScalarText(text);
  return '"' + text.replace(/["\\\u0000-\u001f]/g, (character) => {
    if (character === '"' || character === '\\') return '\\' + character;
    return '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0');
  }) + '"';
}

function compareScalarKeys(left: string, right: string): number {
  const a = Array.from(left, (character) => character.codePointAt(0)!);
  const b = Array.from(right, (character) => character.codePointAt(0)!);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function canonicalStringify(value: unknown): string {
  const ancestors = new Set<object>();

  function encode(item: unknown): string {
    if (item === null) return 'null';
    if (typeof item === 'string') return quote(item);
    if (typeof item === 'boolean') return String(item);
    if (typeof item === 'number') {
      if (!Number.isSafeInteger(item)) invalid('Canonical numbers must be safe integers.');
      return String(item);
    }
    if (typeof item !== 'object') invalid('Only JSON values are accepted.');
    if (ancestors.has(item)) invalid('Cyclic values are not JSON.');
    if (!Array.isArray(item) && !isPlainRecord(item)) invalid('Expected a plain JSON object.');
    ancestors.add(item);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(item);
      if (Reflect.ownKeys(item).some((key) => typeof key === 'symbol')) invalid('Symbol keys are not JSON.');
      if (Array.isArray(item)) {
        if (Object.keys(descriptors).length !== item.length + 1) invalid('Sparse or extended arrays are not JSON.');
        const values: string[] = [];
        for (let index = 0; index < item.length; index += 1) {
          const descriptor = descriptors[String(index)];
          if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) invalid('Array entries must be ordinary values.');
          values.push(encode(descriptor.value));
        }
        return '[' + values.join(',') + ']';
      }
      const keys = Object.keys(descriptors);
      for (const key of keys) {
        assertUnicodeScalarText(key);
        const descriptor = descriptors[key]!;
        if (!('value' in descriptor) || !descriptor.enumerable) invalid('Object fields must be ordinary values.');
      }
      return '{' + keys.sort(compareScalarKeys)
        .map((key) => quote(key) + ':' + encode(descriptors[key]!.value)).join(',') + '}';
    } finally {
      ancestors.delete(item);
    }
  }

  return encode(value);
}

export function parseCanonicalJson(text: string): unknown {
  if (typeof text !== 'string') invalid('Canonical input must be text.');
  let value: unknown;
  try { value = JSON.parse(text); } catch { return invalid('Malformed JSON.'); }
  if (canonicalStringify(value) !== text) invalid('Input is not canonical-json-v1.');
  return value;
}

export function digestBytes(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) invalid('Digest input must be bytes.');
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

export function canonicalDigest(value: unknown): string {
  return digestBytes(Buffer.from(canonicalStringify(value), 'utf8'));
}
