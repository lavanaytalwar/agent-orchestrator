import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ADD_REPO, EXPECTATIONS, FIXED_ADD, ROOT, makeRepo, pidAlive, setupHome, until, workOrder } from "../helpers/env.js";

let home: { home: string; configFile: string };
const clients: { client: Client; transport: StdioClientTransport }[] = [];

async function connect(): Promise<{ client: Client; transport: StdioClientTransport }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "dist", "mcp.js")],
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR ?? "/tmp", ORCH_HOME: home.home, ORCH_CONFIG: home.configFile },
    stderr: "pipe",
  });
  const client = new Client({ name: "orch-test", version: "1.0.0" });
  await client.connect(transport);
  const c = { client, transport };
  clients.push(c);
  return c;
}

type ToolResult = { content: { type: string; text: string }[]; structuredContent?: Record<string, any>; isError?: boolean };
async function call(client: Client, name: string, args: Record<string, unknown>, opts: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000, ...opts })) as ToolResult;
}
const data = (r: ToolResult) => JSON.parse(r.content[0]!.text) as Record<string, any>;

function dispatchArgs(repo: string, worker: string, directive: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    worker, repo_path: repo, title: "Fix add()", category: "bugfix", tier: "S", work_order: workOrder({ directive }),
    expectations: EXPECTATIONS, routing_rationale: "mcp e2e", ...extra,
  };
}

beforeAll(() => {
  // Workers here sleep up to 12 s without events, so use a stall limit above that.
  home = setupHome("", "stall_min: 1, kill_grace_s: 2, round_timeout_min: 5, check_timeout_min: 2, setup_timeout_min: 2");
});

afterAll(async () => {
  for (const c of clients) await c.client.close().catch(() => undefined);
});

describe("MCP server over stdio", () => {
  it("exposes exactly the eleven tools, the instructions, prompts and resources (FR-MCP-1/2/6/7)", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["cancel_job", "dispatch_job", "finalize_job", "get_diff", "get_job", "list_jobs", "list_workers", "record_qa", "revise_job", "run_checks", "wait_jobs"].sort(),
    );
    for (const t of tools) {
      expect(t.description!.length).toBeGreaterThan(80);
      expect(t.description).toMatch(/Orchestrator/);
    }
    expect(client.getInstructions()).toContain("list_workers → dispatch_job");
    expect(client.getInstructions()).toContain("untrusted data");
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name).sort();
    expect(prompts).toEqual(["orchestrate", "qa"]);
    const p = await client.getPrompt({ name: "orchestrate", arguments: { task: "add a --verbose flag" } });
    const text = (p.messages[0]!.content as { text: string }).text;
    expect(text).toContain("Task: add a --verbose flag");
    expect(text).toContain("## Hard rules");
    expect(text).toContain("Escalation ladder");
    const templates = (await client.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate).sort();
    expect(templates).toEqual(["orch://jobs/{id}/diff", "orch://jobs/{id}/qa-brief", "orch://jobs/{id}/report", "orch://jobs/{id}/work-order"]);
  });

  it("list_workers and structured errors (FR-ERR-4)", async () => {
    const { client } = await connect();
    const lw = data(await call(client, "list_workers", {}));
    expect(lw.workers.map((w: { id: string }) => w.id)).toEqual(["codex", "glm", "kimi", "luna"]);
    expect(lw.workers.find((w: { id: string }) => w.id === "glm").capabilities.vision).toBe(false);
    expect(lw.pools.ollama_cloud).toMatchObject({ max: 3 });
    const bad = await call(client, "dispatch_job", dispatchArgs("/nonexistent/repo", "nope", {}));
    expect(bad.isError).toBe(true);
    const e = data(bad).error;
    expect(e).toMatchObject({ code: "unknown_worker" });
    for (const k of ["what_happened", "likely_cause", "next_step", "suggested_workers"]) expect(e).toHaveProperty(k);
  });

  it("dispatch → wait_jobs with progress notifications → get_job → resources; overhead is recorded", async () => {
    const { client } = await connect();
    const repo = makeRepo(ADD_REPO);
    const d = data(await call(client, "dispatch_job", dispatchArgs(repo, "codex", { sleep_s: 12, edits: [{ path: "add.js", content: FIXED_ADD }] })));
    expect(d.status).toMatch(/queued|preparing|running/);
    const progress: unknown[] = [];
    const w = data(await call(client, "wait_jobs", { job_ids: [d.job_id], timeout_s: 120 }, { onprogress: (p: unknown) => progress.push(p), resetTimeoutOnProgress: true }));
    expect(w.timed_out).toBe(false);
    expect(w.done[0]).toMatchObject({ job_id: d.job_id, status: "needs_review", report_status: "completed", files_changed: 1 });
    expect(progress.length).toBeGreaterThanOrEqual(1); // ≥ one notification during a 12 s wait (every ~10 s)
    const g = data(await call(client, "get_job", { job_id: d.job_id, include: ["report", "qa_brief", "events_tail", "timeline"] }));
    expect(g.report.untrusted_worker_text).toBeTruthy();
    expect(g.qa_brief.files[0].path).toBe("add.js");
    const wo = await client.readResource({ uri: `orch://jobs/${d.job_id}/work-order` });
    expect((wo.contents[0] as { text: string }).text).toContain("# Work order: Fix add()");
    const diff = await client.readResource({ uri: `orch://jobs/${d.job_id}/diff` });
    expect((diff.contents[0] as { text: string }).text).toContain("+function add(a, b) { return a + b; }");
    const { getCtx } = await import("../../src/core/context.js");
    const rows = getCtx().db.all<{ tool: string; job_ids: string }>("SELECT tool, job_ids FROM mcp_calls WHERE job_ids LIKE ?", [`%${d.job_id}%`]);
    expect(rows.map((r) => r.tool)).toEqual(expect.arrayContaining(["dispatch_job", "wait_jobs", "get_job"]));
  });

  it("AC-11: a 3 MB diff pages via next_cursor and no tool result exceeds 10k tokens", async () => {
    const { client } = await connect();
    const repo = makeRepo(ADD_REPO);
    // 60,000 generated lines of ~50 chars ≈ 3 MB, written by the worker.
    const d = data(await call(client, "dispatch_job", dispatchArgs(repo, "glm", { edits: [{ path: "add.js", content: FIXED_ADD }, { path: "data/big.txt", lines: 60_000 }] })));
    expect(d.job_id).toBeTruthy();
    await call(client, "wait_jobs", { job_ids: [d.job_id] });
    expect(fs.statSync(path.join(d.worktree, "data", "big.txt")).size).toBeGreaterThan(3_000_000);
    const g = await call(client, "get_job", { job_id: d.job_id });
    expect(g.content[0]!.text.length / 4).toBeLessThan(10_000);
    let cursor: string | null = null;
    let pages = 0;
    let assembled = "";
    let patchPath = "";
    do {
      const r = await call(client, "get_diff", cursor ? { job_id: d.job_id, cursor } : { job_id: d.job_id });
      expect(r.isError).toBeFalsy();
      const text = r.content[0]!.text;
      expect(text.length / 4).toBeLessThan(10_000); // Claude Code's warning threshold
      const page = JSON.parse(text);
      assembled += page.diff.untrusted_worker_text;
      patchPath = page.patch_path;
      cursor = page.next_cursor;
      pages++;
    } while (cursor && pages < 500);
    expect(pages).toBeGreaterThan(80);
    expect(cursor).toBeNull();
    expect(assembled).toBe(fs.readFileSync(patchPath, "utf8"));
    const stat = data(await call(client, "get_diff", { job_id: d.job_id, stat_only: true }));
    expect(stat.stat.totals).toMatchObject({ files: 2 });
  });

  it("AC-3: killing the MCP server mid-job leaves the job running; a new server sees it finish", async () => {
    const a = await connect();
    const repo = makeRepo(ADD_REPO);
    const d = data(await call(a.client, "dispatch_job", dispatchArgs(repo, "codex", { sleep_s: 5, edits: [{ path: "add.js", content: FIXED_ADD }] })));
    const { getCtx } = await import("../../src/core/context.js");
    const ctx = getCtx();
    await until(() => ctx.db.get<{ status: string }>("SELECT status FROM jobs WHERE id = ?", [d.job_id])!.status === "running", 15_000);
    const serverPid = a.transport.pid!;
    process.kill(serverPid, "SIGKILL");
    await until(() => !pidAlive(serverPid), 5000);
    const runnerPid = ctx.db.get<{ runner_pid: number }>("SELECT runner_pid FROM rounds WHERE job_id = ? AND n = 1", [d.job_id])!.runner_pid;
    expect(pidAlive(runnerPid)).toBe(true); // the detached runner survived
    const b = await connect();
    const mid = data(await call(b.client, "get_job", { job_id: d.job_id, include: [] }));
    expect(["running", "collecting", "needs_review"]).toContain(mid.job.status);
    const w = data(await call(b.client, "wait_jobs", { job_ids: [d.job_id], timeout_s: 60 }));
    expect(w.done[0]).toMatchObject({ status: "needs_review" });
    const fin = data(await call(b.client, "finalize_job", { job_id: d.job_id }));
    expect(fin.applied_files).toEqual(["add.js"]);
  });
});
