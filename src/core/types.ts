export const CATEGORIES = [
  "feature", "bugfix", "refactor", "tests", "frontend", "research", "review", "docs", "infra", "data", "migration",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const TIERS = ["S", "M", "L"] as const;
export type Tier = (typeof TIERS)[number];

export const MODES = ["implement", "research", "review"] as const;
export type Mode = (typeof MODES)[number];

export const PRIVACY = ["normal", "sensitive", "local_only"] as const;
export type Privacy = (typeof PRIVACY)[number];

export type JobStatus =
  | "queued" | "preparing" | "running" | "collecting" | "needs_review" | "failed" | "cancelled" | "finalized";
export const ACTIVE_JOB_STATUSES: JobStatus[] = ["preparing", "running", "collecting"];
/** Statuses at which `wait_jobs` considers the job done (the round has finished). */
export const WAIT_DONE_STATUSES: JobStatus[] = ["needs_review", "failed", "cancelled", "finalized"];

export type RoundKind = "initial" | "revision" | "qa_fix";
export type RoundStatus = "queued" | "preparing" | "running" | "collecting" | "completed" | "failed" | "cancelled";

export const ERROR_CLASSES = [
  "rate_limited", "budget_exhausted", "auth", "model_unavailable", "context_overflow", "timeout", "stalled",
  "worker_crash", "setup_failed", "invalid_report", "cancelled", "sandbox_denied",
] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

/** Classes after which `revise_job` may re-run the job (§12.1 "failed → queued"). */
export const RETRYABLE_CLASSES: ErrorClass[] = ["rate_limited", "budget_exhausted", "timeout", "stalled", "worker_crash"];

export type FinalAction = "apply" | "branch" | "discard";
export const VERDICTS = ["accept", "accept_with_fixes", "revise", "reassign", "reject"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const EXPECTATION_TYPES = ["interface", "behavior", "file", "non_change", "check", "footprint", "design", "doc"] as const;
export interface Expectation {
  id: string;
  type: (typeof EXPECTATION_TYPES)[number];
  statement: string;
  verify: string;
  shared: boolean;
}

export interface CheckSpec {
  name: string;
  cmd: string;
  timeout_min?: number;
}

export interface Scope {
  allow: string[];
  deny: string[];
  new_files: string[];
}

export interface JobRow {
  id: string;
  repo_root: string;
  title: string;
  category: Category;
  tier: Tier | null;
  mode: Mode;
  worker: string;
  model: string;
  effort: string | null;
  status: JobStatus;
  priority: number;
  base_ref: string;
  base_commit: string;
  source_head: string | null;
  branch: string;
  worktree: string;
  scope_json: string;
  checks_json: string;
  expectations_json: string;
  network: number;
  timeout_min: number;
  privacy: Privacy;
  pool: string | null;
  review_of: string | null;
  options_json: string;
  routing_rationale: string;
  parent_job_id: string | null;
  idempotency_key: string | null;
  final_action: FinalAction | null;
  cancel_requested: number;
  created_at: string;
  updated_at: string;
  finalized_at: string | null;
  gc_at: string | null;
}

export interface JobOptions {
  images?: string[];
  context_files?: string[];
  force?: boolean;
  override_budget?: boolean;
  lint?: { errors: LintIssue[]; warnings: LintIssue[] };
  review_range?: { base: string; head: string };
  no_new_deps?: boolean;
  acceptance_ids?: string[];
  stall_min?: number;
  variant?: string;
  /** Non-ignored files created or changed by project setup; never attributed to any round. */
  setup_artifacts?: string[];
  dispatch_input?: Record<string, unknown>;
}

export interface RoundRow {
  job_id: string;
  n: number;
  kind: RoundKind;
  status: RoundStatus;
  attempt: number;
  session_id: string | null;
  repair_attempted: number;
  runner_pid: number | null;
  runner_started: string | null;
  worker_pgid: number | null;
  claimed_at: string | null;
  queued_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  last_event_at: string | null;
  exit_code: number | null;
  signal: string | null;
  error_class: ErrorClass | null;
  error_message: string | null;
  report_json: string | null;
  report_valid: number | null;
  checkpoint_commit: string | null;
  files_changed: number | null;
  lines_added: number | null;
  lines_deleted: number | null;
  tokens_in: number | null;
  tokens_cached: number | null;
  tokens_out: number | null;
  tokens_reasoning: number | null;
  cost_usd: number | null;
  qa_brief_json: string | null;
  fix_budget_exceeded: number | null;
  options_json: string;
}

export interface RoundOptions {
  fresh_session?: boolean;
  effort?: string;
  timeout_min?: number;
  collect_attempts?: number;
  crash_reason?: string;
  sandbox_denials?: number;
  cooldown_until?: string;
}

export interface LintIssue {
  rule: string;
  level: "error" | "warn";
  message: string;
  line?: number;
}
