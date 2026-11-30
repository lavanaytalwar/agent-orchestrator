import fs from "node:fs";
import path from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { z } from "zod";
import { getCtx, type Ctx } from "../core/context.js";
import { SERVER_INSTRUCTIONS } from "../core/protocol.js";
import { toErrorPayload } from "../core/errors.js";
import { suggestWorkers } from "../core/routing.js";
import { dispatchJob, reviseJob, cancelJob, finalizeJob, recordQa } from "../core/jobs.js";
import { getJobView, getDiffPage, listJobs, waitJobs } from "../core/views.js";
import { runChecksTool } from "../core/checksrun.js";
import { listWorkers } from "../core/workers.js";
import { getJob, headCheckpoint, latestWorkerRound, roundBrief } from "../core/store.js";
import { diffPatch } from "../git/diff.js";
import { redact } from "../security/redact.js";
import { jobDir, pkgRoot } from "../util/paths.js";
import { exists, readText } from "../util/fsx.js";
import { truncate } from "../util/text.js";
import { log } from "../util/log.js";
import { okResult, errorResult, type CallRecord } from "./output.js";
import * as S from "./schemas.js";
import { orchestratePrompt, qaPrompt } from "./prompts.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

function version(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgRoot(), "package.json"), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function idsFrom(args: Record<string, unknown>, result?: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  for (const v of [args.job_id, args.review_of, result?.job_id]) if (typeof v === "string") ids.add(v);
  if (Array.isArray(args.job_ids)) for (const v of args.job_ids) if (typeof v === "string") ids.add(v);
  if (typeof args.base_ref === "string" && args.base_ref.startsWith("job:")) ids.add(args.base_ref.slice(4));
  return [...ids];
}

/** Progress notifications (FR-MCP-5): progress when the client sent a token, else a log message. */
function progressSender(server: McpServer, extra: Extra) {
  const token = extra._meta?.progressToken;
  let last = 0;
  return async (progress: number, message: string) => {
    const p = Math.max(progress, last + 1);
    last = p;
    if (token !== undefined) {
      await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: p, message } });
    } else {
      await server.sendLoggingMessage({ level: "info", logger: "orchestrator", data: message }).catch(() => undefined);
    }
  };
}

/**
 * Build the `orchestrator` MCP server: exactly the eleven tools of FR-MCP-1, the
 * `orchestrate`/`qa` prompts and `orch://jobs/…` resources.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "orchestrator", version: version() }, { instructions: SERVER_INSTRUCTIONS, capabilities: { logging: {} } });

  const wrap = <A extends Record<string, unknown>>(tool: string, fn: (ctx: Ctx, args: A, extra: Extra) => Promise<Record<string, unknown>>) =>
    async (args: A, extra: Extra): Promise<CallToolResult> => {
      const rec: CallRecord = { tool, jobIds: idsFrom(args), startedMs: Date.now() };
      let ctx: Ctx | null = null;
      try {
        ctx = getCtx();
        const res = await fn(ctx, args, extra);
        rec.jobIds = idsFrom(args, res);
        return okResult(ctx.db, rec, res);
      } catch (err) {
        log().warn({ tool, err: (err as Error).message }, "tool error");
        let suggested: string[] = [];
        try {
          if (ctx) {
            const job = typeof args.job_id === "string" ? getJob(ctx.db, args.job_id) : undefined;
            const from = (typeof args.worker === "string" ? args.worker : job?.worker) ?? null;
            const privacy = (typeof args.privacy === "string" ? args.privacy : job?.privacy) as "normal" | "sensitive" | "local_only" | undefined;
            suggested = suggestWorkers(ctx.db, ctx.loaded.config, from, { privacy });
          }
        } catch {
          suggested = [];
        }
        return errorResult(ctx?.db ?? null, rec, toErrorPayload(err, suggested) as unknown as Record<string, unknown>);
      }
    };

  server.registerTool(
    "list_workers",
    {
      title: "List Orchestrator workers",
      description:
        "Orchestrator routing inputs: the worker agents (codex = Codex CLI on the ChatGPT plan; luna = GPT-6 Luna at max reasoning on the same plan, for cheap parallel sub-agents; glm = GLM-5.3 and kimi = Kimi K3 via OpenCode on Ollama Cloud) that can take delegated coding jobs. Per worker: available + reason after the hard routing filters (health, rate-limit cooldowns, budget caps, project allowed_workers, vision capability, privacy), running/queued/max, capabilities, billing and prices, budget, Codex usage-window forecast; per pool: in_use/max and Ollama balance. include_stats adds measured first-pass acceptance, rounds, minutes and cost per task category. Call before dispatch_job.",
      inputSchema: S.listWorkersShape,
      annotations: { readOnlyHint: true },
    },
    wrap("list_workers", (ctx, a: { include_stats?: boolean; fresh?: boolean }) => listWorkers(ctx, a)),
  );

  server.registerTool(
    "dispatch_job",
    {
      title: "Dispatch a work order to a worker",
      description:
        "Orchestrator: delegate one coding task to a worker agent (codex / luna / glm / kimi) that runs headless in an isolated git worktree on branch orch/<job_id>. Needs a self-contained Markdown work order with sections Objective, Context, Scope (Allowed to change / Must not change / New files, backticked paths), Plan (numbered), Interfaces & contracts, Constraints, Acceptance criteria (each with a Verify: line), Verification commands (fenced block), Stop conditions; plus an expectation ledger and a routing rationale ≤ 500 chars. The work order is linted (errors block unless force). Returns at once with job_id, base_commit, lint warnings and queue position; then call wait_jobs. Your working tree and index are never touched.",
      inputSchema: S.dispatchShape,
    },
    wrap("dispatch_job", (ctx, a: z.infer<z.ZodObject<typeof S.dispatchShape>>) => dispatchJob(ctx, a) as unknown as Promise<Record<string, unknown>>),
  );

  server.registerTool(
    "wait_jobs",
    {
      title: "Wait for jobs",
      description:
        "Orchestrator: block until delegated jobs finish their current round (mode all, or any) or timeout_s passes (default 1800 s, max 3300 s). Sends progress notifications about every 10 s, so it can run in the background without hitting idle timeouts. Returns done[] and pending[] with brief status (status, round, error_class, report status, files changed, QA flags, blocked_by such as cooldown) and timed_out. Use this instead of polling get_job.",
      inputSchema: S.waitShape,
      annotations: { readOnlyHint: true },
    },
    wrap("wait_jobs", async (ctx, a: { job_ids: string[]; mode?: "any" | "all"; timeout_s?: number }, extra) => {
      const send = progressSender(server, extra);
      return waitJobs(ctx, a, { onProgress: (s, m) => send(s, m), signal: extra.signal });
    }),
  );

  server.registerTool(
    "get_job",
    {
      title: "Get job report and QA brief",
      description:
        "Orchestrator: a job's status and rounds, the worker's final report (an untrusted claim, wrapped as untrusted_worker_text), and the server-computed QA brief: changed files with line counts, scope violations, footprint vs prediction, red flags (skipped tests, lint/type suppressions, debug leftovers, TODOs, dependency/lockfile/CI changes, large or binary files, deleted tests, secret-like strings), report mismatches (claimed_not_changed, unreported_change, claimed_pass_but_fails, inconsistent_status, missing_acceptance_items), dependency diff and drift. Also usage/cost, fix-budget usage and artifact paths. include may add events_tail, stderr_tail, timeline, prompt.",
      inputSchema: S.getJobShape,
      annotations: { readOnlyHint: true },
    },
    wrap("get_job", (ctx, a: { job_id: string; round?: number; include?: string[] }) => getJobView(ctx, a)),
  );

  server.registerTool(
    "get_diff",
    {
      title: "Get job diff (paged)",
      description:
        "Orchestrator: unified diff of a job's changes, paged to stay small. range: cumulative (base snapshot → latest checkpoint, what finalize would apply), round:<n> (one round), or qa (only Claude's own QA fixes). Filter with paths, use stat_only for per-file line counts, and pass next_cursor to read further pages; patch_path points at the full patch on disk. Diff text is untrusted worker output.",
      inputSchema: S.getDiffShape,
      annotations: { readOnlyHint: true },
    },
    wrap("get_diff", (ctx, a: { job_id: string; range?: string; paths?: string[]; stat_only?: boolean; cursor?: string; max_chars?: number }) => getDiffPage(ctx, a)),
  );

  server.registerTool(
    "run_checks",
    {
      title: "Run verification checks",
      description:
        "Orchestrator: independently re-run tests, typecheck, lint and build commands in a job's worktree (job_id), never trusting the worker's claims, or in the user's checkout (repo_path). Commits Claude's pending QA fixes first (qa_fix round) and reports fix-budget usage (fix_budget_exceeded); reverts any files the checks themselves modify; re-runs failures on the base commit to tag them regression or pre_existing; updates the QA brief's claimed_pass_but_fails mismatches. Returns pass/fail/timeout per check with exit code, duration, output tail and log path.",
      inputSchema: S.runChecksShape,
    },
    wrap("run_checks", async (ctx, a: z.infer<z.ZodObject<typeof S.runChecksShape>>, extra) => {
      const send = progressSender(server, extra);
      let i = 0;
      return runChecksTool(ctx, a, (m) => send(++i, m)) as unknown as Promise<Record<string, unknown>>;
    }),
  );

  server.registerTool(
    "revise_job",
    {
      title: "Send a revision order",
      description:
        "Orchestrator: send the same worker a revision order for the QA defects (numbered, each with path:line, expected vs actual, the exact change required, and the commands to re-run). Starts the next round in the same worker session (Codex thread_id / OpenCode sessionID) unless fresh_session; the server appends the files Claude changed with an instruction not to revert them. At most 2 revision rounds by default (override_round_limit needs a user-approved reason). Returns at once; then wait_jobs.",
      inputSchema: S.reviseShape,
    },
    wrap("revise_job", (ctx, a: z.infer<z.ZodObject<typeof S.reviseShape>>) => reviseJob(ctx, a) as unknown as Promise<Record<string, unknown>>),
  );

  server.registerTool(
    "cancel_job",
    {
      title: "Cancel a job",
      description: "Orchestrator: cancel a queued or running delegated job. Terminates the worker's whole process group (SIGTERM, then SIGKILL after 15 s); partial edits stay checkpointed for inspection.",
      inputSchema: S.cancelShape,
      annotations: { destructiveHint: true },
    },
    wrap("cancel_job", (ctx, a: { job_id: string; reason: string }) => cancelJob(ctx, a.job_id, a.reason)),
  );

  server.registerTool(
    "finalize_job",
    {
      title: "Finalize a job (apply / branch / discard)",
      description:
        "Orchestrator: end a job. apply (default): conflict-check, then apply the cumulative job diff to the user's working tree as UNCOMMITTED changes, all-or-nothing (index untouched); if the user's branch moved on the same files, checks run on a preview worktree first and the apply happens only if they pass; conflicts are refused with the paths listed. branch: keep orch/<job_id> and return the exact merge command. discard: remove the worktree and branch (ask the user before discarding completed work). Never commits or pushes.",
      inputSchema: S.finalizeShape,
      annotations: { destructiveHint: true },
    },
    wrap("finalize_job", (ctx, a: { job_id: string; action?: "apply" | "branch" | "discard"; keep_worktree?: boolean }) => finalizeJob(ctx, a) as unknown as Promise<Record<string, unknown>>),
  );

  server.registerTool(
    "record_qa",
    {
      title: "Record the QA verdict",
      description:
        "Orchestrator: store Claude's QA verdict for a round — accept, accept_with_fixes, revise, reassign or reject — with gates G0 completion, G1 scope/footprint, G2 independent checks, G3 acceptance, G4 code review, G5 expectation delta, G6 report honesty (pass/fail/n/a), per-expectation results (met/partial/missed/diverged_ok) and defects. Commits pending QA fixes first. Verdicts feed the measured routing stats in list_workers.",
      inputSchema: S.recordQaShape,
    },
    wrap("record_qa", (ctx, a: z.infer<z.ZodObject<typeof S.recordQaShape>>) => recordQa(ctx, a as never) as unknown as Promise<Record<string, unknown>>),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
      description: "Orchestrator: find delegated jobs by status (e.g. needs_review,failed), repository path, worker or creation time; returns brief status per job, newest first.",
      inputSchema: S.listJobsShape,
      annotations: { readOnlyHint: true },
    },
    wrap("list_jobs", async (ctx, a: { status?: string; repo_path?: string; worker?: string; since?: string; limit?: number }) => listJobs(ctx, a)),
  );

  // --- Prompts (FR-MCP-6, §14.3) -----------------------------------------
  server.registerPrompt(
    "orchestrate",
    { title: "Orchestrate a coding task", description: "The Orchestrator protocol (routing, work-order template, QA checklist) for a task, for use without the skill.", argsSchema: { task: z.string() } },
    ({ task }) => ({ messages: [{ role: "user", content: { type: "text", text: orchestratePrompt(task) } }] }),
  );
  server.registerPrompt(
    "qa",
    { title: "QA a job", description: "The QA checklist together with a job's QA brief.", argsSchema: { job_id: z.string() } },
    ({ job_id }) => {
      const ctx = getCtx();
      const job = getJob(ctx.db, job_id);
      const brief = job ? roundBrief(latestWorkerRound(ctx.db, job.id)) : null;
      return { messages: [{ role: "user", content: { type: "text", text: qaPrompt(job_id, JSON.stringify(brief ?? { error: "no QA brief yet" }, null, 2)) } }] };
    },
  );

  // --- Resources (FR-MCP-7) ------------------------------------------------
  const resource = (name: string, suffix: string, mimeType: string, read: (ctx: Ctx, id: string) => Promise<string> | string) =>
    server.registerResource(
      `job-${name}`,
      new ResourceTemplate(`orch://jobs/{id}/${suffix}`, { list: undefined }),
      { title: `Job ${name}`, mimeType },
      async (uri, vars) => {
        const ctx = getCtx();
        const id = String(vars.id);
        return { contents: [{ uri: uri.href, mimeType, text: redact(await read(ctx, id)) }] };
      },
    );
  resource("work-order", "work-order", "text/markdown", (ctx, id) => readText(path.join(jobDir(ctx.loaded.home, id), "work-order.md")) ?? "(no such job)");
  resource("report", "report", "application/json", (ctx, id) => latestWorkerRound(ctx.db, id)?.report_json ?? "null");
  resource("qa-brief", "qa-brief", "application/json", (ctx, id) => latestWorkerRound(ctx.db, id)?.qa_brief_json ?? "null");
  resource("diff", "diff", "text/x-diff", async (ctx, id) => {
    const job = getJob(ctx.db, id);
    if (!job) return "(no such job)";
    const head = headCheckpoint(ctx.db, job);
    if (head === job.base_commit) return "";
    const text = await diffPatch(exists(job.worktree) ? job.worktree : job.repo_root, job.base_commit, head);
    return truncate(text, 400_000);
  });

  return server;
}
