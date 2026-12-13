import { constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PlatformFiles } from '../contracts/files.ts';

export const platformFiles: PlatformFiles = {
  async write(handle, bytes) { await handle.writeFile(bytes); },
  async flush(handle) { await handle.sync(); },
  rename,
  async syncDirectory(directory) {
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  },
};
export function privateDirectory(directory: string): void {
  const info = lstatSync(directory);
  if (!isAbsolute(directory) || !info.isDirectory() || info.isSymbolicLink() ||
      info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error('Unverified private directory: ' + directory);
  }
}
export function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function readPrivateBytes(path: string, limit = 1048576): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > limit) {
      throw new Error('Unverified private file');
    }
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
export function readPrivate<T>(path: string): T {
  return JSON.parse(readPrivateBytes(path).toString('utf8')) as T;
}
/** Runtime publication only. Never overwrite an original launch observation. */
export function writeDurable(path: string, value: unknown, exclusive = false): void {
  const directory = dirname(path);
  privateDirectory(directory);
  const bytes = JSON.stringify(value) + '\n';
  const stage = join(directory, '.' + randomUUID() + '.publish');
  const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  if (exclusive) {
    try {
      linkSync(stage, path);
    } finally {
      try { unlinkSync(stage); } catch {}
    }
    syncDirectory(directory);
    return;
  }
  try { renameSync(stage, path); syncDirectory(directory); }
  catch (error) { try { unlinkSync(stage); } catch {} throw error; }
}
