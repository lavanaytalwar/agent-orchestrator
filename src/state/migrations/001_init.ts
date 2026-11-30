/**
 * Initial schema (§13.2), extended with the columns the implementation needs:
 * jobs.source_head/privacy/pool/review_of/options_json/cancel_requested/gc_at,
 * rounds.attempt/claimed_at/queued_at/qa_brief_json/fix_budget_exceeded/options_json,
 * worker_state health/version/quota columns, and a small kv cache table.
 */
export const MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, title TEXT NOT NULL,
  category TEXT NOT NULL, tier TEXT CHECK (tier IN ('S','M','L')),
  mode TEXT NOT NULL CHECK (mode IN ('implement','research','review')),
  worker TEXT NOT NULL, model TEXT NOT NULL, effort TEXT,
  status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
  base_ref TEXT NOT NULL, base_commit TEXT NOT NULL, source_head TEXT,
  branch TEXT NOT NULL, worktree TEXT NOT NULL,
  scope_json TEXT NOT NULL, checks_json TEXT NOT NULL, expectations_json TEXT NOT NULL,
  network INTEGER NOT NULL DEFAULT 0, timeout_min INTEGER NOT NULL,
  privacy TEXT NOT NULL DEFAULT 'normal', pool TEXT, review_of TEXT,
  options_json TEXT NOT NULL DEFAULT '{}',
  routing_rationale TEXT NOT NULL, parent_job_id TEXT REFERENCES jobs(id),
  idempotency_key TEXT UNIQUE, final_action TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finalized_at TEXT, gc_at TEXT
);
CREATE TABLE IF NOT EXISTS rounds (
  job_id TEXT NOT NULL REFERENCES jobs(id), n INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('initial','revision','qa_fix')),
  status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1,
  session_id TEXT, repair_attempted INTEGER NOT NULL DEFAULT 0,
  runner_pid INTEGER, runner_started TEXT, worker_pgid INTEGER, claimed_at TEXT, queued_at TEXT,
  started_at TEXT, ended_at TEXT, last_event_at TEXT, exit_code INTEGER, signal TEXT,
  error_class TEXT, error_message TEXT, report_json TEXT, report_valid INTEGER,
  checkpoint_commit TEXT, files_changed INTEGER, lines_added INTEGER, lines_deleted INTEGER,
  tokens_in INTEGER, tokens_cached INTEGER, tokens_out INTEGER, tokens_reasoning INTEGER, cost_usd REAL,
  qa_brief_json TEXT, fix_budget_exceeded INTEGER, options_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (job_id, n)
);
CREATE TABLE IF NOT EXISTS events (
  job_id TEXT, n INTEGER, seq INTEGER, ts TEXT, kind TEXT, summary TEXT,
  PRIMARY KEY (job_id, n, seq)
);
CREATE TABLE IF NOT EXISTS checks (
  job_id TEXT, n INTEGER, name TEXT, cmd TEXT, status TEXT, exit_code INTEGER,
  duration_ms INTEGER, baseline TEXT, log_path TEXT, ran_at TEXT
);
CREATE TABLE IF NOT EXISTS qa (
  job_id TEXT, n INTEGER, verdict TEXT, gates_json TEXT, expectations_json TEXT,
  defects_json TEXT, claude_fix_lines INTEGER, claude_fix_files INTEGER, notes TEXT, created_at TEXT,
  PRIMARY KEY (job_id, n)
);
CREATE TABLE IF NOT EXISTS worker_state (
  worker TEXT PRIMARY KEY, cooldown_until TEXT, cooldown_level INTEGER DEFAULT 0,
  last_error_class TEXT, last_error_at TEXT, disabled_reason TEXT,
  health_json TEXT, health_at TEXT, binary_path TEXT, binary_version TEXT, prev_version TEXT,
  version_seen_at TEXT, quota_json TEXT, quota_at TEXT
);
CREATE TABLE IF NOT EXISTS baseline_cache (
  base_commit TEXT, check_name TEXT, cmd_hash TEXT, status TEXT, ran_at TEXT,
  PRIMARY KEY (base_commit, check_name, cmd_hash)
);
CREATE TABLE IF NOT EXISTS mcp_calls (ts TEXT, tool TEXT, job_ids TEXT, result_chars INTEGER, duration_ms INTEGER);
CREATE TABLE IF NOT EXISTS quota_readings (
  worker TEXT, ts TEXT, window_minutes INTEGER, used_percent REAL, resets_at TEXT, plan_type TEXT
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS rounds_running ON rounds(status) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS checks_job ON checks(job_id, n);
CREATE INDEX IF NOT EXISTS mcp_calls_ts ON mcp_calls(ts);
CREATE INDEX IF NOT EXISTS quota_worker ON quota_readings(worker, ts);
`;
