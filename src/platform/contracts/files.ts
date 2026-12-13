import type { FileHandle } from 'node:fs/promises';
export interface PlatformFiles {
  write(handle: FileHandle, bytes: Uint8Array): Promise<void>;
  flush(handle: FileHandle): Promise<void>;
  rename(source: string, destination: string): Promise<void>;
  syncDirectory(directory: string): Promise<void>;
}
