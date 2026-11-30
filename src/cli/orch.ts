import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { getCtx } from "../core/context.js";
import { cancelJob } from "../core/jobs.js";
import { getDiffPage, getJobView, listJobs, waitJobs } from "../core/views.js";
import { listWorkers } from "../core/workers.js";
import { overheadByJob, workerStats } from "../core/stats.js";
import { getRound, latestRound, requireJob } from "../core/store.js";
import { budgetStatus } from "../usage/budget.js";
import { refreshLedger, summarizeLedger, type TokenTotals } from "../usage/codex-ledger.js";
import { gcFinalized } from "../git/gc.js";
import { parseDuration } from "../util/text.js";
import { roundDir } from "../util/paths.js";
import { sleep } from "../util/proc.js";
import { runDoctor, runContractSmoke, confirm } from "./doctor.js";
import { install } from "./install.js";

const out = (s: string): void => {
  process.stdout.write(s.endsWith("\n") ? s : s + "\n");
};
const err = (s: string): void => {
  process.stderr.write(s.endsWith("\n") ? s : s + "\n");
};
const json = (v: unknown): void => out(JSON.stringify(v, null, 2));

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

function table(rows: string[][]): string {
  if (!rows.length) return "";
  const widths = rows[0]!.map((_, i) => Math.min(60, Math.max(...rows.map((r) => (r[i] ?? "").length))));
  return rows.map((r) => r.map((c, i) => pad(c ?? "", widths[i]!)).join("  ").trimEnd()).join("\n");
}

const ICON: Record<string, string> = { ok: "✓", warn: "!", fail: "✗" };

export function buildProgram(): Command {
  const program = new Command();
  program.name("orch").description("Orchestrator: inspect and control delegated coding jobs").version("0.1.0");

  program
    .command("doctor")
    .description("verify binaries, auth, models, OpenCode permissions, git, paths and the Claude Code registration")
    .option("--contract", "also run one tiny real job per profile (uses quota; asks first)")
    .option("--yes", "skip the confirmation for --contract")
    .option("--json", "machine-readable output")
    .action(async (o: { contract?: boolean; yes?: boolean; json?: boolean }) => {
      const items = await runDoctor();
      if (o.json && !o.contract) json(items);
      else {
        for (const i of items) {
          out(`${ICON[i.status]} ${pad(i.name, 30)} ${i.detail}`);
          if (i.fix && i.status !== "ok") out(`  ${" ".repeat(30)} fix: ${i.fix}`);
        }
        const fails = items.filter((i) => i.status === "fail").length;
        const warns = items.filter((i) => i.status === "warn").length;
        out(`\n${fails ? `${fails} failing` : "all required checks pass"}${warns ? `, ${warns} warning(s)` : ""}.`);
      }
      if (o.contract) {
        const go = o.yes || (await confirm("--contract runs one real job per enabled worker (Codex usage window, Ollama credits ≈ $0.01–0.05). Continue?"));
        if (!go) {
          err("contract smoke skipped (re-run with --yes to confirm non-interactively)");
        } else {
          const res = await runContractSmoke((s) => err(s));
          if (o.json) json({ doctor: items, contract: res });
          else for (const r of res) out(`${r.ok ? "✓" : "✗"} contract ${pad(r.worker, 8)} ${r.detail}`);
          if (res.some((r) => !r.ok)) process.exitCode = 1;
        }
      }
      if (items.some((i) => i.status === "fail")) process.exitCode = 1;
    });

  program
    .command("workers")
    .description("worker availability, load, budgets and quota (same data as list_workers)")
    .option("--stats", "include measured stats")
    .option("--fresh", "re-run health checks")
    .action(async (o: { stats?: boolean; fresh?: boolean }) => json(await listWorkers(getCtx(), { include_stats: o.stats, fresh: o.fresh })));

  program
    .command("jobs")
    .description("list jobs")
    .option("--status <s>", "status or comma list")
    .option("--repo <path>", "repository path")
    .option("--worker <w>", "worker id")
    .option("--limit <n>", "max rows", "20")
    .option("--json", "JSON output")
    .action((o: { status?: string; repo?: string; worker?: string; limit: string; json?: boolean }) => {
      const res = listJobs(getCtx(), { status: o.status, repo_path: o.repo ? path.resolve(o.repo) : undefined, worker: o.worker, limit: Number(o.limit) });
      if (o.json) return json(res);
      if (!res.jobs.length) return out("no jobs");
      out(table([["JOB", "STATUS", "WORKER", "RND", "MIN", "FILES", "FLAGS", "TITLE"], ...res.jobs.map((j) => [
        j.job_id, j.status + (j.error_class ? `(${j.error_class})` : ""), j.worker, String(j.round), j.elapsed_min.toFixed(1),
        j.files_changed === undefined ? "-" : String(j.files_changed), (j.flags ?? []).join(","), j.title,
      ])]));
    });

  program
    .command("show <id>")
    .description("job, rounds, report and QA brief")
    .option("--round <n>", "round number")
    .action(async (id: string, o: { round?: string }) => json(await getJobView(getCtx(), { job_id: id, round: o.round ? Number(o.round) : undefined, include: ["report", "qa_brief", "timeline"] })));

  program
    .command("logs <id>")
    .description("normalized worker events (or raw JSONL with --raw)")
    .option("-f, --follow", "follow until the round finishes")
    .option("--raw", "raw events.jsonl")
    .option("--round <n>", "round number (default: latest)")
    .action(async (id: string, o: { follow?: boolean; raw?: boolean; round?: string }) => {
      const ctx = getCtx();
      const job = requireJob(ctx.db, id);
      const n = o.round ? Number(o.round) : latestRound(ctx.db, job.id)?.n ?? 1;
      const active = () => ["queued", "preparing", "running", "collecting"].includes(getRound(ctx.db, job.id, n)?.status ?? "");
      if (o.raw) {
        const file = path.join(roundDir(ctx.loaded.home, job.id, n), "events.jsonl");
        let pos = 0;
        for (;;) {
          if (fs.existsSync(file)) {
            const st = fs.statSync(file);
            if (st.size > pos) {
              const fd = fs.openSync(file, "r");
              const buf = Buffer.alloc(st.size - pos);
              fs.readSync(fd, buf, 0, buf.length, pos);
              fs.closeSync(fd);
              process.stdout.write(buf);
              pos = st.size;
            }
          }
          if (!o.follow || !active()) break;
          await sleep(1000);
        }
        return;
      }
      let seq = 0;
      for (;;) {
        const rows = ctx.db.all<{ seq: number; ts: string; summary: string }>("SELECT seq, ts, summary FROM events WHERE job_id = ? AND n = ? AND seq > ? ORDER BY seq", [job.id, n, seq]);
        for (const r of rows) {
          out(`${r.ts.slice(11, 19)} ${r.summary}`);
          seq = r.seq;
        }
        if (!o.follow || (!active() && !rows.length)) break;
        await sleep(1000);
      }
    });

  program
    .command("diff <id>")
    .description("print a job's diff")
    .option("--round <n>", "one round")
    .option("--qa", "only Claude's QA fixes")
    .option("--stat", "per-file counts only")
    .action(async (id: string, o: { round?: string; qa?: boolean; stat?: boolean }) => {
      const range = o.qa ? "qa" : o.round ? `round:${o.round}` : "cumulative";
      const res = (await getDiffPage(getCtx(), { job_id: id, range, stat_only: true })) as { stat: { files: { path: string; added: number; deleted: number }[] }; patch_path?: string };
      if (o.stat) {
        for (const f of res.stat.files) out(`${pad(`+${f.added} -${f.deleted}`, 14)} ${f.path}`);
        return;
      }
      if (res.patch_path && fs.existsSync(res.patch_path)) process.stdout.write(fs.readFileSync(res.patch_path));
    });

  program
    .command("wait <ids...>")
    .description("block until the jobs finish their current round (Claude can run this as a background command)")
    .option("--any", "return when any job finishes")
    .option("--timeout <s>", "seconds", "3300")
    .action(async (ids: string[], o: { any?: boolean; timeout: string }) => {
      const res = await waitJobs(getCtx(), { job_ids: ids, mode: o.any ? "any" : "all", timeout_s: Number(o.timeout) }, { onProgress: (_s, m) => err(m) });
      json(res);
      if (res.timed_out) process.exitCode = 2;
    });

  program
    .command("cancel <id>")
    .description("cancel a job (terminates the worker process group)")
    .option("--reason <r>", "reason", "cancelled from the CLI")
    .action(async (id: string, o: { reason: string }) => json(await cancelJob(getCtx(), id, o.reason)));

  program
    .command("stats")
    .description("per worker and category: acceptance, rounds, time, spend; orchestration overhead per job")
    .option("--since <d>", "window, e.g. 30d", "30d")
    .option("--json", "JSON output")
    .action((o: { since: string; json?: boolean }) => {
      const ctx = getCtx();
      const since = new Date(Date.now() - parseDuration(o.since)).toISOString();
      const stats = workerStats(ctx.db, since);
      const overhead = overheadByJob(ctx.db, since);
      const spend = Object.keys(ctx.loaded.config.budgets).map((p) => budgetStatus(ctx.db, ctx.loaded.config, p));
      if (o.json) return json({ since, stats, overhead, spend });
      const rows: string[][] = [["WORKER", "CATEGORY", "JOBS", "1ST-PASS", "ROUNDS", "MIN", "COST $", "FIX LINES"]];
      for (const [w, cats] of Object.entries(stats)) {
        for (const [c, s] of Object.entries(cats)) {
          rows.push([w, c, String(s.jobs), s.first_pass_acceptance === null ? "-" : `${Math.round(s.first_pass_acceptance * 100)}%`, String(s.avg_rounds), String(s.avg_minutes), s.avg_cost_usd.toFixed(4), String(s.avg_fix_lines)]);
        }
      }
      out(rows.length > 1 ? table(rows) : "no QA verdicts recorded yet");
      out("");
      out("Orchestration overhead (Claude-side tool calls and approximate result tokens vs worker tokens):");
      out(overhead.length ? table([["JOB", "CALLS", "≈CLAUDE TOK", "WORKER TOK"], ...overhead.map((r) => [r.job_id, String(r.tool_calls), String(r.approx_tokens), String(r.worker_tokens)])]) : "no tool calls recorded");
      for (const s of spend) if (s) out(`\n${s.pool}: $${s.spent_usd.toFixed(4)} of $${s.monthly_usd} this month (${Math.round(s.pct * 100)}%, ${s.state})`);
    });

  program
    .command("codex-usage")
    .description("tokens spent on the Codex subscription (all Codex sessions on this machine), tracked in codex-usage.json")
    .option("--since <d>", "window, e.g. 7d, 30d; or 'all'", "all")
    .option("--days <n>", "daily rows to print", "14")
    .option("--json", "JSON output")
    .action(async (o: { since: string; days: string; json?: boolean }) => {
      const ctx = getCtx();
      const sessions = await refreshLedger(ctx.loaded.paths.home, { orchWorktrees: ctx.loaded.paths.worktrees });
      let since: string | undefined;
      if (o.since !== "all") {
        const d = new Date(Date.now() - parseDuration(o.since));
        since = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      }
      const s = summarizeLedger(sessions, since);
      if (o.json) return json(s);
      const fmt = (n: number) => n.toLocaleString("en-US");
      const row = (label: string, t: TokenTotals, extra = "") => [label, fmt(t.total), fmt(t.input), fmt(t.cached), fmt(t.input - t.cached), fmt(t.output), fmt(t.reasoning), extra];
      const head = ["", "TOTAL", "INPUT", "CACHED", "UNCACHED", "OUTPUT", "REASONING", ""];
      out(`Codex tokens ${since ? `since ${since}` : "all time"}: ${fmt(s.totals.total)} across ${s.sessions} session(s)\n`);
      out(table([head, row("all", s.totals), ...Object.entries(s.by_source).map(([k, t]) => row(k, t, `${t.sessions} sessions`)), ...Object.entries(s.by_model).map(([k, t]) => row(k, t))]));
      const days = Object.entries(s.by_day).slice(-Number(o.days));
      if (days.length) out("\n" + table([["DAY", "TOTAL", "INPUT", "CACHED", "UNCACHED", "OUTPUT", "REASONING"], ...days.map(([d, t]) => row(d, t).slice(0, 7))]));
      const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const costRow = (label: string, t: TokenTotals) => [label, fmt(t.total), usd(t.api_usd), t.unpriced ? `${fmt(t.unpriced)} tok unpriced` : ""];
      out("\nAPI cost equivalent: what this usage would cost at OpenAI standard API list prices (you pay the flat plan instead):");
      out(table([
        ["", "TOKENS", "API COST", ""],
        costRow("all", s.totals),
        ...Object.entries(s.by_source).map(([k, t]) => costRow(k, t)),
        ...Object.entries(s.by_model).map(([k, t]) => costRow(k, t)),
        ...days.map(([d, t]) => costRow(d, t)),
      ]));
      const rl = s.latest_rate_limits;
      if (rl) {
        const w = (x: typeof rl.primary, name: string) =>
          x ? `${name} ${x.used_percent}% used${x.resets_at ? `, resets ${new Date(x.resets_at * 1000).toLocaleString()}` : ""}` : null;
        out(`\nPlan: ${rl.plan_type ?? "?"} — ${[w(rl.primary, "5h window"), w(rl.secondary, "weekly window")].filter(Boolean).join("; ")} (as of ${rl.ts ? new Date(rl.ts).toLocaleString() : "?"})`);
      }
    });

  program
    .command("gc")
    .description("remove finalized worktrees, branches and artifacts older than N days")
    .option("--older-than <d>", "age, e.g. 14d")
    .option("--dry-run", "only list")
    .action(async (o: { olderThan?: string; dryRun?: boolean }) => {
      const ctx = getCtx();
      const ms = o.olderThan ? parseDuration(o.olderThan) : ctx.loaded.config.gc.finalized_older_than_days * 86400e3;
      const res = await gcFinalized(ctx.db, ctx.loaded.home, ms, !!o.dryRun);
      json({ dry_run: !!o.dryRun, removed: res });
    });

  program
    .command("install")
    .description("Claude Code setup: register the MCP server (user scope), link the skill, allow worktree access")
    .option("--mcp", "only register the MCP server")
    .option("--skill", "only link the skill")
    .option("--settings", "only add the worktree root to additionalDirectories")
    .option("--dry-run", "print what would change")
    .action(async (o: { mcp?: boolean; skill?: boolean; settings?: boolean; dryRun?: boolean }) => {
      for (const line of await install(o)) out(line);
    });

  return program;
}
