import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Prefix shared by every temp dir of this test run; test/global-setup.ts removes them at the end. */
export const TMP_PREFIX = `orch-t${process.env.ORCH_TEST_RUN ?? "local"}-`;

/** A fresh temp directory tagged with this run's prefix. */
export function tmpDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}${tag}-`));
}
export const FAKE_CODEX = path.join(ROOT, "test", "fakes", "fake-codex.ts");
export const FAKE_OPENCODE = path.join(ROOT, "test", "fakes", "fake-opencode.ts");

export interface TestHome {
  home: string;
  configFile: string;
}

/**
 * Isolated ORCH_HOME whose config points every worker at the fake binaries, with
 * short limits so stall/timeout scenarios finish quickly.
 */
export function setupHome(extra: string = "", limits = "stall_min: 0.08, kill_grace_s: 2, round_timeout_min: 5, check_timeout_min: 2, setup_timeout_min: 2"): TestHome {
  const home = tmpDir("home");
  fs.chmodSync(FAKE_CODEX, 0o755);
  fs.chmodSync(FAKE_OPENCODE, 0o755);
  const configFile = path.join(home, "config.yaml");
  fs.writeFileSync(
    configFile,
    `workers:
  codex: { binary: ${JSON.stringify(FAKE_CODEX)} }
  glm: { binary: ${JSON.stringify(FAKE_OPENCODE)} }
  kimi: { binary: ${JSON.stringify(FAKE_OPENCODE)} }
  luna: { binary: ${JSON.stringify(FAKE_CODEX)} }
pools:
  ollama_cloud: { api_key: "env:ORCH_TEST_NO_SUCH_KEY" }
limits: { ${limits} }
${extra}`,
  );
  process.env.ORCH_HOME = home;
  process.env.ORCH_CONFIG = configFile;
  return { home, configFile };
}

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test User",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test User",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

export function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, env: GIT_ENV, encoding: "utf8" });
}

/** A throwaway repo with an initial commit. */
export function makeRepo(files: Record<string, string>): string {
  const repo = fs.realpathSync(tmpDir("repo"));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), c);
  }
  git(repo, "init", "--quiet", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "initial");
  return repo;
}

export const ADD_REPO = {
  "add.js": "function add(a, b) { return a - b; }\nmodule.exports = { add };\n",
  "test.js": "const { add } = require('./add');\nif (add(2, 3) !== 5) { console.error('FAIL'); process.exit(1); }\nconsole.log('PASS');\n",
  "README.md": "# demo\n",
};
export const FIXED_ADD = "function add(a, b) { return a + b; }\nmodule.exports = { add };\n";

export interface WoOptions {
  title?: string;
  allow?: string[];
  deny?: string[];
  newFiles?: string[];
  constraints?: string[];
  verify?: string[];
  acceptance?: { id: string; text: string; verify: string }[];
  directive?: Record<string, unknown>;
  extra?: string;
}

/** A lint-clean work order for the add.js fixture repo, with an optional fake-worker directive. */
export function workOrder(o: WoOptions = {}): string {
  const allow = o.allow ?? ["add.js"];
  const verify = o.verify ?? ["node test.js"];
  const acceptance = o.acceptance ?? [{ id: "AC1", text: "`node test.js` prints PASS and exits 0.", verify: "node test.js" }];
  const directive = o.directive ? `\n\`\`\`fake-worker\n${JSON.stringify(o.directive)}\n\`\`\`\n` : "";
  return `# Work order: ${o.title ?? "Fix add() so the test passes"}

## Objective
\`node test.js\` prints PASS and exits 0.

## Context
- Stack: Node.js 22, CommonJS, no dependencies.
- Relevant files:
  - \`add.js\`: exports \`add(a, b)\`, which subtracts.
  - \`test.js\`: asserts \`add(2, 3) === 5\`.
${directive}
## Scope
- Allowed to change: ${allow.map((a) => `\`${a}\``).join(", ")}
- Must not change: ${(o.deny ?? ["test.js"]).map((a) => `\`${a}\``).join(", ")}
${o.newFiles?.length ? `- New files: ${o.newFiles.map((a) => `\`${a}\` (new)`).join(", ")}\n` : ""}
## Plan
1. In \`add.js\`, make \`add(a, b)\` return \`a + b\`.
2. Run \`node test.js\`.

## Interfaces & contracts
- \`add(a: number, b: number): number\` stays a CommonJS export named \`add\`.

## Constraints
${(o.constraints ?? ["No new dependencies. No network access needed.", "Do not edit `test.js`."]).map((c) => `- ${c}`).join("\n")}

## Acceptance criteria
${acceptance.map((a) => `- ${a.id}: ${a.text}\n  Verify: \`${a.verify}\``).join("\n")}

## Verification commands
\`\`\`bash
${verify.join("\n")}
\`\`\`
${o.extra ?? ""}
## Stop conditions
- If \`test.js\` cannot pass by changing \`add.js\` alone, report status "blocked".
`;
}

export const EXPECTATIONS = [
  { id: "E1", type: "behavior" as const, statement: "node test.js prints PASS", verify: "check:wo-1", shared: true },
  { id: "E2", type: "footprint" as const, statement: "≈1 files, ≈1 added lines", verify: "diff", shared: false },
];

export function baseDispatch(repo: string, worker: string, wo: string, extra: Record<string, unknown> = {}) {
  return {
    worker, repo_path: repo, title: "Fix add()", category: "bugfix" as const, tier: "S" as const, work_order: wo,
    expectations: EXPECTATIONS, routing_rationale: "integration test", ...extra,
  };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 20_000, stepMs = 200): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
