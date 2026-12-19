// Cross-runtime synchronous SQLite compatibility layer for Bun (bun:sqlite) and Node 22+ (node:sqlite).
// Exposes the exact better-sqlite3 Database subset consumed by Milestone Flow application/MCP modules,
// enabling zero-native-addon cross-compilation via `bun build --compile` while running directly on Node 24.
// Purely erasable TypeScript. Zero regex literals.

import { createRequire } from "node:module";
import type BetterSqlite3Database from "better-sqlite3";

export interface CompatSqliteOpenOptions {
  readonly readonly?: boolean;
  readonly busyTimeoutMs?: number;
}

interface RawStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

interface RawDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): RawStatement;
  close(): void;
}

type RuntimeKind = "bun" | "node";

function detectRuntime(): RuntimeKind {
  if (typeof (globalThis as { readonly Bun?: unknown }).Bun !== "undefined") {
    return "bun";
  }
  return "node";
}

function normalizeParam(value: unknown): unknown {
  return value === undefined ? null : value;
}

function normalizeRow(row: unknown): unknown {
  if (row === null || row === undefined || typeof row !== "object" || Array.isArray(row)) {
    return row;
  }
  // Normalize null-prototype rows from node:sqlite into plain objects so standard checks work cleanly.
  if (Object.getPrototypeOf(row) === null) {
    return Object.assign({}, row);
  }
  return row;
}

function openRawDatabase(filePath: string, readonly: boolean): { readonly runtime: RuntimeKind; readonly raw: RawDatabase } {
  const req = createRequire(import.meta.url);
  const runtime = detectRuntime();
  if (runtime === "bun") {
    const mod = req("bun:sqlite") as {
      Database: new (path: string, opts?: { readonly?: boolean; create?: boolean }) => RawDatabase;
    };
    const raw = readonly
      ? new mod.Database(filePath, { readonly: true, create: false })
      : new mod.Database(filePath, { create: true });
    return { runtime, raw };
  }
  const mod = req("node:sqlite") as {
    DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => RawDatabase;
  };
  const raw = readonly
    ? new mod.DatabaseSync(filePath, { readOnly: true })
    : new mod.DatabaseSync(filePath);
  return { runtime, raw };
}

/** Open a SQLite file using native Bun (`bun:sqlite`) or Node 22+ (`node:sqlite`) wrapped in the
 * synchronous `better-sqlite3` API surface (`prepare`, `exec`, `pragma`, `transaction().immediate()`, `inTransaction`, `close`). */
export function openCompatSqlite(
  filePath: string,
  options: CompatSqliteOpenOptions = {},
): BetterSqlite3Database.Database {
  const readonly = options.readonly === true;
  const { raw } = openRawDatabase(filePath, readonly);
  let txDepth = 0;

  const execSql = (sql: string): void => {
    raw.exec(sql);
  };

  const prepareStmt = (sql: string) => {
    const stmt = raw.prepare(sql);
    return {
      get(...params: unknown[]) {
        const bound = params.map(normalizeParam);
        const row = stmt.get(...bound);
        return row === null ? undefined : normalizeRow(row);
      },
      all(...params: unknown[]) {
        const bound = params.map(normalizeParam);
        const rows = stmt.all(...bound);
        return Array.isArray(rows) ? rows.map(normalizeRow) : [];
      },
      run(...params: unknown[]) {
        const bound = params.map(normalizeParam);
        const info = stmt.run(...bound);
        return {
          changes: Number(info.changes),
          lastInsertRowid: info.lastInsertRowid,
        };
      },
    };
  };

  const runPragma = (pragmaExpr: string): unknown => {
    const trimmed = pragmaExpr.trim();
    const hasEquals = trimmed.includes("=");
    if (hasEquals) {
      raw.exec(`PRAGMA ${trimmed}`);
      return [];
    }
    const stmt = raw.prepare(`PRAGMA ${trimmed}`);
    const rows = stmt.all();
    return Array.isArray(rows) ? rows.map(normalizeRow) : [];
  };

  const makeTransaction = <F extends (...args: unknown[]) => unknown>(fn: F) => {
    const runWithMode = (beginSql: string, args: unknown[]): unknown => {
      if (txDepth > 0) {
        throw new Error("Nested transaction not supported in compat driver.");
      }
      raw.exec(beginSql);
      txDepth += 1;
      try {
        const out = fn(...args);
        raw.exec("COMMIT");
        return out;
      } catch (err) {
        try {
          raw.exec("ROLLBACK");
        } catch {
          // Ignore rollback error if transaction was already aborted.
        }
        throw err;
      } finally {
        txDepth -= 1;
      }
    };

    const wrapper = ((...args: unknown[]) => runWithMode("BEGIN", args)) as F & {
      deferred: F;
      immediate: F;
      exclusive: F;
    };
    wrapper.deferred = ((...args: unknown[]) => runWithMode("BEGIN DEFERRED", args)) as F;
    wrapper.immediate = ((...args: unknown[]) => runWithMode("BEGIN IMMEDIATE", args)) as F;
    wrapper.exclusive = ((...args: unknown[]) => runWithMode("BEGIN EXCLUSIVE", args)) as F;
    return wrapper;
  };

  const busyMs = options.busyTimeoutMs ?? 5000;
  try {
    runPragma("foreign_keys = ON");
    runPragma(`busy_timeout = ${Math.max(0, Math.floor(busyMs))}`);
  } catch {
    // Some read-only edge cases may ignore pragma setters; ignore safely.
  }

  let isOpen = true;

  const adapter = {
    get open(): boolean {
      return isOpen;
    },
    get inTransaction(): boolean {
      return txDepth > 0;
    },
    get readonly(): boolean {
      return readonly;
    },
    exec(sql: string) {
      execSql(sql);
      return adapter;
    },
    prepare(sql: string) {
      return prepareStmt(sql);
    },
    pragma(source: string) {
      return runPragma(source);
    },
    transaction<F extends (...args: unknown[]) => unknown>(fn: F) {
      return makeTransaction(fn);
    },
    close() {
      isOpen = false;
      raw.close();
      return adapter;
    },
  };

  return adapter as unknown as BetterSqlite3Database.Database;
}
