import { assertUnicodeScalarText } from './canonical-json.ts';
import { invalid } from './errors.ts';

export function assertRelPath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) invalid('A relative path is required.');
  assertUnicodeScalarText(value);
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value) || /[\\\u0000]/.test(value)) {
    invalid('Absolute paths, backslashes and NUL are not allowed.');
  }
  if (value.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    invalid('Relative paths cannot contain empty, dot or parent segments.');
  }
  return value;
}

export function assertUuid(value: unknown): string {
  if (typeof value !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
    invalid('A canonical lowercase UUID is required.');
  }
  return value;
}

export function assertVersion(value: unknown, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    invalid('A safe integer version is required.');
  }
  return value;
}
