import { z } from "zod";
import { CATEGORIES, EXPECTATION_TYPES, MODES, PRIVACY, TIERS, VERDICTS } from "../core/types.js";

export const ExpectationSchema = z
  .object({
    id: z.string().min(1).describe("Unique id, e.g. E1"),
    type: z.enum(EXPECTATION_TYPES),
    statement: z.string().min(1).describe("What a correct result looks like"),
    verify: z.string().regex(/^(inspect|diff|check:.+|cmd:.+)$/, "verify must be inspect | diff | check:<name> | cmd:<command>"),
    shared: z.boolean().describe("true: copied into the prompt as an acceptance note; false: private QA probe (e.g. the predicted footprint)"),
  })
  .strict();

const CheckInput = z
  .object({ name: z.string().min(1).regex(/^[A-Za-z0-9._-]+$/), cmd: z.string().min(1), timeout_min: z.number().positive().max(240).optional() })
  .strict();

export const listWorkersShape = {
  include_stats: z.boolean().optional().describe("Include measured per-category stats (acceptance, rounds, minutes, cost)"),
  fresh: z.boolean().optional().describe("Re-run health checks instead of using the 10-minute cache"),
};

export const dispatchShape = {
  worker: z.string().min(1).describe("Worker profile: codex | luna | glm | kimi | any configured profile"),
  repo_path: z.string().min(1).describe("Absolute path inside the target git repository"),
  title: z.string().min(1).max(80).describe("Imperative title, ≤ 80 chars"),
  category: z.enum(CATEGORIES),
  tier: z.enum(TIERS).describe("S small/mechanical, M one subsystem, L cross-cutting or risky"),
  mode: z.enum(MODES).optional().describe("implement (default) | research | review (read-only)"),
  work_order: z.string().min(1).describe("Markdown work order (§8.1 template); scope and verification commands are parsed from it"),
  expectations: z.array(ExpectationSchema).min(1).describe("Expectation ledger, ≥ 1 item"),
  routing_rationale: z.string().min(1).max(500).describe("Why this worker, ≤ 500 chars"),
  checks: z.array(CheckInput).optional().describe("Overrides project + work-order checks"),
  network: z.boolean().optional().describe("Worker network access (default false)"),
  privacy: z.enum(PRIVACY).optional().describe("normal (default) | sensitive (no_training workers only) | local_only (refused: no local workers)"),
  base_ref: z.string().optional().describe('"HEAD" (default; dirty trees are snapshotted) | any git ref | "job:<id>" to chain'),
  review_of: z.string().optional().describe('Job id to review (mode "review")'),
  model: z.string().optional(),
  effort: z.string().optional().describe("Codex reasoning effort or OpenCode variant (low | high | max …)"),
  timeout_min: z.number().positive().max(600).optional(),
  images: z.array(z.string()).optional().describe("Image paths (vision-capable workers only: kimi, codex, luna)"),
  context_files: z.array(z.string()).optional().describe("Repo-relative files the worker should read first"),
  priority: z.number().int().optional(),
  idempotency_key: z.string().max(200).optional().describe("Retrying with the same key never creates a duplicate job"),
  init_git: z.boolean().optional().describe("Only after the user agreed: git init + empty first commit"),
  override_budget: z.boolean().optional().describe("Only after the user approved exceeding the budget cap"),
  force: z.boolean().optional().describe("Dispatch despite lint errors (discouraged; recorded)"),
};

export const waitShape = {
  job_ids: z.array(z.string()).min(1),
  mode: z.enum(["any", "all"]).optional().describe("all (default) or any"),
  timeout_s: z.number().int().positive().max(3300).optional().describe("Default 1800, max 3300"),
};

export const getJobShape = {
  job_id: z.string(),
  round: z.number().int().positive().optional(),
  include: z
    .array(z.enum(["report", "qa_brief", "events_tail", "stderr_tail", "timeline", "prompt"]))
    .optional()
    .describe('Default ["report","qa_brief"]'),
};

export const getDiffShape = {
  job_id: z.string(),
  range: z.string().optional().describe('"cumulative" (default) | "round:<n>" | "qa" (Claude\'s fixes only)'),
  paths: z.array(z.string()).optional(),
  stat_only: z.boolean().optional(),
  cursor: z.string().optional().describe("next_cursor from the previous page"),
  max_chars: z.number().int().min(2000).max(36000).optional().describe("Default 30000"),
};

export const runChecksShape = {
  job_id: z.string().optional(),
  repo_path: z.string().optional().describe("Run project checks in the user's checkout instead of a job worktree"),
  names: z.array(z.string()).optional().describe("Subset of check names"),
  extra: z.array(z.union([z.string(), CheckInput.partial({ name: true })])).optional().describe("Additional commands"),
  baseline_on_failure: z.boolean().optional().describe("Default true: classify failures as regression or pre_existing"),
};

export const reviseShape = {
  job_id: z.string(),
  revision_order: z.string().min(1).describe("Numbered defects with path:line, expected vs actual, required change, re-verify commands"),
  expectations_update: z.array(ExpectationSchema).optional(),
  fresh_session: z.boolean().optional().describe("Start a new worker session instead of resuming"),
  effort: z.string().optional(),
  timeout_min: z.number().positive().max(600).optional(),
  override_round_limit: z.string().optional().describe("Reason (only after the user agreed) to exceed the revision-round limit"),
};

export const cancelShape = {
  job_id: z.string(),
  reason: z.string().min(1),
};

export const finalizeShape = {
  job_id: z.string(),
  action: z.enum(["apply", "branch", "discard"]).optional().describe("apply (default) | branch | discard"),
  keep_worktree: z.boolean().optional(),
};

const Gate = z.enum(["pass", "fail", "n/a"]);
export const recordQaShape = {
  job_id: z.string(),
  round: z.number().int().positive(),
  verdict: z.enum(VERDICTS),
  gates: z.object({ G0: Gate, G1: Gate, G2: Gate, G3: Gate, G4: Gate, G5: Gate, G6: Gate }).partial(),
  expectations: z.array(z.object({ id: z.string(), result: z.enum(["met", "partial", "missed", "diverged_ok"]), evidence: z.string() })),
  defects: z.array(
    z.object({ severity: z.enum(["blocker", "major", "minor", "nit"]), category: z.string(), path: z.string().optional(), description: z.string() }),
  ),
  notes: z.string(),
};

export const listJobsShape = {
  status: z.string().optional().describe("One status or a comma list, e.g. needs_review,failed"),
  repo_path: z.string().optional(),
  worker: z.string().optional(),
  since: z.string().optional().describe("ISO timestamp"),
  limit: z.number().int().min(1).max(200).optional(),
};
