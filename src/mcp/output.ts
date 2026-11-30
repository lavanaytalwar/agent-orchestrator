import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { redactDeep } from "../security/redact.js";
import { truncate } from "../util/text.js";
import type { Db } from "../state/db.js";

/** Tool results target ≤ 8,000 tokens ≈ 32k characters (FR-MCP-3, §14.4). */
export const MAX_RESULT_CHARS = 32_000;

type Leaf = { parent: Record<string, unknown> | unknown[]; key: string | number; len: number };

function stringLeaves(v: unknown, out: Leaf[] = []): Leaf[] {
  if (Array.isArray(v)) {
    v.forEach((x, i) => {
      if (typeof x === "string") out.push({ parent: v, key: i, len: x.length });
      else stringLeaves(x, out);
    });
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === "string") out.push({ parent: v as Record<string, unknown>, key: k, len: x.length });
      else stringLeaves(x, out);
    }
  }
  return out;
}

function arrays(v: unknown, out: unknown[][] = []): unknown[][] {
  if (Array.isArray(v)) {
    out.push(v);
    for (const x of v) arrays(x, out);
  } else if (v && typeof v === "object") {
    for (const x of Object.values(v as Record<string, unknown>)) arrays(x, out);
  }
  return out;
}

/** Shrink the largest strings, then the longest arrays, until the JSON fits. */
export function fitPayload<T>(obj: T, maxChars = MAX_RESULT_CHARS): T {
  let size = JSON.stringify(obj).length;
  if (size <= maxChars) return obj;
  const clone = structuredClone(obj) as unknown;
  for (let i = 0; i < 60 && size > maxChars; i++) {
    const leaves = stringLeaves(clone).sort((a, b) => b.len - a.len);
    const top = leaves[0];
    if (!top || top.len <= 300) break;
    const target = Math.max(300, top.len - (size - maxChars) - 64);
    const cur = (top.parent as Record<string | number, string>)[top.key]!;
    (top.parent as Record<string | number, string>)[top.key] = truncate(cur, target);
    size = JSON.stringify(clone).length;
  }
  for (let i = 0; i < 30 && size > maxChars; i++) {
    const arr = arrays(clone).sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)[0];
    if (!arr || arr.length <= 2) break;
    const keep = Math.max(1, Math.floor(arr.length / 2));
    const dropped = arr.length - keep;
    arr.splice(keep, arr.length - keep, `… ${dropped} more item(s) omitted to fit the output limit`);
    size = JSON.stringify(clone).length;
  }
  return clone as T;
}

export interface CallRecord {
  tool: string;
  jobIds: string[];
  startedMs: number;
}

function record(db: Db | null, rec: CallRecord, chars: number): void {
  if (!db) return;
  try {
    db.run("INSERT INTO mcp_calls (ts, tool, job_ids, result_chars, duration_ms) VALUES (?, ?, ?, ?, ?)", [
      new Date().toISOString(), rec.tool, rec.jobIds.join(","), chars, Date.now() - rec.startedMs,
    ]);
  } catch {
    /* overhead accounting is best effort */
  }
}

/** Compact JSON as text content and as structuredContent; secrets redacted (NFR-SEC-4). */
export function okResult(db: Db | null, rec: CallRecord, payload: Record<string, unknown>): CallToolResult {
  const safe = fitPayload(redactDeep(payload));
  const text = JSON.stringify(safe);
  record(db, rec, text.length);
  return { content: [{ type: "text", text }], structuredContent: safe };
}

export function errorResult(db: Db | null, rec: CallRecord, payload: Record<string, unknown>): CallToolResult {
  const safe = fitPayload(redactDeep(payload));
  const text = JSON.stringify(safe);
  record(db, rec, text.length);
  return { content: [{ type: "text", text }], structuredContent: safe, isError: true };
}
