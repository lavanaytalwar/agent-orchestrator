import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { apiCost, parseRolloutUsage, refreshLedger, summarizeLedger } from "../../src/usage/codex-ledger.js";
import { tmpDir } from "../helpers/env.js";

const tok = (ts: string, total: number, rl?: object) =>
  JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: total - 10, cached_input_tokens: total - 100, output_tokens: 10, reasoning_output_tokens: 2, total_tokens: total } },
      ...(rl ? { rate_limits: rl } : {}),
    },
  });
const meta = (id: string, originator: string) => JSON.stringify({ timestamp: "2026-11-01T10:00:00Z", type: "session_meta", payload: { id, originator, cwd: "/x", timestamp: "2026-11-01T10:00:00Z" } });
const ctxLine = (model: string) => JSON.stringify({ timestamp: "2026-11-01T10:00:01Z", type: "turn_context", payload: { model } });

describe("codex usage ledger", () => {
  it("counts cumulative totals as deltas per day, ignoring repeats and handling resets", () => {
    const r = parseRolloutUsage([
      meta("s1", "Codex Desktop"),
      ctxLine("gpt-x"),
      tok("2026-11-01T12:00:00", 1000),
      tok("2026-11-01T12:00:01", 1000), // repeated event: no double count
      tok("2026-11-02T12:00:00", 1500),
      tok("2026-11-03T12:00:00", 200, { primary: { used_percent: 40, window_minutes: 300, resets_at: 1 }, plan_type: "plus" }), // reset
    ])!;
    expect(r.session_id).toBe("s1");
    expect(r.source).toBe("interactive");
    expect(r.model).toBe("gpt-x");
    expect(r.totals.total).toBe(1700);
    expect(Object.fromEntries(Object.entries(r.by_day).map(([d, t]) => [d, t.total]))).toEqual({ "2026-11-01": 1000, "2026-11-02": 500, "2026-11-03": 200 });
    expect(r.rate_limits?.primary?.used_percent).toBe(40);
    expect(r.rate_limits?.plan_type).toBe("plus");
  });

  it("prices tokens at API list rates, long context above 272K, unknown models unpriced", () => {
    // 1M input (900K cached), 100K output on gpt-6.2-sol, short context: 0.1×2 + 0.9×0.1 + 0.1×10 = 1.29
    expect(apiCost("gpt-6.2-sol", { input: 1e6, cached: 9e5, output: 1e5 }, 100_000)).toBeCloseTo(1.29, 6);
    // same tokens, long-context request: 0.1×4 + 0.9×0.2 + 0.1×15 = 2.08
    expect(apiCost("gpt-6.2-sol", { input: 1e6, cached: 9e5, output: 1e5 }, 300_000)).toBeCloseTo(2.08, 6);
    expect(apiCost("codex-auto-review", { input: 10, cached: 0, output: 1 })).toBeNull();
    const r = parseRolloutUsage([meta("s2", "codex_exec"), ctxLine("mystery"), tok("2026-11-01T12:00:00", 1000)])!;
    expect(r.totals.unpriced).toBe(1000);
    expect(r.totals.api_usd).toBe(0);
  });

  it("caches per session, keeps sessions whose rollout was deleted, and summarizes by source and window", async () => {
    const codex = tmpDir("codexhome");
    const orch = tmpDir("orchhome");
    const dir = path.join(codex, "sessions", "2026", "11", "01");
    fs.mkdirSync(dir, { recursive: true });
    const a = path.join(dir, "rollout-a.jsonl");
    fs.writeFileSync(a, [meta("a", "codex_exec"), tok("2026-11-01T12:00:00", 300)].join("\n"));
    fs.writeFileSync(path.join(dir, "rollout-b.jsonl"), [meta("b", "Codex Desktop"), tok("2026-11-05T12:00:00", 700)].join("\n"));
    expect((await refreshLedger(orch, { codexHome: codex })).length).toBe(2);
    fs.rmSync(a);
    const sessions = await refreshLedger(orch, { codexHome: codex });
    expect(sessions.map((s) => s.session_id).sort()).toEqual(["a", "b"]);
    const all = summarizeLedger(sessions);
    expect(all.totals.total).toBe(1000);
    expect(all.by_source.orchestrator!.total).toBe(300);
    expect(all.by_source.interactive!.total).toBe(700);
    const recent = summarizeLedger(sessions, "2026-11-03");
    expect(recent.totals.total).toBe(700);
    expect(recent.sessions).toBe(1);
  });
});
