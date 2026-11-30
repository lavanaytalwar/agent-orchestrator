import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseWorkOrder, pathKind, sectionKey, forbidsNewDependencies } from "../../src/workorder/parse.js";
import { lintWorkOrder, type LintContext } from "../../src/workorder/lint.js";
import { validateReport, extractJsonFromText, fencedJsonBlocks, REPORT_JSON_SCHEMA, repairMessage } from "../../src/workorder/report.js";
import { assemblePrompt, reportContract, DEFAULT_PREAMBLE, loadPreamble } from "../../src/workorder/assemble.js";
import type { Expectation } from "../../src/core/types.js";
import { ROOT } from "../helpers/env.js";

/** The work-order example from architecture §8.1, verbatim. */
const ARCH = fs.readFileSync(path.join(ROOT, "architecture.md"), "utf8");
const TEMPLATE = /````markdown\n([\s\S]*?)\n````/.exec(ARCH)![1]!;
const FILES = ["src/server/app.ts", "src/config/index.ts", "src/middleware/auth.ts", "src/routes/users.ts", "package.json", "pnpm-lock.yaml", "tests/middleware/auth.test.ts", ".github/workflows/ci.yml"];
const PKG = { scripts: { test: "vitest run" }, devDependencies: { vitest: "^3", typescript: "^5" } };
const EXP: Expectation[] = [{ id: "E1", type: "behavior", statement: "x", verify: "inspect", shared: true }];

function ctx(text: string, over: Partial<LintContext> = {}): LintContext {
  return { text, parsed: parseWorkOrder(text), files: FILES, packageJson: PKG, mode: "implement", tier: "M", network: false, images: [], vision: false, expectations: EXP, ...over };
}

describe("work-order parser", () => {
  const wo = parseWorkOrder(TEMPLATE);

  it("finds every section of the §8.1 template, including fenced content", () => {
    expect([...wo.sections.keys()]).toEqual([
      "objective", "context", "scope", "plan", "interfaces and contracts", "constraints", "acceptance criteria", "verification commands", "pitfalls", "stop conditions",
    ]);
    expect(wo.title).toBe("<imperative title, ≤ 80 chars>");
  });

  it("parses the machine-enforced scope", () => {
    expect(wo.scope).toEqual({
      allow: ["src/middleware/**", "src/config/index.ts", "tests/middleware/**"],
      deny: ["package.json", "pnpm-lock.yaml", "src/routes/**", ".github/**"],
      new_files: ["src/middleware/rateLimit.ts", "tests/middleware/rateLimit.test.ts"],
    });
    expect([...wo.newPaths].sort()).toEqual(["src/middleware/rateLimit.ts", "tests/middleware/rateLimit.test.ts"]);
  });

  it("parses plan steps, acceptance criteria with Verify lines, and verification commands", () => {
    expect(wo.planSteps.map((s) => s.n)).toEqual([1, 2, 3, 4]);
    expect(wo.acceptance).toEqual([
      expect.objectContaining({ id: "AC1", verify: "pnpm vitest run tests/middleware/rateLimit.test.ts" }),
      expect.objectContaining({ id: "AC2", verify: "pnpm tsc --noEmit" }),
      expect.objectContaining({ id: "AC3", verify: "pnpm vitest run" }),
    ]);
    expect(wo.verificationCommands).toEqual(["pnpm vitest run tests/middleware/rateLimit.test.ts", "pnpm tsc --noEmit", "pnpm vitest run"]);
  });

  it("ignores headings and backticks inside fences and recognises path-like tokens", () => {
    expect(wo.paths.some((p) => p.path === "createRateLimiter")).toBe(false);
    expect(pathKind("src/a.ts")).toBe("strong");
    expect(pathKind("src/a.ts:42")).toBe("strong");
    expect(pathKind("package.json")).toBe("strong");
    expect(pathKind(".env.test")).toBe("strong");
    expect(pathKind("src/**")).toBe("strong");
    expect(pathKind("src/routes")).toBe("weak");
    for (const t of ["req.ip", "express.json()", "Node.js", "pnpm tsc --noEmit", "@types/node", "429", "4.19.2", "Retry-After: <n>", "https://x.y/z", "-v"]) {
      expect(pathKind(t), t).toBe(false);
    }
  });

  it("normalises headings and detects the no-new-dependencies constraint", () => {
    expect(sectionKey("Interfaces & Contracts")).toBe("interfaces and contracts");
    expect(sectionKey("Acceptance Criteria")).toBe("acceptance criteria");
    expect(forbidsNewDependencies(wo)).toBe(true);
    expect(forbidsNewDependencies(parseWorkOrder("## Constraints\n- Use lodash.\n"))).toBe(false);
  });

  it("supports nested scope bullets and inline Verify", () => {
    const p = parseWorkOrder("## Scope\n- Allowed to change:\n  - `a.ts`\n  - `b/**`\n- Must not change: `c.ts`\n## Acceptance criteria\n- AC1: works. Verify: `node t.js`\n");
    expect(p.scope.allow).toEqual(["a.ts", "b/**"]);
    expect(p.scope.deny).toEqual(["c.ts"]);
    expect(p.acceptance[0]).toMatchObject({ id: "AC1", verify: "node t.js", text: "works." });
  });
});

describe("work-order linter (§8.3)", () => {
  it("the §8.1 template is lint-clean (warnings only) against a matching repo", () => {
    const r = lintWorkOrder(ctx(TEMPLATE, { files: [...FILES, "tests/middleware/rateLimit.test.ts"] }));
    expect(r.errors).toEqual([]);
    // The template's Pitfalls mentions the bare file name `app.ts`; the linter asks for the repo path.
    expect(r.warnings).toEqual([expect.objectContaining({ rule: "WO004", level: "warn", message: expect.stringContaining("`app.ts` is only a file name") })]);
  });

  it("WO001/WO002/WO003: sections, numbered plan, acceptance with Verify", () => {
    const r = lintWorkOrder(ctx("# Work order: x\n## Objective\nx\n## Plan\nDo it.\n## Acceptance criteria\n- AC1: it works\n"));
    const rules = r.errors.map((e) => e.rule);
    expect(rules).toEqual(expect.arrayContaining(["WO001", "WO002", "WO003"]));
    expect(r.errors.find((e) => e.rule === "WO001")!.message).toMatch(/Context.*Scope/);
  });

  it("WO004: missing paths and empty globs are errors unless marked (new); deny entries are exempt", () => {
    const text = TEMPLATE.replace("`src/config/index.ts`: typed", "`src/config/missing.ts`: typed");
    const r = lintWorkOrder(ctx(text, { files: FILES.filter((f) => f !== ".github/workflows/ci.yml") }));
    const msgs = r.errors.filter((e) => e.rule === "WO004").map((e) => e.message);
    expect(msgs.some((m) => m.includes("src/config/missing.ts"))).toBe(true);
    expect(msgs.some((m) => m.includes(".github/**"))).toBe(false);
    const r2 = lintWorkOrder(ctx(TEMPLATE.replace("`tests/middleware/**`", "`tests/other/**`"), {}));
    expect(r2.errors.some((e) => e.rule === "WO004" && e.message.includes("tests/other/**"))).toBe(true);
  });

  it("WO005: npm/pnpm scripts must exist; pnpm <bin> without a script or dependency warns", () => {
    const text = TEMPLATE.replace("pnpm tsc --noEmit\npnpm vitest run\n```", "pnpm tsc --noEmit\npnpm vitest run\nnpm run build\npnpm frobnicate\n```");
    const r = lintWorkOrder(ctx(text, { files: [...FILES, "tests/middleware/rateLimit.test.ts"] }));
    expect(r.errors.find((e) => e.rule === "WO005")!.message).toMatch(/Script "build"/);
    expect(r.warnings.find((w) => w.rule === "WO005")!.message).toMatch(/frobnicate/);
    const noPkg = lintWorkOrder(ctx(text, { packageJson: null, files: [...FILES, "tests/middleware/rateLimit.test.ts"] }));
    expect(noPkg.errors.some((e) => e.rule === "WO005" && /no package.json/.test(e.message))).toBe(true);
  });

  it("WO006/WO007/WO008/WO009/WO010", () => {
    expect(lintWorkOrder(ctx(TEMPLATE, { images: ["/a.png"], vision: false })).errors.map((e) => e.rule)).toContain("WO006");
    expect(lintWorkOrder(ctx(TEMPLATE.replace(/- Allowed to change:.*\n/, "").replace(/- New files:.*\n/, ""))).errors.map((e) => e.rule)).toContain("WO007");
    expect(lintWorkOrder(ctx(TEMPLATE, { expectations: [] })).errors.map((e) => e.rule)).toContain("WO008");
    expect(lintWorkOrder(ctx(TEMPLATE, { expectations: [EXP[0]!, EXP[0]!] })).errors.map((e) => e.rule)).toContain("WO008");
    expect(lintWorkOrder(ctx(TEMPLATE + "x".repeat(200_001))).errors.map((e) => e.rule)).toContain("WO009");
    expect(lintWorkOrder(ctx(TEMPLATE + "\nkey: sk-abcdefghijklmnopqrstuvwxyz123456\n")).errors.map((e) => e.rule)).toContain("WO010");
    expect(lintWorkOrder(ctx(TEMPLATE, { mode: "research" })).errors.map((e) => e.rule)).not.toContain("WO007");
  });

  it("warnings: WO101 vague, WO102 install without network, WO103 missing verify command, WO104 size, WO105 tier L, WO106 root glob", () => {
    const vague = TEMPLATE.replace("Default to", "Handle errors appropriately, add tests as needed, etc. Default to").replace("3. **Wire-up.**", "3. Run `pnpm add zod`. **Wire-up.**");
    const r = lintWorkOrder(ctx(vague, { files: [...FILES, "tests/middleware/rateLimit.test.ts"] }));
    const w = r.warnings.map((x) => x.rule);
    expect(w.filter((x) => x === "WO101").length).toBe(3);
    expect(w).toContain("WO102");
    expect(lintWorkOrder(ctx(vague, { network: true, files: [...FILES, "tests/middleware/rateLimit.test.ts"] })).warnings.map((x) => x.rule)).not.toContain("WO102");
    const noCmd = TEMPLATE.replace("pnpm tsc --noEmit\npnpm vitest run\n```", "pnpm vitest run\n```");
    expect(lintWorkOrder(ctx(noCmd, { files: [...FILES, "tests/middleware/rateLimit.test.ts"] })).warnings.map((x) => x.rule)).toContain("WO103");
    expect(lintWorkOrder(ctx(TEMPLATE + "\n" + "y".repeat(40_001), { files: [...FILES, "tests/middleware/rateLimit.test.ts"] })).warnings.map((x) => x.rule)).toContain("WO104");
    const noPitfalls = TEMPLATE.replace(/## Pitfalls\n.*\n/, "");
    expect(lintWorkOrder(ctx(noPitfalls, { tier: "L", files: [...FILES, "tests/middleware/rateLimit.test.ts"] })).warnings.map((x) => x.rule)).toContain("WO105");
    const rootGlob = TEMPLATE.replace("Allowed to change: `src/middleware/**`", "Allowed to change: `**`, `src/middleware/**`");
    expect(lintWorkOrder(ctx(rootGlob, { files: [...FILES, "tests/middleware/rateLimit.test.ts"] })).warnings.map((x) => x.rule)).toContain("WO106");
  });
});

describe("report schema (§8.5)", () => {
  const ok = {
    status: "completed", summary: "s", steps: [{ step: 1, status: "done", notes: "" }],
    files_changed: [{ path: "a.ts", change: "modified", purpose: "p" }], commands_run: [{ command: "x", exit_code: null, result: "r" }],
    acceptance: [{ id: "AC1", met: true, evidence: "e" }], deviations: [], assumptions: [], open_questions: [],
  };
  it("accepts a valid report and rejects extra keys, wrong enums and missing fields", () => {
    expect(validateReport(ok).report).toBeDefined();
    expect(validateReport({ ...ok, extra: 1 }).errors[0]).toMatch(/unexpected key\(s\) extra/);
    expect(validateReport({ ...ok, status: "done" }).errors[0]).toMatch(/status/);
    const { steps: _s, ...missing } = ok;
    expect(validateReport(missing).errors[0]).toMatch(/steps/);
  });
  it("is strict-mode compatible: every property required, no additional properties", () => {
    const walk = (s: Record<string, any>) => {
      if (s.type === "object") {
        expect(s.additionalProperties).toBe(false);
        expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort());
        for (const v of Object.values(s.properties)) walk(v as Record<string, any>);
      }
      if (s.type === "array") walk(s.items);
    };
    walk(REPORT_JSON_SCHEMA as unknown as Record<string, any>);
  });
  it("extracts the last fenced json block, whole-text JSON, or a JSON span", () => {
    expect(fencedJsonBlocks("a\n```json\n{\"a\":1}\n```\nb\n```json\n{\"b\":2}\n```")).toEqual(['{"a":1}', '{"b":2}']);
    expect(extractJsonFromText("x\n```json\n{\"b\":2}\n```").value).toEqual({ b: 2 });
    expect(extractJsonFromText('{"c":3}').how).toBe("whole");
    expect(extractJsonFromText('Here: {"d":4} done').value).toEqual({ d: 4 });
    expect(extractJsonFromText("```json\n{bad\n```").error).toMatch(/not valid JSON/);
    expect(extractJsonFromText("no json").error).toMatch(/no JSON/);
    expect(repairMessage(["a: b"])).toMatch(/^Your final report was invalid: a: b\. Reply with ONLY the corrected JSON report in one fenced json block/);
  });
});

describe("prompt assembly (§8.4)", () => {
  it("puts header, preamble, context files, orchestrator changes, body, shared notes and contract in order", () => {
    const p = assemblePrompt({
      jobId: "j-1", round: 2, mode: "implement", harness: "opencode", body: "BODY", contextFiles: ["a.ts"], changedByOrchestrator: ["b.ts"],
      sharedExpectations: [EXP[0]!, { ...EXP[0]!, id: "E2", shared: false }], acceptanceIds: ["AC1"],
    });
    const idx = (s: string) => p.indexOf(s);
    expect(p.startsWith("# ORCHESTRATOR WORK ORDER j-1 · round 2 · mode implement")).toBe(true);
    expect(idx("Read these files first:\n- a.ts")).toBeGreaterThan(idx("Non-negotiable rules"));
    expect(idx("do not revert them:\n- b.ts")).toBeGreaterThan(idx("Read these files first"));
    expect(idx("BODY")).toBeGreaterThan(idx("do not revert them"));
    expect(p).toContain("- E1 (behavior): x");
    expect(p).not.toContain("E2 (behavior)");
    expect(p).toContain("exactly one fenced `json` block");
    expect(reportContract("codex", [])).toContain("its schema is enforced");
    expect(assemblePrompt({ jobId: "j", round: 1, mode: "research", harness: "codex", body: "b" })).toContain("READ-ONLY job (mode: research)");
  });
  it("config/worker-preamble.md matches the built-in preamble", () => {
    expect(loadPreamble()).toBe(DEFAULT_PREAMBLE);
  });
});
