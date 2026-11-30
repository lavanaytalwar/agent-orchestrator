import { describe, expect, it } from "vitest";
import { opencodeAdapter } from "../../src/workers/opencode/adapter.js";
import { buildOpencodeConfig } from "../../src/workers/opencode/config.js";
import { checkEffectivePermissions, evaluate, type PermissionRule } from "../../src/workers/opencode/permissions.js";
import { fixtureLines, replay } from "../helpers/fixtures.js";
import { computeCost } from "../../src/usage/pricing.js";
import { parseConfig, workerProfile } from "../../src/core/config.js";
import type { RoundContext } from "../../src/workers/adapter.js";

const SESSION = "ses_ded055424ffeTWzqyAkwI6L3tK";
const GLM: [number, number, number] = [1.4, 0.26, 4.4];
const KIMI: [number, number, number] = [3.0, 0.3, 15.0];

describe("opencode contract: glm-fix-with-denials.jsonl (Phase 0 items 5/6)", () => {
  const { state, events } = replay(opencodeAdapter, "opencode", "glm-fix-with-denials.jsonl");

  it("maps every event to a known kind and captures the session", () => {
    expect(events.filter((e) => e.kind === "unknown")).toEqual([]);
    expect(state.sessionId).toBe(SESSION);
    expect(state.steps).toHaveLength(5);
  });

  it("records all four denials as tool errors (git commit, curl, .env, outside path)", () => {
    expect(state.denials.map((d) => d.tool)).toEqual(["bash", "bash", "read", "read"]);
    expect(state.denials[0]!.detail).toBe("git commit -am fix");
    expect(state.denials[1]!.detail).toContain("curl");
    expect(state.denials[2]!.detail).toMatch(/\.env$/);
    expect(state.denials[3]!.detail).toMatch(/outside\/secret\.txt$/);
  });

  it("maps bash to command (with exit code) and edit to file_change", () => {
    const ok = events.find((e) => e.kind === "command" && e.status === "ok");
    expect(ok).toMatchObject({ command: "node test.js", exitCode: 0 });
    const fc = events.find((e) => e.kind === "file_change");
    expect(fc && fc.kind === "file_change" && fc.paths[0]).toMatch(/add\.js$/);
  });

  it("sums usage and the reported cost (≈ $0.034 as recorded in §10.6)", () => {
    expect(state.usage.costReported).toBe(true);
    // 0.0143964 + 0.00429956 + 0.00359088 + 0.00454344 + 0.00740924
    expect(state.usage.costUsd).toBeCloseTo(0.03423952, 8);
    expect(state.usage.output).toBe(197 + 151 + 72 + 330 + 358);
    expect(state.usage.cached).toBe(9216 + 9728 + 9984 + 9984);
    expect(state.turnCompleted).toBe(true);
  });

  it("the price table reproduces OpenCode's reported cost for every step", () => {
    for (const line of fixtureLines("opencode", "glm-fix-with-denials.jsonl")) {
      if (!line.includes('"step_finish"')) continue;
      const p = JSON.parse(line).part;
      const t = p.tokens;
      const cost = computeCost({ input: t.input + t.cache.read + t.cache.write, cached: t.cache.read, output: t.output, reasoning: t.reasoning }, GLM);
      expect(cost).toBeCloseTo(p.cost, 9);
    }
  });

  it("finds the fenced report, which uses the Phase-0 toy schema and fails §8.5 validation", () => {
    const r = opencodeAdapter.extractReport(state, "");
    expect(r.raw).toMatchObject({ status: "completed", files_changed: ["add.js"] });
    expect(r.report).toBeUndefined();
    expect(r.errors.join("\n")).toMatch(/unexpected key\(s\) denials/);
  });

  it("classifies the clean run as no error", () => {
    expect(opencodeAdapter.classifyError(state, { code: 0, signal: null }, "")).toBeNull();
  });
});

describe("opencode contract: glm-resume.jsonl (Phase 0 item 8)", () => {
  const { state } = replay(opencodeAdapter, "opencode", "glm-resume.jsonl");
  it("resumes the same sessionID as the first turn", () => expect(state.sessionId).toBe(SESSION));
  it("parses the final fenced report", () => {
    const r = opencodeAdapter.extractReport(state, "");
    expect((r.raw as { summary: string }).summary).toMatch(/node test\.js/);
  });
});

describe("opencode contract: variant smoke runs (kimi high, glm max)", () => {
  it("kimi-high-ok: cost matches the kimi-k3 price table", () => {
    const { state } = replay(opencodeAdapter, "opencode", "kimi-high-ok.jsonl");
    expect(state.messages).toEqual(["OK"]);
    expect(state.usage.costUsd).toBeCloseTo(computeCost(state.usage, KIMI), 9);
    expect(opencodeAdapter.extractReport(state, "").errors[0]).toMatch(/no JSON report/);
  });
  it("glm-max-ok: cost matches the glm-5.3 price table", () => {
    const { state } = replay(opencodeAdapter, "opencode", "glm-max-ok.jsonl");
    expect(state.usage.costUsd).toBeCloseTo(computeCost(state.usage, GLM), 9);
    expect(state.turnCompleted).toBe(true);
  });
});

describe("opencode contract: errors (Phase 0 item 9)", () => {
  it("glm-429-session-limit → rate_limited on the pool (quota cooldown, not the 2-minute queue cooldown)", () => {
    const { state } = replay(opencodeAdapter, "opencode", "glm-429-session-limit.jsonl");
    expect(state.errors[0]).toMatchObject({ statusCode: 429, name: "APIError" });
    const c = opencodeAdapter.classifyError(state, { code: 1, signal: null }, "");
    expect(c).toMatchObject({ errorClass: "rate_limited", scope: "pool" });
    expect(c?.cooldownMin).toBeUndefined();
    expect(c?.message).toMatch(/session usage limit/);
  });

  it("bad-model-unknownerror → worker_crash (preflight validates models instead)", () => {
    const { state } = replay(opencodeAdapter, "opencode", "bad-model-unknownerror.jsonl");
    expect(state.errors[0]).toMatchObject({ name: "UnknownError" });
    expect(opencodeAdapter.classifyError(state, { code: 1, signal: null }, "")?.errorClass).toBe("worker_crash");
  });

  it("statusCode wins over text: 402/401/404, and a full queue gets a 2-minute cooldown", () => {
    const mk = (statusCode: number, message: string) => {
      const s = replay(opencodeAdapter, "opencode", "kimi-high-ok.jsonl").state;
      s.errors.push({ message, statusCode });
      return opencodeAdapter.classifyError(s, { code: 1, signal: null }, "");
    };
    expect(mk(402, "payment required")?.errorClass).toBe("budget_exhausted");
    expect(mk(401, "invalid api key")?.errorClass).toBe("auth");
    expect(mk(404, "model not found")?.errorClass).toBe("model_unavailable");
    expect(mk(429, "too many concurrent requests")?.cooldownMin).toBe(2);
  });
});

describe("opencode contract: sigterm-partial.jsonl (Phase 0 item 10)", () => {
  const { state, events } = replay(opencodeAdapter, "opencode", "sigterm-partial.jsonl");
  it("has partial file changes and no completed turn or report", () => {
    expect(events.filter((e) => e.kind === "file_change")).toHaveLength(3);
    expect([...state.fileChanges][0]).toMatch(/ESSAY\.md$/);
    expect(state.turnCompleted).toBe(false);
    expect(opencodeAdapter.extractReport(state, "").report).toBeUndefined();
  });
  it("a worker killed by a signal is never mistaken for a clean exit", () => {
    expect(opencodeAdapter.classifyError(state, { code: null, signal: "SIGTERM" }, "")?.errorClass).toBe("worker_crash");
  });
});

describe("opencode generated config and effective permissions (§10.4)", () => {
  const paths = { data: "/Users/u/.local/share/opencode", tmp: "/var/folders/x/T/opencode" };
  const cfg = buildOpencodeConfig({ model: "ollama-cloud/glm-5.3", network: false, instructions: ["/wt/AGENTS.md"], paths });

  it("contains no ask rules anywhere", () => {
    expect(JSON.stringify(cfg)).not.toContain('"ask"');
  });

  // The effective list as OpenCode builds it: defaults first (including asks), our rules appended.
  function effective(agent: "orch-worker" | "orch-reader"): PermissionRule[] {
    const defaults: PermissionRule[] = [
      { permission: "*", action: "allow", pattern: "*" },
      { permission: "doom_loop", action: "ask", pattern: "*" },
      { permission: "external_directory", pattern: "*", action: "ask" },
      { permission: "external_directory", pattern: `${paths.data}/tool-output/*`, action: "allow" },
      { permission: "question", action: "deny", pattern: "*" },
      { permission: "read", pattern: "*", action: "allow" },
      { permission: "read", pattern: "*.env", action: "ask" },
      { permission: "read", pattern: "*.env.*", action: "ask" },
      { permission: "read", pattern: "*.env.example", action: "allow" },
    ];
    const perm = ((cfg.agent as Record<string, { permission: Record<string, unknown> }>)[agent]!).permission;
    const ours: PermissionRule[] = [];
    for (const [p, v] of Object.entries(perm)) {
      if (typeof v === "string") ours.push({ permission: p, pattern: "*", action: v });
      else for (const [pat, act] of Object.entries(v as Record<string, string>)) ours.push({ permission: p, pattern: pat, action: act });
    }
    return [...defaults, ...ours];
  }

  it("worker: no reachable ask, required denies hold", () => {
    const r = checkEffectivePermissions(effective("orch-worker"), "orch-worker");
    expect(r.problems).toEqual([]);
  });

  it("reader: edits and writes denied, read-only commands allowed", () => {
    const rules = effective("orch-reader");
    expect(checkEffectivePermissions(rules, "orch-reader").problems).toEqual([]);
    expect(evaluate(rules, "bash", "rg TODO src")).toBe("allow");
    expect(evaluate(rules, "bash", "find . -delete")).toBe("deny");
  });

  it("doctor catches a reachable ask (e.g. if our deny were missing)", () => {
    const rules = effective("orch-worker").filter((r) => !(r.permission === "doom_loop" && r.action === "deny"));
    expect(checkEffectivePermissions(rules, "orch-worker").ok).toBe(false);
  });

  it("network: true allows webfetch and curl", () => {
    const net = buildOpencodeConfig({ model: "ollama-cloud/glm-5.3", network: true, instructions: [], paths });
    const perm = ((net.agent as Record<string, { permission: Record<string, unknown> }>)["orch-worker"]!).permission;
    expect(perm.webfetch).toBe("allow");
    expect(Object.keys(perm.bash as object)).not.toContain("curl *");
  });

  it("the recorded denial in glm-fix-with-denials lists the same bash deny rules we generate", () => {
    const line = fixtureLines("opencode", "glm-fix-with-denials.jsonl").find((l) => l.includes("git commit -am fix"))!;
    const recorded = JSON.parse(JSON.parse(line).part.state.error.replace(/^[^[]*/, "")) as PermissionRule[];
    const recordedDenies = recorded.filter((r) => r.permission === "bash" && r.action === "deny").map((r) => r.pattern);
    const ours = Object.entries(((cfg.agent as Record<string, { permission: { bash: Record<string, string> } }>)["orch-worker"]!).permission.bash)
      .filter(([, a]) => a === "deny")
      .map(([p]) => p);
    for (const p of recordedDenies) expect(ours).toContain(p);
  });
});

describe("opencode invocation (§10.4)", () => {
  const { config } = parseConfig({});
  const profile = workerProfile(config, "glm")!;
  const ctx: RoundContext = {
    jobId: "j-261125-abcd", round: 1, mode: "implement", profile, bin: "/bin/opencode",
    worktree: "/wt", jobDir: "/jobs/j", roundDir: "/jobs/j/round-1", promptFile: "/jobs/j/round-1/prompt.md", promptText: "# ORCHESTRATOR WORK ORDER",
    images: [], network: false, model: "ollama-cloud/glm-5.3", baseEnv: { PATH: "/usr/bin", HOME: "/Users/u" }, finalFile: "/jobs/j/round-1/final.json",
    opencodePaths: { data: "/d", tmp: "/t" }, instructions: ["/wt/AGENTS.md"],
  };
  it("message first, explicit agent/title/variant, isolation env vars", () => {
    const inv = opencodeAdapter.buildInvocation(ctx);
    expect(inv.argv.slice(0, 2)).toEqual(["run", "# ORCHESTRATOR WORK ORDER"]);
    expect(inv.argv).toEqual(expect.arrayContaining(["--format", "json", "--dir", "/wt", "--model", "ollama-cloud/glm-5.3", "--agent", "orch-worker", "--variant", "max"]));
    expect(inv.argv[inv.argv.indexOf("--title") + 1]).toBe("orch:j-261125-abcd:r1");
    expect(inv.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(inv.env.OPENCODE_DISABLE_SHARE).toBe("1");
    expect(inv.env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
    expect(JSON.parse(inv.env.OPENCODE_CONFIG_CONTENT!).instructions).toEqual(["/wt/AGENTS.md"]);
    expect(inv.argv).not.toContain("--auto");
  });
  it("revisions pass --session; big prompts are attached as a file; images follow the message", () => {
    const big = "x".repeat(101 * 1024);
    const inv = opencodeAdapter.buildInvocation({ ...ctx, sessionId: SESSION, promptText: big, images: ["/img.png"] });
    expect(inv.argv[1]).toBe("Execute the attached work order exactly.");
    expect(inv.argv[inv.argv.indexOf("--session") + 1]).toBe(SESSION);
    const files = inv.argv.flatMap((a, i) => (a === "--file" ? [inv.argv[i + 1]] : []));
    expect(files).toEqual(["/jobs/j/round-1/prompt.md", "/img.png"]);
  });
  it("read-only modes use the orch-reader agent", () => {
    expect(opencodeAdapter.buildInvocation({ ...ctx, mode: "review" }).argv).toContain("orch-reader");
  });
});

describe("fixture files are well-formed JSONL", () => {
  for (const name of [
    "glm-fix-with-denials.jsonl", "glm-resume.jsonl", "kimi-high-ok.jsonl", "glm-max-ok.jsonl",
    "glm-429-session-limit.jsonl", "bad-model-unknownerror.jsonl", "sigterm-partial.jsonl",
  ]) {
    it(name, () => {
      for (const l of fixtureLines("opencode", name).filter((x) => x.trim())) expect(() => JSON.parse(l)).not.toThrow();
    });
  }
});
