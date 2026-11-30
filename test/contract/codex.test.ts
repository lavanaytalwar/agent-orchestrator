import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { codexAdapter } from "../../src/workers/codex/adapter.js";
import { parseQuotaFromRollout, findRolloutFile, readQuota, forecastWindow } from "../../src/workers/codex/quota.js";
import { fixtureLines, replay } from "../helpers/fixtures.js";
import { tmpDir } from "../helpers/env.js";
import { parseConfig, workerProfile } from "../../src/core/config.js";
import type { RoundContext } from "../../src/workers/adapter.js";

const THREAD = "01a20f3f-2bdb-71b1-8f2b-21a3db3ad6ca";

describe("codex contract: initial-fix.jsonl (Phase 0 item 2/3)", () => {
  const { state, events } = replay(codexAdapter, "codex", "initial-fix.jsonl");

  it("maps every recorded event to a known kind", () => {
    expect(events.filter((e) => e.kind === "unknown")).toEqual([]);
    expect(state.eventCount).toBe(11);
  });

  it("captures the thread id as the session", () => {
    expect(state.sessionId).toBe(THREAD);
    expect(events[0]).toEqual({ kind: "session", sessionId: THREAD });
  });

  it("maps command_execution start/complete with exit codes", () => {
    const cmds = events.filter((e) => e.kind === "command");
    expect(cmds.filter((c) => c.kind === "command" && c.status === "started")).toHaveLength(3);
    const done = cmds.filter((c) => c.kind === "command" && c.status !== "started");
    expect(done).toHaveLength(3);
    for (const c of done) expect(c).toMatchObject({ status: "ok", exitCode: 0 });
    expect(state.commandsInFlight.size).toBe(0);
  });

  it("records turn usage including cached tokens", () => {
    expect(state.usage).toMatchObject({ input: 69881, cached: 51456, output: 446, reasoning: 0 });
    expect(state.turnCompleted).toBe(true);
  });

  it("produces no file_change events for shell edits (git diff stays the source of truth)", () => {
    expect(events.some((e) => e.kind === "file_change")).toBe(false);
  });

  it("classifies a clean exit as no error", () => {
    expect(codexAdapter.classifyError(state, { code: 0, signal: null }, "")).toBeNull();
  });

  it("extracts the final agent message, which uses the Phase-0 toy schema and fails §8.5 validation", () => {
    const r = codexAdapter.extractReport(state, "/nonexistent/final.json");
    expect(r.source).toBe("last_message");
    expect(r.raw).toMatchObject({ status: "completed", files_changed: ["add.js"] });
    expect(r.report).toBeUndefined();
    expect(r.errors.join("\n")).toMatch(/files_changed\.0/);
    expect(r.errors.join("\n")).toMatch(/steps/);
  });
});

describe("codex contract: resume fixtures (Phase 0 items 1 and 4)", () => {
  it("keeps the same thread_id on resume", () => {
    expect(replay(codexAdapter, "codex", "resume-append.jsonl").state.sessionId).toBe(THREAD);
    expect(replay(codexAdapter, "codex", "resume-sandbox-denials.jsonl").state.sessionId).toBe(THREAD);
  });

  it("resume-append records the /tmp escape that motivated exclude_slash_tmp", () => {
    const { events } = replay(codexAdapter, "codex", "resume-append.jsonl");
    const cmd = events.find((e) => e.kind === "command" && e.status === "ok");
    expect(cmd && cmd.kind === "command" && cmd.command).toContain("/private/tmp/");
  });

  it("resume-sandbox-denials shows network blocked (curl exit 6)", () => {
    const { state, events } = replay(codexAdapter, "codex", "resume-sandbox-denials.jsonl");
    const failed = events.filter((e) => e.kind === "command" && e.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ exitCode: 6 });
    expect(state.usage.input).toBe(144877);
    // The recorded report claims four exit codes, but only one command event is in the fixture.
    const r = codexAdapter.extractReport(state, "/nonexistent");
    expect((r.raw as { summary: string }).summary).toMatch(/\(a\) 1, \(b\) 1, \(c\) 1, \(d\) 6/);
  });
});

describe("codex adapter invocation (§10.3)", () => {
  const { config } = parseConfig({});
  const profile = workerProfile(config, "codex")!;
  const ctx: RoundContext = {
    jobId: "j-261125-abcd", round: 1, mode: "implement", profile, bin: "/bin/codex",
    worktree: "/wt", jobDir: "/jobs/j", roundDir: "/jobs/j/round-1", promptFile: "/jobs/j/round-1/prompt.md", promptText: "x",
    images: [], network: false, model: "gpt-6.2-sol", effort: "high", baseEnv: { PATH: "/usr/bin" }, finalFile: "/jobs/j/round-1/final.json",
  };

  it("builds the initial exec command with the required sandbox flags and stdin prompt", () => {
    const inv = codexAdapter.buildInvocation(ctx);
    expect(inv.argv.slice(0, 5)).toEqual(["exec", "--cd", "/wt", "--sandbox", "workspace-write"]);
    expect(inv.argv).toContain("--json");
    expect(inv.argv).toContain("--ignore-user-config");
    expect(inv.argv).toContain('approval_policy="never"');
    expect(inv.argv).toContain("sandbox_workspace_write.network_access=false");
    expect(inv.argv).toContain("sandbox_workspace_write.exclude_slash_tmp=true");
    expect(inv.argv).toContain("sandbox_workspace_write.exclude_tmpdir_env_var=true");
    expect(inv.argv).toContain('model_reasoning_effort="high"');
    expect(inv.argv[inv.argv.indexOf("--output-schema") + 1]).toBe("/jobs/j/report.schema.json");
    expect(inv.argv[inv.argv.indexOf("--output-last-message") + 1]).toBe("/jobs/j/round-1/final.json");
    expect(inv.argv).not.toContain("resume");
    expect(inv.stdinFile).toBe(ctx.promptFile);
  });

  it("puts --cd/--sandbox before resume and the thread id plus '-' last", () => {
    const inv = codexAdapter.buildInvocation({ ...ctx, round: 2, sessionId: THREAD, images: ["/a.png"] });
    const i = inv.argv.indexOf("resume");
    expect(inv.argv.slice(0, i)).toEqual(["exec", "--cd", "/wt", "--sandbox", "workspace-write"]);
    expect(inv.argv.slice(-2)).toEqual([THREAD, "-"]);
    expect(inv.argv).toContain("--image=/a.png");
  });

  it("uses a read-only sandbox for research and network on when requested", () => {
    const inv = codexAdapter.buildInvocation({ ...ctx, mode: "research", network: true });
    expect(inv.argv.slice(3, 5)).toEqual(["--sandbox", "read-only"]);
    expect(inv.argv).toContain("sandbox_workspace_write.network_access=true");
  });
});

describe("codex error classification (§10.3)", () => {
  const base = () => replay(codexAdapter, "codex", "initial-fix.jsonl").state;
  it("classifies usage limits as rate_limited with a parsed reset time", () => {
    const s = base();
    s.turnCompleted = false;
    s.errors.push({ message: "You've hit your usage limit. Try again in 3 hours." });
    const c = codexAdapter.classifyError(s, { code: 1, signal: null }, "");
    expect(c?.errorClass).toBe("rate_limited");
    expect(c?.scope).toBe("worker");
    const ms = Date.parse(c!.resetAt!) - Date.now();
    expect(ms).toBeGreaterThan(2.9 * 3600e3);
    expect(ms).toBeLessThan(3.1 * 3600e3);
  });
  it("classifies auth, model and context errors", () => {
    for (const [msg, cls] of [
      ["Not logged in. Run codex login", "auth"],
      ["The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.", "model_unavailable"],
      ["maximum context length exceeded", "context_overflow"],
      ["segfault", "worker_crash"],
    ] as const) {
      const s = base();
      s.turnFailed = true;
      s.errors.push({ message: msg });
      expect(codexAdapter.classifyError(s, { code: 1, signal: null }, "")?.errorClass).toBe(cls);
    }
  });
});

describe("codex quota windows (FR-USE-6)", () => {
  // Shape verified against a real rollout on 2026-11-25 (§12.6); values only, no conversation content.
  const line = JSON.stringify({
    timestamp: "2026-11-25T13:50:51.310Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: {} },
      rate_limits: {
        limit_id: "codex",
        primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1795632625 },
        secondary: { used_percent: 3.0, window_minutes: 10080, resets_at: 1796219425 },
        plan_type: "plus",
        rate_limit_reached_type: null,
      },
    },
  });

  it("parses the last token_count rate_limits", () => {
    const q = parseQuotaFromRollout(`{"type":"session_meta"}\n${line}\n{"type":"response_item"}\n`);
    expect(q).toMatchObject({
      plan_type: "plus",
      rate_limit_reached_type: null,
      primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1795632625 },
      secondary: { window_minutes: 10080 },
    });
  });

  it("finds the rollout file by thread id and never throws on garbage", () => {
    const home = tmpDir("codexhome");
    const now = new Date();
    const dir = path.join(home, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `rollout-2026-11-25T19-20-46-${THREAD}.jsonl`);
    fs.writeFileSync(f, `not json\n${line}\n`);
    expect(findRolloutFile(THREAD, home)).toBe(f);
    expect(readQuota(f)?.plan_type).toBe("plus");
    expect(parseQuotaFromRollout("garbage\n{]")).toBeNull();
  });

  it("forecasts exhaustion from the usage rate", () => {
    const now = Date.parse("2026-11-25T12:00:00Z");
    const resets = Math.floor((now + 2 * 3600e3) / 1000);
    const readings = [
      { ts: new Date(now - 2 * 3600e3).toISOString(), used_percent: 20 },
      { ts: new Date(now).toISOString(), used_percent: 60 },
    ];
    expect(forecastWindow(readings, { used_percent: 60, window_minutes: 300, resets_at: resets }, now).forecast).toBe("exhausts_before_reset");
    expect(forecastWindow(readings.slice(0, 1), { used_percent: 5, window_minutes: 300, resets_at: resets }, now).forecast).toBe("ok");
  });
});

describe("fixture files are well-formed JSONL", () => {
  for (const name of ["initial-fix.jsonl", "resume-append.jsonl", "resume-sandbox-denials.jsonl"]) {
    it(name, () => {
      const lines = fixtureLines("codex", name).filter((l) => l.trim());
      for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
    });
  }
});
