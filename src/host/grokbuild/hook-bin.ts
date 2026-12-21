// Cursor / Grok Build thin hook process wrapper (always exitCode 0, empty stderr).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runGrokBuildHookEntry } from "./hook-entry.ts";

export function runGrokBuildHookBin(argv: readonly string[] = process.argv.slice(2)): void {
  try {
    const stdinText = readFileSync(0, "utf8");
    const res = runGrokBuildHookEntry({
      argv,
      stdinText,
      env: process.env,
    });
    if (res.stdout.length > 0) {
      process.stdout.write(res.stdout);
    }
  } catch {
    // Fail closed silently with exitCode 0 and empty stderr.
  }
  process.exitCode = 0;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runGrokBuildHookBin();
}
