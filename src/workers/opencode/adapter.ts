import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerProfile } from "../../core/config.js";
import type { ClassifiedError, ExitInfo, Health, HealthCheck, Invocation, ParseState, PreflightOptions, RoundContext, WorkerAdapter } from "../adapter.js";
import { parseOpencodeLine } from "./events.js";
import { classifyOpencodeError } from "./errors.js";
import { buildOpencodeConfig, defaultOpencodePaths, opencodeEnv, parseDebugPaths, type OpencodePaths } from "./config.js";
import { checkEffectivePermissions, type PermissionRule } from "./permissions.js";
import { extractJsonFromText, repairMessage, validateReport, type ReportResult } from "../../workorder/report.js";
import { run } from "../../util/proc.js";

const INLINE_PROMPT_LIMIT = 100 * 1024;

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function invocation(ctx: RoundContext, message: string, files: string[], sessionId: string | null | undefined): Invocation {
  const config = buildOpencodeConfig({
    model: ctx.model,
    network: ctx.network,
    instructions: ctx.instructions ?? [],
    paths: ctx.opencodePaths ?? defaultOpencodePaths(),
  });
  const agent = ctx.mode === "implement" ? "orch-worker" : "orch-reader";
  // The message goes first: --file is an array option and would swallow a trailing positional.
  const argv = ["run", message, "--format", "json", "--dir", ctx.worktree, "--model", ctx.model, "--agent", agent, "--title", `orch:${ctx.jobId}:r${ctx.round}`];
  const variant = ctx.variant ?? ctx.profile.variant;
  if (variant) argv.push("--variant", variant);
  if (sessionId) argv.push("--session", sessionId);
  for (const f of files) argv.push("--file", f);
  return { bin: ctx.bin, argv, env: opencodeEnv(ctx.baseEnv, config), cwd: ctx.worktree };
}

/** OpenCode adapter for glm / kimi (§10.4). */
export const opencodeAdapter: WorkerAdapter = {
  harness: "opencode",

  buildInvocation(ctx: RoundContext): Invocation {
    const files: string[] = [];
    let message = ctx.promptText;
    if (Buffer.byteLength(ctx.promptText, "utf8") > INLINE_PROMPT_LIMIT) {
      message = "Execute the attached work order exactly.";
      files.push(ctx.promptFile);
    }
    files.push(...ctx.images);
    return invocation(ctx, message, files, ctx.sessionId);
  },

  buildRepairInvocation(ctx: RoundContext, errors: string[]): Invocation {
    return invocation(ctx, repairMessage(errors), [], ctx.sessionId);
  },

  parseLine: parseOpencodeLine,

  /** Join the text parts of the final step, take the last fenced json block, validate (§10.4). */
  extractReport(state: ParseState, _finalFile: string): ReportResult {
    const stepsWithText = state.steps.filter((s) => s.some((t) => t.trim()));
    if (!stepsWithText.length) return { errors: ["the worker produced no final message"] };
    const finalText = stepsWithText[stepsWithText.length - 1]!.join("\n");
    let parsed = extractJsonFromText(finalText);
    if (parsed.error) {
      const all = state.messages.join("\n");
      const again = extractJsonFromText(all);
      if (!again.error) parsed = again;
    }
    if (parsed.error) return { errors: [parsed.error], source: "fenced_json" };
    const v = validateReport(parsed.value);
    return v.report ? { report: v.report, raw: parsed.value, errors: [], source: "fenced_json" } : { raw: parsed.value, errors: v.errors, source: "fenced_json" };
  },

  classifyError(state: ParseState, exit: ExitInfo, stderrTail: string, patterns?: Record<string, string>): ClassifiedError | null {
    return classifyOpencodeError(state, exit, stderrTail, patterns);
  },

  async preflight(profile: WorkerProfile, bin: string | null, opts: PreflightOptions): Promise<Health> {
    const checks: HealthCheck[] = [];
    const warnings: string[] = [];
    const facts: Record<string, unknown> = {};
    const now = new Date().toISOString();
    if (!bin) {
      checks.push({
        name: "binary", ok: false, detail: "opencode binary not found",
        fix: "Install OpenCode 1.18+ (curl -fsSL https://opencode.ai/install | bash), or set workers.<id>.binary",
      });
      return { ok: false, checks, warnings, checked_at: now };
    }
    const env = { ...opts.env, OPENCODE_DISABLE_AUTOUPDATE: "1" };
    const provider = profile.model.includes("/") ? profile.model.split("/")[0]! : "";
    // version and auth are independent (list_workers latency): run them at once.
    const [ver, auth] = await Promise.all([run(bin, ["--version"], { env, timeoutMs: 30_000 }), run(bin, ["auth", "list"], { env, timeoutMs: 30_000 })]);
    const version = /(\d+\.\d+\.\d+[\w.-]*)/.exec(ver.stdout)?.[1] ?? ver.stdout.trim();
    checks.push({
      name: "binary", ok: ver.code === 0, detail: ver.code === 0 ? `${bin} (opencode ${version})` : `opencode --version failed: ${ver.stderr.trim()}`,
      fix: ver.code === 0 ? undefined : "Reinstall OpenCode",
    });
    if (ver.code !== 0) return { ok: false, binary: bin, checks, warnings, checked_at: now };

    const authText = stripAnsi(`${auth.stdout}\n${auth.stderr}`).toLowerCase().replace(/\s+/g, " ");
    const providerName = provider.replace(/-/g, " ");
    const hasAuth = auth.code === 0 && (authText.includes(providerName) || authText.includes(provider));
    checks.push({
      name: "auth", ok: hasAuth,
      detail: hasAuth ? `credential for ${provider} present` : `no ${provider} credential in \`opencode auth list\``,
      fix: hasAuth ? undefined : `Run \`opencode auth login\` and add the ${provider} credential`,
    });
    // Without a credential the worker cannot run anyway: skip the slow model/permission probes so
    // a failing check stays cheap to repeat (a fixed login then shows up on the next list_workers).
    if (!hasAuth) return { ok: false, binary: bin, version, checks, warnings, checked_at: now, facts };

    if (!opts.quick) {
      // The model listing and the two permission probes are independent: run them concurrently
      // (≈0.9 s instead of ≈2.2 s per profile). The listing is shared by profiles on one provider.
      const probeAgent = async (agent: "orch-worker" | "orch-reader", paths: OpencodePaths): Promise<HealthCheck> => {
        const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ocprobe-"));
        try {
          const cfg = buildOpencodeConfig({ model: profile.model, network: false, instructions: [], paths });
          const res = await run(bin, ["debug", "agent", agent], { cwd: probeDir, env: opencodeEnv(env, cfg), timeoutMs: 60_000 });
          let rules: PermissionRule[] | null = null;
          try {
            rules = (JSON.parse(res.stdout) as { permission?: PermissionRule[] }).permission ?? null;
          } catch {
            rules = null;
          }
          if (!rules) {
            return { name: `permissions:${agent}`, ok: false, detail: `could not read \`opencode debug agent ${agent}\`: ${res.stderr.trim().slice(0, 200)}`, fix: "Check the OpenCode version (config schema V1 expected)" };
          }
          const pc = checkEffectivePermissions(rules, agent, false);
          return {
            name: `permissions:${agent}`, ok: pc.ok,
            detail: pc.ok ? `${rules.length} effective rules; no reachable ask; required denies present` : pc.problems.join("; "),
            fix: pc.ok ? undefined : "OpenCode's permission schema may have changed; update src/workers/opencode/config.ts",
          };
        } finally {
          fs.rmSync(probeDir, { recursive: true, force: true });
        }
      };
      const [models, permChecks] = await Promise.all([
        listModels(bin, provider, env),
        opencodePaths(bin, env).then(async (paths) => {
          facts.paths = paths;
          return Promise.all([probeAgent("orch-worker", paths), probeAgent("orch-reader", paths)]);
        }),
      ]);
      const listed = models.stdout.split("\n").map((x) => x.trim()).filter(Boolean);
      const has = listed.includes(profile.model);
      checks.push({
        name: "model", ok: has,
        detail: has ? `${profile.model} listed` : `${profile.model} is not listed by \`opencode models ${provider}\``,
        fix: has ? undefined : `Fix workers.${profile.id}.model (a misspelled model only fails with UnknownError at run time)`,
      });
      checks.push(...permChecks);
    }
    const ok = checks.every((c) => c.ok);
    return { ok, binary: bin, version, checks, warnings, checked_at: now, facts };
  },
};

/** `opencode models <provider>` (a network call), shared for a few seconds by profiles on one provider. */
const modelsCache = new Map<string, { at: number; result: Promise<{ code: number | null; stdout: string }> }>();
function listModels(bin: string, provider: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  const key = `${bin}|${provider}`;
  const hit = modelsCache.get(key);
  if (hit && Date.now() - hit.at < 15_000) return hit.result;
  const result = run(bin, ["models", provider], { env, timeoutMs: 60_000 });
  modelsCache.set(key, { at: Date.now(), result });
  return result;
}

let pathsCache: OpencodePaths | undefined;
/** Data and tmp dirs from `opencode debug paths`, with XDG/os defaults as the fallback. */
export async function opencodePaths(bin: string, env: Record<string, string>): Promise<OpencodePaths> {
  if (pathsCache) return pathsCache;
  const def = defaultOpencodePaths();
  const res = await run(bin, ["debug", "paths"], { env, timeoutMs: 30_000 });
  if (res.code === 0) {
    const p = parseDebugPaths(res.stdout);
    pathsCache = { data: p.data ?? def.data, tmp: p.tmp ?? def.tmp };
    return pathsCache;
  }
  return def;
}
