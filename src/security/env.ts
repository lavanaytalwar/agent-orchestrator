/**
 * Environment allowlist for worker, check and setup processes (§10.2, FR-EXE-7, NFR-SEC-1).
 * Everything not listed is dropped. Credentials are never passed through, even when a
 * project's env_passthrough asks for them.
 */
const ALLOW_EXACT = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "TZ"]);
const ALLOW_PREFIX = ["LC_"];

const DENY_EXACT = new Set([
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OLLAMA_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN",
  "SSH_AUTH_SOCK", "SSH_AGENT_PID", "GIT_ASKPASS", "SSH_ASKPASS", "CLAUDE_CODE_OAUTH_TOKEN",
]);
const DENY_PREFIX = ["AWS_", "ANTHROPIC_", "AZURE_", "GOOGLE_APPLICATION_CREDENTIALS"];

export function isDeniedEnv(name: string): boolean {
  return DENY_EXACT.has(name) || DENY_PREFIX.some((p) => name.startsWith(p));
}

/** Git defanged for worker processes: no prompts, no SSH, no credential helpers (§10.2). */
export const DEFANGED_GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "false",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "credential.helper",
  GIT_CONFIG_VALUE_0: "",
};

export interface EnvOptions {
  /** Adapter-specific variables (e.g. OPENCODE_*, CODEX_HOME). */
  extra?: Record<string, string>;
  /** Project env_passthrough names. Denied credentials are skipped. */
  passthrough?: string[];
  /** Source environment (default process.env). */
  source?: NodeJS.ProcessEnv;
  /** Whether to add the defanged-git variables (default true). */
  defangGit?: boolean;
}

export interface BuiltEnv {
  env: Record<string, string>;
  /** Passthrough names refused because they look like credentials. */
  refused: string[];
}

export function buildEnv(opts: EnvOptions = {}): BuiltEnv {
  const src = opts.source ?? process.env;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    if (ALLOW_EXACT.has(k) || ALLOW_PREFIX.some((p) => k.startsWith(p))) env[k] = v;
  }
  env.TERM = "dumb";
  env.NO_COLOR = "1";
  const refused: string[] = [];
  for (const name of opts.passthrough ?? []) {
    if (isDeniedEnv(name)) {
      refused.push(name);
      continue;
    }
    const v = src[name];
    if (v !== undefined) env[name] = v;
  }
  if (opts.defangGit ?? true) Object.assign(env, DEFANGED_GIT_ENV);
  if (opts.extra) Object.assign(env, opts.extra);
  if (!env.PATH) env.PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  return { env, refused };
}

/** Environment for the orchestrator's own git invocations against a repo. */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) {
    delete env[k];
  }
  env.GIT_OPTIONAL_LOCKS = "0"; // never rewrite the user's index during status (AC-12)
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  env.LANG = "C";
  return { ...env, ...extra };
}
