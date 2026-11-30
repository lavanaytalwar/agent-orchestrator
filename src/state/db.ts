import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import type { DatabaseSync as DatabaseSyncT, StatementSync } from "node:sqlite";
import { MIGRATION_001 } from "./migrations/001_init.js";

type SqlValue = null | number | bigint | string | Uint8Array;
export type Params = Record<string, SqlValue | boolean | undefined> | SqlValue[];

const MIGRATIONS: string[] = [MIGRATION_001];

let sqliteMod: typeof import("node:sqlite") | undefined;

/** Load node:sqlite lazily and silence its one-time ExperimentalWarning. */
function sqlite(): typeof import("node:sqlite") {
  if (sqliteMod) return sqliteMod;
  const orig = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const msg = typeof warning === "string" ? warning : warning?.message;
    if (msg && msg.includes("SQLite is an experimental feature")) return;
    return (orig as (...a: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  const require = createRequire(import.meta.url);
  sqliteMod = require("node:sqlite") as typeof import("node:sqlite");
  return sqliteMod;
}

function normalize(params?: Params): SqlValue[] | Record<string, SqlValue> | undefined {
  if (params === undefined) return undefined;
  if (Array.isArray(params)) return params;
  const out: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) out[k] = null;
    else if (typeof v === "boolean") out[k] = v ? 1 : 0;
    else out[k] = v;
  }
  return out;
}

/**
 * Thin synchronous wrapper over node:sqlite. The database is shared by every
 * MCP server, runner and CLI process: WAL mode, foreign keys on, 5 s busy
 * timeout, and BEGIN IMMEDIATE for write transactions (NFR-REL-4).
 */
export class Db {
  readonly raw: DatabaseSyncT;
  private stmts = new Map<string, StatementSync>();
  private depth = 0;

  constructor(readonly file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    const { DatabaseSync } = sqlite();
    this.raw = new DatabaseSync(file);
    this.raw.exec("PRAGMA busy_timeout = 5000");
    this.raw.exec("PRAGMA journal_mode = WAL");
    this.raw.exec("PRAGMA synchronous = NORMAL");
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.raw.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
    const row = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'");
    const current = row ? Number(row.value) : 0;
    if (current >= MIGRATIONS.length) return;
    this.tx(() => {
      const again = this.get<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'");
      let v = again ? Number(again.value) : 0;
      for (; v < MIGRATIONS.length; v++) this.raw.exec(MIGRATIONS[v]!);
      this.run("INSERT INTO meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [
        String(MIGRATIONS.length),
      ]);
    });
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  run(sql: string, params?: Params): { changes: number; lastInsertRowid: number | bigint } {
    const p = normalize(params);
    const s = this.stmt(sql);
    const r = p === undefined ? s.run() : Array.isArray(p) ? s.run(...p) : s.run(p);
    return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
  }

  get<T>(sql: string, params?: Params): T | undefined {
    const p = normalize(params);
    const s = this.stmt(sql);
    const r = p === undefined ? s.get() : Array.isArray(p) ? s.get(...p) : s.get(p);
    return (r ?? undefined) as T | undefined;
  }

  all<T>(sql: string, params?: Params): T[] {
    const p = normalize(params);
    const s = this.stmt(sql);
    const r = p === undefined ? s.all() : Array.isArray(p) ? s.all(...p) : s.all(p);
    return r as T[];
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Run `fn` inside BEGIN IMMEDIATE … COMMIT (nested calls join the outer transaction). */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.beginImmediate();
    this.depth = 1;
    try {
      const out = fn();
      this.raw.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw err;
    } finally {
      this.depth = 0;
    }
  }

  private beginImmediate(): void {
    // busy_timeout covers most contention; retry briefly on SQLITE_BUSY that escapes it.
    for (let attempt = 0; ; attempt++) {
      try {
        this.raw.exec("BEGIN IMMEDIATE");
        return;
      } catch (err) {
        const msg = String((err as Error).message ?? err);
        if (attempt < 20 && /busy|locked/i.test(msg)) {
          const until = Date.now() + 50 * (attempt + 1);
          while (Date.now() < until) {
            /* spin briefly; sqlite calls are synchronous anyway */
          }
          continue;
        }
        throw err;
      }
    }
  }

  close(): void {
    try {
      this.raw.close();
    } catch {
      /* ignore */
    }
  }
}

const opened = new Map<string, Db>();

export function openDb(file: string): Db {
  let db = opened.get(file);
  if (!db) {
    db = new Db(file);
    opened.set(file, db);
  }
  return db;
}

export function closeAllDbs(): void {
  for (const db of opened.values()) db.close();
  opened.clear();
}

// ---------------------------------------------------------------------------
// Small kv cache helpers
// ---------------------------------------------------------------------------

export function kvGet<T>(db: Db, key: string, maxAgeMs?: number): T | null {
  const row = db.get<{ value: string; updated_at: string }>("SELECT value, updated_at FROM kv WHERE key = ?", [key]);
  if (!row) return null;
  if (maxAgeMs !== undefined && Date.now() - Date.parse(row.updated_at) > maxAgeMs) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

export function kvSet(db: Db, key: string, value: unknown): void {
  db.run(
    "INSERT INTO kv(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    [key, JSON.stringify(value), new Date().toISOString()],
  );
}
