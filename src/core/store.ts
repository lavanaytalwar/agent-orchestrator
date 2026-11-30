import type { Db } from "../state/db.js";
import type { Expectation, JobOptions, JobRow, RoundOptions, RoundRow, Scope, CheckSpec } from "./types.js";
import type { QaBrief } from "../qa/brief.js";
import type { WorkerReport } from "../workorder/report.js";
import { notFound } from "./errors.js";

export function getJob(db: Db, id: string): JobRow | undefined {
  return db.get<JobRow>("SELECT * FROM jobs WHERE id = ?", [id]);
}

export function requireJob(db: Db, id: string): JobRow {
  const j = getJob(db, id);
  if (!j) throw notFound(id);
  return j;
}

export function getRound(db: Db, jobId: string, n: number): RoundRow | undefined {
  return db.get<RoundRow>("SELECT * FROM rounds WHERE job_id = ? AND n = ?", [jobId, n]);
}

export function getRounds(db: Db, jobId: string): RoundRow[] {
  return db.all<RoundRow>("SELECT * FROM rounds WHERE job_id = ? ORDER BY n", [jobId]);
}

export function latestRound(db: Db, jobId: string): RoundRow | undefined {
  return db.get<RoundRow>("SELECT * FROM rounds WHERE job_id = ? ORDER BY n DESC LIMIT 1", [jobId]);
}

/** Latest worker (non-qa_fix) round. */
export function latestWorkerRound(db: Db, jobId: string): RoundRow | undefined {
  return db.get<RoundRow>("SELECT * FROM rounds WHERE job_id = ? AND kind != 'qa_fix' ORDER BY n DESC LIMIT 1", [jobId]);
}

/** Checkpoint commit of the latest round before `n` (or the base commit). */
export function previousCheckpoint(db: Db, job: JobRow, n: number): string {
  const r = db.get<{ checkpoint_commit: string }>(
    "SELECT checkpoint_commit FROM rounds WHERE job_id = ? AND n < ? AND checkpoint_commit IS NOT NULL ORDER BY n DESC LIMIT 1",
    [job.id, n],
  );
  return r?.checkpoint_commit ?? job.base_commit;
}

/** The job's current head: the latest checkpoint commit, or the base. */
export function headCheckpoint(db: Db, job: JobRow): string {
  const r = db.get<{ checkpoint_commit: string }>(
    "SELECT checkpoint_commit FROM rounds WHERE job_id = ? AND checkpoint_commit IS NOT NULL ORDER BY n DESC LIMIT 1",
    [job.id],
  );
  return r?.checkpoint_commit ?? job.base_commit;
}

export function jobScope(job: JobRow): Scope {
  return JSON.parse(job.scope_json) as Scope;
}

export function jobChecks(job: JobRow): CheckSpec[] {
  return JSON.parse(job.checks_json) as CheckSpec[];
}

export function jobExpectations(job: JobRow): Expectation[] {
  return JSON.parse(job.expectations_json) as Expectation[];
}

export function jobOptions(job: JobRow): JobOptions {
  return JSON.parse(job.options_json || "{}") as JobOptions;
}

export function roundOptions(r: RoundRow): RoundOptions {
  return JSON.parse(r.options_json || "{}") as RoundOptions;
}

export function roundReport(r: RoundRow | undefined): WorkerReport | null {
  if (!r?.report_json || !r.report_valid) return null;
  try {
    return JSON.parse(r.report_json) as WorkerReport;
  } catch {
    return null;
  }
}

export function roundBrief(r: RoundRow | undefined): QaBrief | null {
  if (!r?.qa_brief_json) return null;
  try {
    return JSON.parse(r.qa_brief_json) as QaBrief;
  } catch {
    return null;
  }
}

export function touchJob(db: Db, id: string, status?: string): void {
  if (status) db.run("UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?", [status, new Date().toISOString(), id]);
  else db.run("UPDATE jobs SET updated_at = ? WHERE id = ?", [new Date().toISOString(), id]);
}
