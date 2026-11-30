import { beforeAll, describe, expect, it } from "vitest";
import { ADD_REPO, FIXED_ADD, baseDispatch, makeRepo, setupHome, until, workOrder } from "../helpers/env.js";
import type { Ctx } from "../../src/core/context.js";

let ctx: Ctx;

beforeAll(async () => {
  setupHome("routing: { auto_failover: true }");
  ctx = (await import("../../src/core/context.js")).getCtx();
});

describe("optional behaviours", () => {
  it("FR-RTE-6: with auto_failover on, a rate-limited job is re-dispatched to the first suggested worker", async () => {
    const jobs = await import("../../src/core/jobs.js");
    const views = await import("../../src/core/views.js");
    const repo = makeRepo(ADD_REPO);
    const d = await jobs.dispatchJob(ctx, baseDispatch(repo, "glm", workOrder({ directive: { scenario: "rate_limit", edits: [{ path: "add.js", content: FIXED_ADD }] } })));
    await views.waitJobs(ctx, { job_ids: [d.job_id], timeout_s: 60 });
    await until(() => !!ctx.db.get("SELECT id FROM jobs WHERE parent_job_id = ?", [d.job_id]), 15_000);
    const child = ctx.db.get<{ id: string; worker: string; base_commit: string; routing_rationale: string }>("SELECT * FROM jobs WHERE parent_job_id = ?", [d.job_id])!;
    expect(child.worker).toBe("codex"); // the pool is cooling down, so kimi is skipped
    expect(child.base_commit).toBe(d.base_commit);
    expect(child.routing_rationale).toMatch(/auto-failover from glm after rate_limited/);
    await views.waitJobs(ctx, { job_ids: [child.id], timeout_s: 60 });
  });

  it("NFR-MAINT-1: a changed worker binary version is recorded and warned about", async () => {
    const { checkHealth } = await import("../../src/core/health.js");
    const { workerProfile } = await import("../../src/core/config.js");
    const p = workerProfile(ctx.loaded.config, "codex")!;
    await checkHealth(ctx, p, { quick: true });
    ctx.db.run("UPDATE worker_state SET binary_version = '0.169.0-alpha.11.1' WHERE worker = 'codex'");
    const h = await checkHealth(ctx, p, { quick: true });
    expect(h.warnings.join(" ")).toMatch(/version changed from 0\.169\.0-alpha\.11\.1 to 0\.172\.0; re-run the contract tests/);
    expect(ctx.db.get<{ prev_version: string; binary_version: string }>("SELECT prev_version, binary_version FROM worker_state WHERE worker = 'codex'")).toEqual({
      prev_version: "0.169.0-alpha.11.1", binary_version: "0.172.0",
    });
  });
});
