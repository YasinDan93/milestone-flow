// AGY thin hook process wrapper (always exitCode 0, empty stderr, valid JSON stdout).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgyHookEntry } from "./hook-entry.ts";

export function runAgyHookBin(argv: readonly string[] = process.argv.slice(2)): void {
  try {
    const stdinText = readFileSync(0, "utf8");
    const res = runAgyHookEntry({
      argv,
      stdinText,
      env: process.env,
    });
    process.stdout.write(res.stdout.length > 0 ? res.stdout : "{}");
  } catch {
    process.stdout.write("{}");
  }
  process.exitCode = 0;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  runAgyHookBin();
}
