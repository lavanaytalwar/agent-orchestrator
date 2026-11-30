import os from "node:os";
import path from "node:path";

export interface OpencodePaths {
  data: string;
  tmp: string;
}

export function defaultOpencodePaths(): OpencodePaths {
  return {
    data: path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "opencode"),
    tmp: path.join(os.tmpdir(), "opencode"),
  };
}

/** Parse `opencode debug paths` output ("data  /path" lines). */
export function parseDebugPaths(out: string): Partial<OpencodePaths> & Record<string, string> {
  const res: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = /^\s*([a-z]+)\s+(\/.*\S)\s*$/.exec(line);
    if (m) res[m[1]!] = m[2]!;
  }
  return res;
}

const WORKER_BASH_DENY = [
  "git commit*", "git push*", "git reset*", "git checkout*", "git switch*", "git rebase*", "git merge*", "git stash*",
  "git clean*", "git worktree*", "git branch -D*", "git remote*", "git config*", "sudo *", "rm -rf /*", "rm -rf ~*",
  "ssh *", "scp *", "nc *", "npm publish*", "pnpm publish*", "yarn publish*", "gh *",
];
const NETWORK_BASH_DENY = ["curl *", "wget *"];

const READER_BASH_ALLOW = [
  "ls", "ls *", "cat *", "head *", "tail *", "wc *", "rg *", "grep *", "find *", "tree", "tree *", "pwd", "file *", "stat *",
  "git status*", "git diff*", "git log*", "git show*", "git blame*", "git ls-files*",
];
const READER_BASH_DENY = ["*>*", "*-delete*", "*-exec*", "*xargs*", "*--pre*"];

export interface OpencodeConfigInput {
  model: string;
  network: boolean;
  instructions: string[];
  paths: OpencodePaths;
}

function ordered(entries: [string, string][]): Record<string, string> {
  const o: Record<string, string> = {};
  for (const [k, v] of entries) o[k] = v;
  return o;
}

/**
 * Generated OpenCode config (§10.4). Only explicit allow/deny rules — never `ask` —
 * so a headless run can never hang on an approval prompt (FR-EXE-2). OpenCode
 * appends these rules after its defaults and the last matching rule wins.
 */
export function buildOpencodeConfig(input: OpencodeConfigInput): Record<string, unknown> {
  const smallModel = input.model.startsWith("ollama-cloud/") ? input.model : "ollama-cloud/glm-5.3";
  const read = ordered([["*", "allow"], ["*.env", "deny"], ["*.env.*", "deny"], ["*.env.example", "allow"]]);
  const external = ordered([
    ["*", "deny"],
    [`${input.paths.data}/tool-output/*`, "allow"],
    [`${input.paths.tmp}/*`, "allow"],
  ]);
  const workerBash = ordered([
    ["*", "allow"],
    ...WORKER_BASH_DENY.map((p): [string, string] => [p, "deny"]),
    ...(input.network ? [] : NETWORK_BASH_DENY.map((p): [string, string] => [p, "deny"])),
  ]);
  const readerBash = ordered([
    ["*", "deny"],
    ...READER_BASH_ALLOW.map((p): [string, string] => [p, "allow"]),
    ...READER_BASH_DENY.map((p): [string, string] => [p, "deny"]),
  ]);
  const webfetch = input.network ? "allow" : "deny";
  return {
    $schema: "https://opencode.ai/config.json",
    share: "disabled",
    autoupdate: false,
    small_model: smallModel,
    instructions: input.instructions,
    agent: {
      "orch-worker": {
        description: "Headless worker executing Orchestrator work orders",
        mode: "primary",
        permission: { edit: "allow", read, external_directory: external, webfetch, task: "deny", doom_loop: "deny", bash: workerBash },
      },
      "orch-reader": {
        description: "Headless read-only worker for Orchestrator research and review jobs",
        mode: "primary",
        permission: { edit: "deny", read, external_directory: external, webfetch, task: "deny", doom_loop: "deny", bash: readerBash },
      },
    },
  };
}

export const OPENCODE_ENV_FLAGS: Record<string, string> = {
  OPENCODE_DISABLE_PROJECT_CONFIG: "1", // required: a repo's opencode.json would otherwise override our deny rules
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_SHARE: "1",
};

export function opencodeEnv(base: Record<string, string>, config: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = { ...base, ...OPENCODE_ENV_FLAGS, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
  for (const k of ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env;
}
