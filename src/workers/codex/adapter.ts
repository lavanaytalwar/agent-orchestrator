import fs from "node:fs";
import path from "node:path";
import type { WorkerProfile } from "../../core/config.js";
import type { ClassifiedError, ExitInfo, Health, HealthCheck, Invocation, ParseState, PreflightOptions, RoundContext, WorkerAdapter } from "../adapter.js";
import { parseCodexLine } from "./events.js";
import { classifyCodexError } from "./errors.js";
import { latestRolloutFile, readQuota } from "./quota.js";
import { extractJsonFromText, validateReport, type ReportResult } from "../../workorder/report.js";
import { run } from "../../util/proc.js";
import { ensureDir } from "../../util/fsx.js";

function codexEnv(ctx: RoundContext): Record<string, string> {
  const env = { ...ctx.baseEnv };
  if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  return env;
}

/** Flags shared by `exec` and `exec … resume` (everything except --cd/--sandbox). */
function commonFlags(ctx: RoundContext, finalFile: string, images: string[]): string[] {
  const f: string[] = ["--json"];
  if (ctx.profile.ignore_user_config) f.push("--ignore-user-config");
  f.push(
    "-c", 'approval_policy="never"',
    "-c", `sandbox_workspace_write.network_access=${ctx.network ? "true" : "false"}`,
    "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
    "--model", ctx.model,
  );
  const effort = ctx.effort ?? ctx.profile.effort;
  if (effort) f.push("-c", `model_reasoning_effort="${effort}"`);
  f.push("--output-schema", path.join(ctx.jobDir, "report.schema.json"), "--output-last-message", finalFile);
  for (const img of images) f.push(`--image=${img}`);
  return f;
}

/**
 * Codex adapter (§10.3). Initial round: `codex exec … < prompt.md`. Revision:
 * `codex exec --cd … --sandbox … resume <flags> <thread_id> - < prompt.md`.
 */
export const codexAdapter: WorkerAdapter = {
  harness: "codex",

  buildInvocation(ctx: RoundContext): Invocation {
    const sandbox = ctx.mode === "implement" ? "workspace-write" : "read-only";
    const head = ["exec", "--cd", ctx.worktree, "--sandbox", sandbox];
    const argv = ctx.sessionId
      ? [...head, "resume", ...commonFlags(ctx, ctx.finalFile, ctx.images), ctx.sessionId, "-"]
      : [...head, ...commonFlags(ctx, ctx.finalFile, ctx.images)];
    return { bin: ctx.bin, argv, env: codexEnv(ctx), stdinFile: ctx.promptFile, cwd: ctx.worktree };
  },

  buildRepairInvocation(ctx: RoundContext, _errors: string[]): Invocation {
    if (!ctx.sessionId) throw new Error("repair needs a session id");
    const sandbox = ctx.mode === "implement" ? "workspace-write" : "read-only";
    const argv = ["exec", "--cd", ctx.worktree, "--sandbox", sandbox, "resume", ...commonFlags(ctx, ctx.finalFile, []), ctx.sessionId, "-"];
    return { bin: ctx.bin, argv, env: codexEnv(ctx), stdinFile: ctx.promptFile, cwd: ctx.worktree };
  },

  parseLine: parseCodexLine,

  /** final.json (schema-enforced) → last agent_message → fenced-JSON search. */
  extractReport(state: ParseState, finalFile: string): ReportResult {
    let text: string | null = null;
    let source: ReportResult["source"] = "final_json";
    try {
      const t = fs.readFileSync(finalFile, "utf8");
      if (t.trim()) text = t;
    } catch {
      text = null;
    }
    if (text === null) {
      const last = [...state.messages].reverse().find((m) => m.trim());
      if (!last) return { errors: ["no final report: final.json is missing and the worker sent no message"] };
      text = last;
      source = "last_message";
    }
    const parsed = extractJsonFromText(text);
    if (parsed.error) return { errors: [parsed.error], source };
    if (parsed.how === "fenced" && source === "last_message") source = "fenced_json";
    const v = validateReport(parsed.value);
    return v.report ? { report: v.report, raw: parsed.value, errors: [], source } : { raw: parsed.value, errors: v.errors, source };
  },

  classifyError(state: ParseState, exit: ExitInfo, stderrTail: string, patterns?: Record<string, string>): ClassifiedError | null {
    return classifyCodexError(state, exit, stderrTail, patterns);
  },

  async preflight(profile: WorkerProfile, bin: string | null, opts: PreflightOptions): Promise<Health> {
    const checks: HealthCheck[] = [];
    const warnings: string[] = [];
    const facts: Record<string, unknown> = {};
    const now = new Date().toISOString();
    if (!bin) {
      checks.push({
        name: "binary", ok: false, detail: "codex binary not found",
        fix: "npm install -g @openai/codex@0.172.0, or set workers.codex.binary to the absolute path",
      });
      return { ok: false, checks, warnings, checked_at: now };
    }
    // The three probes are independent: run them at once (list_workers latency).
    const [ver, login, models] = await Promise.all([
      run(bin, ["--version"], { env: opts.env, timeoutMs: 20_000 }),
      run(bin, ["login", "status"], { env: opts.env, timeoutMs: 20_000 }),
      opts.quick ? Promise.resolve(null) : run(bin, ["debug", "models"], { env: opts.env, timeoutMs: 30_000 }),
    ]);
    const version = /(\d+\.\d+\.\d+[\w.-]*)/.exec(ver.stdout)?.[1] ?? ver.stdout.trim();
    checks.push({
      name: "binary", ok: ver.code === 0, detail: ver.code === 0 ? `${bin} (codex-cli ${version})` : `codex --version failed: ${ver.stderr.trim()}`,
      fix: ver.code === 0 ? undefined : "Reinstall the Codex CLI",
    });
    if (ver.code !== 0) return { ok: false, binary: bin, checks, warnings, checked_at: now };

    const loginText = `${login.stdout}\n${login.stderr}`.trim();
    const loggedIn = login.code === 0 && /logged in/i.test(loginText) && !/not logged in/i.test(loginText);
    checks.push({ name: "auth", ok: loggedIn, detail: loginText.split("\n")[0] ?? "", fix: loggedIn ? undefined : "Run `codex login`" });

    if (models) {
      if (models.code === 0) {
        try {
          const catalog = JSON.parse(models.stdout) as { models?: { slug: string; supported_reasoning_levels?: { effort: string }[] }[] };
          const list = catalog.models ?? [];
          const m = list.find((x) => x.slug === profile.model);
          facts.models = list.map((x) => x.slug);
          if (!m) {
            checks.push({
              name: "model", ok: false, detail: `model "${profile.model}" is not available for the logged-in account`,
              fix: `Set workers.${profile.id}.model to one of: ${list.map((x) => x.slug).join(", ")}`,
            });
          } else {
            const levels = (m.supported_reasoning_levels ?? []).map((l) => l.effort);
            const configured = [profile.effort, ...Object.values(profile.effort_by_tier ?? {})].filter((e): e is string => !!e);
            const bad = levels.length ? [...new Set(configured.filter((e) => !levels.includes(e)))] : [];
            const effortOk = bad.length === 0;
            const tiers = profile.effort_by_tier ? `, by tier ${Object.entries(profile.effort_by_tier).map(([t, e]) => `${t}=${e}`).join(" ")}` : "";
            checks.push({
              name: "model", ok: effortOk,
              detail: effortOk ? `${profile.model} (effort ${profile.effort ?? "default"}${tiers})` : `effort ${bad.map((e) => `"${e}"`).join(", ")} not supported by ${profile.model}`,
              fix: effortOk ? undefined : `Set workers.${profile.id}.effort / effort_by_tier to levels among: ${levels.join(", ")}`,
            });
          }
        } catch {
          checks.push({ name: "model", ok: true, warn: true, detail: "could not parse `codex debug models`; model not verified" });
        }
      } else {
        checks.push({ name: "model", ok: true, warn: true, detail: "`codex debug models` failed; model not verified" });
      }
      const rollout = latestRolloutFile();
      const q = rollout ? readQuota(rollout) : null;
      if (q?.plan_type) {
        facts.plan_type = q.plan_type;
        if (q.plan_type === "free") warnings.push('Codex plan_type is "free": paid-only models (e.g. the Sol models) are refused.');
      }
    }
    const ok = checks.every((c) => c.ok);
    return { ok, binary: bin, version, checks, warnings, checked_at: now, facts };
  },
};

export function ensureRoundDirs(roundDir: string): void {
  ensureDir(roundDir);
}
