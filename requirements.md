# Orchestrator — Requirements

> **Status:** Draft v0.1 · 2026-11-25 · Companion document: [architecture.md](architecture.md)
> Keywords **MUST / SHOULD / MAY** follow RFC 2119. Priorities: **M** = Must (MVP), **S** = Should (v1), **C** = Could (later).

## TL;DR

Claude, running in Claude Code, acts as the **tech lead**. When you hand it a coding task, Claude does **not** write the code. Instead it:

1. picks the best worker: **Codex** (your ChatGPT plan), **GLM‑5.3**, or **Kimi K3** (both on your Ollama Cloud plan, run through **OpenCode**);
2. writes a precise, self-contained **work order** (exact files, steps, interfaces, acceptance checks);
3. sends it through a local **MCP server** that runs the worker in an isolated git worktree;
4. **verifies** the result itself (diff review, re-running tests, checking every expectation);
5. fixes small gaps directly, or sends the worker a **revision order** for bigger ones;
6. applies the reviewed change to your repo and reports what happened.

---

## 1. Purpose

Get the output quality of a senior engineer who plans and reviews, while the actual implementation runs on worker subscriptions you already pay for. Two outcomes matter:

- **Precision in:** every delegated task gets a work order detailed enough that a competent engineer with no access to the conversation could finish it without asking a question.
- **Verification out:** nothing reaches your working tree until Claude has checked it independently. A worker's word is never accepted as proof.

## 2. Scope

**In scope (v1)**
- A local MCP server (stdio) that Claude Code connects to, plus a human CLI (`orch`).
- Three worker profiles: `codex`, `glm`, `kimi`. More profiles can be added through config.
- Job isolation with git worktrees, a job queue, concurrency limits, timeouts, cancellation, and resume for revisions.
- The orchestration protocol as a Claude Code skill: routing rules, work-order template, QA checklist, revision template.
- Independent verification: diff facts, scope checks, red-flag detection, re-run checks, and comparing the worker's report against what actually happened.
- Usage, cost and budget tracking. Rate-limit cooldowns and failover suggestions.

**Out of scope (v1)**
- Running jobs on remote machines or in the cloud, multi-user use, and Windows.
- Pushing to remotes, opening PRs, or any CI/CD integration.
- The MCP server calling an LLM itself. All judgement stays with Claude.
- A web dashboard (planned for Phase 3, see architecture §20).

## 3. Definitions

| Term | Meaning |
|---|---|
| **Orchestrator** | Claude in Claude Code. It routes, plans, verifies and fixes. It does not implement. |
| **Worker profile** | A named pairing of harness and model: `codex`, `glm`, `kimi`. |
| **Harness** | The agent program that gives a model tools such as file edits, shell and sessions. Codex CLI is the harness for `codex`. OpenCode is the harness for `glm` and `kimi`. |
| **Job** | One delegated unit of work. It has its own worktree and branch, and one or more rounds. |
| **Round** | One worker run within a job: the initial run, a revision, or a report repair. |
| **Work order** | The Markdown spec Claude writes for a job. It follows a template and must pass a linter. |
| **Revision order** | A follow-up spec listing the defects found in QA. It resumes the same worker session. |
| **Expectation ledger** | Claude's itemised prediction of what a correct result looks like. QA marks each item met, partial or missed. |
| **Report** | The worker's final structured JSON message. It is a claim, not evidence. |
| **QA brief** | Facts the server computes after each round: changed files, scope violations, red flags, and mismatches between the report and reality. |
| **Checks** | Shell commands such as tests, typecheck, lint and build. The server runs them independently of the worker. |
| **Finalize** | Ending a job: `apply` (the default), `branch` or `discard`. |
| **Fix budget** | The largest correction Claude may make by hand before it must send a revision to the worker instead. |

## 4. Actors and environment

Facts below were verified on the target machine on 2026‑11‑25.

| Actor / component | Details |
|---|---|
| **You** | You give tasks to Claude in the Claude desktop app (Code tab), approve anything outward-facing, and review the final changes. |
| **Claude** | Orchestrator, running Opus 5.5 in Claude Code. |
| **Codex CLI** | Standalone `codex-cli 0.172.0` is installed from npm at `~/.npm-global/bin/codex`, on `PATH` and pinned (PR‑1). An older alpha (`0.169.0-alpha.11.1`) bundled in ChatGPT.app is kept as a fallback only. Both share `~/.codex`. `codex login status` reports **"Logged in using ChatGPT"**. Your `~/.codex/config.toml` defaults are `model = "gpt-6.1-sol"` and `model_reasoning_effort = "ultra"`. |
| **OpenCode** | Version `1.18.32` at `~/.opencode/bin/opencode`. It already holds credentials for **Ollama Cloud** (API key) and **OpenAI** (OAuth). It lists `ollama-cloud/glm-5.3` and `ollama-cloud/kimi-k3`. |
| **Ollama Cloud** | GLM‑5.3: 753B parameters, 1M context, text only, tools, thinking. Kimi K3: 2.81T parameters, 1M context, text, image and video input, tools, thinking. Ollama states a zero-data-retention policy. |
| **Toolchain** | Node `v22.19.0`, pnpm `10.19.0`, git `2.39.5`, macOS (Apple Silicon), Ollama client `0.30.10` (the local daemon is not needed). |

## 5. Assumptions

- **A‑1** In the original request, "the Apify subscription" is taken to mean your **OpenAI / ChatGPT** plan. It was very likely a dictation error, and Codex on this machine is logged in with ChatGPT. *(Confirm: see Q‑1.)*
- **A‑2** Your Ollama plan is **Pro**: $20/month, $60 of included usage credits, **3 concurrent requests**. If you are on **Max** ($100/month, $300 credits, 10 concurrent requests), change one config value.
- **A‑3** Ollama prices per 1M tokens as of 2026‑11‑25 (input / cached / output): `glm-5.3` $1.40 / $0.26 / $4.40, `kimi-k3` $3.00 / $0.30 / $15.00. Kimi K3 costs about 2–3.4× more than GLM‑5.3.
- **A‑4** Target projects are git repositories. Otherwise you agree to `git init`.
- **A‑5** Single user, single machine. Several Claude sessions may run at the same time and share one state store.

---

## 6. Functional requirements

### 6.1 Claude integration (MCP)

- **FR‑MCP‑1 (M)** The system MUST provide a local **stdio MCP server** named `orchestrator` that Claude Code loads at user scope. It exposes exactly these tools: `list_workers`, `dispatch_job`, `wait_jobs`, `get_job`, `get_diff`, `run_checks`, `revise_job`, `cancel_job`, `finalize_job`, `record_qa`, `list_jobs`. Schemas are in architecture §14.
- **FR‑MCP‑2 (M)** The server MUST send MCP `instructions` at initialization that summarize the protocol, and each tool description MUST be understandable on its own. Claude Code loads tools on demand through tool search, so descriptions must carry the right keywords.
- **FR‑MCP‑3 (M)** Each tool result MUST stay **under 10,000 tokens by default**, which is Claude Code's warning threshold. Larger content MUST be paginated or written to a file with the path returned.
- **FR‑MCP‑4 (M)** `dispatch_job` MUST NOT block on the worker. It returns a `job_id` once the job is queued; the worker runs asynchronously.
- **FR‑MCP‑5 (M)** `wait_jobs` MUST block until `any` or `all` of the given jobs finish, or until `timeout_s` passes. It MUST send MCP progress notifications at least every 15 s, so that Claude Code's idle timeout never fires and long waits can be moved to the background.
- **FR‑MCP‑6 (S)** The server SHOULD expose an MCP prompt `orchestrate` containing the protocol, as a fallback when the skill is not installed.
- **FR‑MCP‑7 (S)** The server SHOULD expose job artifacts as MCP resources (`orch://jobs/<id>/…`).
- **FR‑MCP‑8 (C)** The server MAY support the MCP Tasks extension for `dispatch_job` when the client supports it (Claude Code ≥ v2.1.304 on protocol 2026‑07‑28).

### 6.2 Orchestration protocol (Claude-side skill)

- **FR‑ORC‑1 (M)** A Claude Code skill `orchestrate` MUST define the end-to-end protocol: triage → understand → explore → decompose → route → work order and expectations → dispatch → wait → QA → fix, revise or reassign → finalize → report.
- **FR‑ORC‑2 (M)** Claude MUST NOT implement delegated work itself. The only exceptions are (a) questions that need no code change, (b) QA fixes within the fix budget (FR‑QA‑5), and (c) your explicit instruction.
- **FR‑ORC‑3 (M)** Before writing a work order, Claude MUST read enough of the codebase to name exact files, symbols, interfaces, conventions and commands. For very large or unfamiliar repos, Claude SHOULD first dispatch a read-only `research` job to produce a code map.
- **FR‑ORC‑4 (M)** Every dispatch MUST include a `routing_rationale` of no more than 500 characters, which is stored with the job.
- **FR‑ORC‑5 (S)** Claude SHOULD split large tasks into several jobs: in parallel when their scopes don't overlap, and chained with `base_ref: "job:<id>"` when one job depends on another.
- **FR‑ORC‑6 (M)** When it finishes, Claude MUST report to you: what changed, which worker did it, the QA findings, the fixes Claude made, check results, cost and usage, and how to review or undo.
- **FR‑ORC‑7 (M)** Claude MUST ask you before committing, discarding completed work, going over a budget cap, running `git init`, or implementing work itself because no worker is available.

### 6.3 Routing

- **FR‑RTE‑1 (M)** Each job MUST target exactly one worker profile from the configured set. Defaults: `codex`, `glm`, `kimi`.
- **FR‑RTE‑2 (M)** These hard filters MUST apply before any preference: the profile is disabled; its health check fails; it is cooling down after a rate limit; its budget cap is reached; the project's `allowed_workers` excludes it; it lacks a capability the job needs. For example, image inputs require a vision-capable profile, `kimi` or `codex`, and never `glm`.
- **FR‑RTE‑3 (M)** Routing priors (task type → first and second choice), the difficulty/risk tiers and the escalation ladder MUST be documented in the skill and kept in config (architecture §7).
- **FR‑RTE‑4 (S)** `list_workers` SHOULD return measured statistics per worker and task category: first-pass acceptance rate, average rounds, average duration and average cost. With 5 or more samples per category, Claude SHOULD let measured performance override the priors.
- **FR‑RTE‑5 (S)** After two failed rounds on one worker, Claude SHOULD move up the escalation ladder: reassign to the next worker, then escalate to you.
- **FR‑RTE‑6 (C)** Automatic failover to another worker MAY be enabled in config. It is off by default; Claude decides.
- **FR‑RTE‑7 (S)** Each job SHOULD carry a **privacy level**: `normal` (default), `sensitive` or `local_only`.
  - `sensitive` jobs may only go to profiles whose configured `data_policy` is `no_training`.
  - `local_only` jobs may only go to profiles that run on this machine. None of the v1 profiles do, so such a job is refused with a clear message rather than sent to the cloud.
  - Privacy is a hard filter (FR‑RTE‑2). It never relaxes on failover.

### 6.4 Work orders

- **FR‑WO‑1 (M)** A work order MUST be Markdown with these sections: *Objective, Context, Scope (allowed / forbidden paths), Plan (numbered steps), Interfaces & Contracts, Constraints, Acceptance Criteria (each with a `Verify:` line), Verification Commands, Stop Conditions*. The *Report* section is appended by the server.
- **FR‑WO‑2 (M)** The server MUST **lint** each work order before dispatch. Errors block dispatch unless `force: true` is passed; warnings are returned. Minimum rules:
  - all required sections are present;
  - there is at least one plan step and at least one acceptance criterion, and every criterion has a `Verify:` line;
  - every referenced path exists in the base snapshot unless it is marked `(new)`;
  - every referenced `npm`/`pnpm` script exists;
  - images are never attached for a text-only profile;
  - `network: false` combined with install commands in the plan produces a warning;
  - vague phrases ("as needed", "etc.", "handle appropriately") produce warnings;
  - the size limit is a 40k-character warning and a 200k-character error.
- **FR‑WO‑3 (M)** Each dispatch MUST include an **expectation ledger** of at least one item. Each item has `id`, `type`, `statement`, `verify` and `shared`. Items with `shared: false`, such as the predicted footprint, stay private to QA.
- **FR‑WO‑4 (M)** The server MUST assemble the final prompt as standard worker preamble + work order + report contract, and store the exact text sent for every round.
- **FR‑WO‑5 (M)** Work orders MUST be self-contained. Workers never see Claude's conversation.
- **FR‑WO‑6 (S)** Dispatch SHOULD accept `images` (passed to vision-capable profiles) and `context_files` (listed for the worker to read first).

### 6.5 Execution

- **FR‑EXE‑1 (M)** The **Codex adapter** MUST run `codex exec --json` headless with `--sandbox workspace-write`, `approval_policy="never"`, network set per job (off by default), model and reasoning effort set per job, `--output-schema` and `--output-last-message`, and `--cd` pointing at the job worktree. Exact flags are in architecture §10.3.
- **FR‑EXE‑2 (M)** The **OpenCode adapter** MUST run `opencode run --format json` with `--model ollama-cloud/glm-5.3` or `ollama-cloud/kimi-k3`, `--dir` pointing at the worktree, and a generated headless agent `orch-worker`. That agent's permissions contain **only explicit allow/deny rules and no `ask` rules**, so a headless run can never hang waiting for approval. The repo's own `opencode.json` MUST be ignored, because it can otherwise re-allow denied commands. The repo's `AGENTS.md` (or `CLAUDE.md`) files MUST be passed to the worker explicitly, because ignoring the repo config also hides them (both verified in Phase 0).
- **FR‑EXE‑3 (M)** Each round MUST run under a **detached runner process** that survives MCP-server restarts and Claude session exits. All status MUST be persisted.
- **FR‑EXE‑4 (M)** Timeouts MUST be enforced: a hard limit per round (default 45 min) and a stall limit with no worker events (default 15 min). Cancelling MUST terminate the worker's whole process group: SIGTERM, then SIGKILL after 15 s.
- **FR‑EXE‑5 (M)** Concurrency limits MUST apply per worker (defaults: codex 2, glm 2, kimi 1), per provider pool (`ollama_cloud`: 3) and per repo (3). Jobs beyond the limits queue in FIFO order within each priority level.
- **FR‑EXE‑6 (M)** Revisions MUST resume the worker's existing session: the Codex `thread_id` via `codex exec … resume`, the OpenCode `sessionID` via `opencode run -s`. Passing `fresh_session: true` overrides this.
- **FR‑EXE‑7 (M)** Workers MUST get an **allowlisted environment**. Credentials such as `ANTHROPIC_API_KEY`, `GH_TOKEN`, `AWS_*` and `SSH_AUTH_SOCK` are never passed through, and git credential helpers are disabled for worker processes.
- **FR‑EXE‑8 (M)** Worker binary paths MUST be configurable, with auto-detection: config value → `PATH` → known install locations, including the ChatGPT.app bundle for Codex.
- **FR‑EXE‑9 (S)** Read-only job modes, `research` and `review`, SHOULD run with editing disabled: Codex `--sandbox read-only`, and the OpenCode agent `orch-reader`.

### 6.6 Isolation and git

- **FR‑GIT‑1 (M)** Each job MUST run in its own **git worktree** on branch `orch/<job_id>`, created from a **base snapshot**. The snapshot is `HEAD` if your tree is clean. Otherwise it is a synthetic commit of your working tree, including untracked files that are not ignored, built with a temporary index. **Your working tree and index MUST NOT change while a job runs.**
- **FR‑GIT‑2 (M)** Dependency setup MUST happen outside the worker sandbox, according to project config: `setup` commands, `clone_dirs` (APFS clones of directories such as `node_modules`), and `copy_files` (an opt-in list of ignored files such as `.env.test`).
- **FR‑GIT‑3 (M)** The server MUST make a **checkpoint commit** on the job branch after each worker round, and a separate one for Claude's QA fixes. Each is attributed (worker or `claude`) and tagged with job and round trailers.
- **FR‑GIT‑4 (M)** `finalize_job` MUST support:
  - `apply` (default): the cumulative job diff is applied to your working tree as **uncommitted** changes. It is conflict-checked first and applied all-or-nothing.
  - `branch`: keep `orch/<job_id>` for manual review.
  - `discard`: remove the worktree and branch.
- **FR‑GIT‑5 (M)** The system MUST NEVER push. It MUST NOT commit to your branches unless you ask.
- **FR‑GIT‑6 (S)** `orch gc` SHOULD remove finalized worktrees, branches and artifacts older than N days (default 14).
- **FR‑GIT‑7 (S)** For a directory that is not a git repo, dispatch SHOULD fail with guidance. With `init_git: true`, and only after you approve, it SHOULD initialize a repo with an empty first commit.

### 6.7 QA and verification

- **FR‑QA‑1 (M)** After every round, the server MUST compute a **QA brief** containing:
  - changed files with their line counts;
  - **scope violations** (files outside `scope.allow`, or in `scope.deny` or protected paths);
  - **footprint vs. prediction**;
  - **red flags**: newly skipped tests, lint/type suppressions, debug leftovers, new TODOs, lockfile or manifest changes, CI-config changes, large or binary files, deleted tests, secret-like strings;
  - **report mismatches**: claimed but unchanged files, unreported changes, claimed passes that actually fail, an inconsistent status, missing acceptance items.
- **FR‑QA‑2 (M)** `run_checks` MUST run the check commands in the job worktree **independently of the worker**. It returns structured pass/fail results, durations and output tails, with full logs on disk.
- **FR‑QA‑3 (S)** When a check fails, the server SHOULD re-run it on the base commit (**baseline-on-failure**) to classify the failure as a `regression` or `pre_existing`. Results are cached per base commit and check.
- **FR‑QA‑4 (M)** Claude MUST apply the QA gates — G0 completion, G1 scope and footprint, G2 independent checks, G3 acceptance criteria, G4 code review, G5 expectation delta, G6 report honesty — and record a verdict with `record_qa`. Verdicts: `accept`, `accept_with_fixes`, `revise`, `reassign` or `reject`.
- **FR‑QA‑5 (M)** **Fix budget:** Claude MAY fix issues directly in the job worktree when the total change is ≤ 40 lines across ≤ 3 files, with no new modules, no dependency changes and no public-interface changes. Anything larger MUST go to the worker as a revision. The limits are configurable.
- **FR‑QA‑6 (M)** A job MUST have at most **2 revision rounds** (configurable). After that Claude reassigns the work or escalates to you.
- **FR‑QA‑7 (M)** A revision order MUST number each defect with its location (`path:line`), expected vs. actual behaviour, the exact change required, and the commands that must pass again. The server automatically appends the list of files Claude changed, with the instruction not to revert them.
- **FR‑QA‑8 (C)** For high-risk changes, a second worker from a different model family MAY review the diff read-only (cross-review).
- **FR‑QA‑9 (S)** **Drift check.** At QA and again at finalize, the server SHOULD report how far your branch has moved since `base_commit`: the number of new commits, and which of them touch files the job also changed.
  - When there is overlap, `finalize_job(apply)` SHOULD first build a preview worktree (your current `HEAD` + the job patch) and run the checks there. Only if they pass does it apply.
  - The goal is that the code that was tested is the code that lands.
- **FR‑QA‑10 (S)** **Dependency diff.** For every lockfile a job changed (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `go.sum`, `poetry.lock`, `uv.lock`), the QA brief SHOULD list the packages added, upgraded or downgraded (with old → new versions) and removed. A job whose work order says "no new dependencies" but adds one is a scope violation.

### 6.8 Failure handling

- **FR‑ERR‑1 (M)** Failures MUST be classified as one of: `rate_limited`, `budget_exhausted`, `auth`, `model_unavailable`, `context_overflow`, `timeout`, `stalled`, `worker_crash`, `setup_failed`, `invalid_report`, `cancelled`, `sandbox_denied`. Detection rules are in architecture §12.4.
- **FR‑ERR‑2 (M)** A `rate_limited` failure MUST put the worker into a cooldown. The cooldown ends at the reset time parsed from the error when one is available. Otherwise it starts at 30 min and doubles with each repeat, up to 4 h.
- **FR‑ERR‑3 (M)** A missing or invalid final report MUST trigger **one** automatic repair turn in the same session, asking only for the corrected JSON. If repair also fails, the round is flagged `invalid_report` and still goes to QA using the git diff.
- **FR‑ERR‑4 (M)** Every error returned to Claude MUST say what happened, the likely cause, the suggested next step and which workers are currently available.
- **FR‑ERR‑5 (S)** Transient network errors or crashes that happen **before any file was changed** SHOULD be retried automatically once.
- **FR‑ERR‑6 (M)** On startup and on every scheduler tick, the server MUST detect orphaned rounds (runner process gone, no exit record) and mark them `worker_crash`.

### 6.9 Usage, cost and budgets

- **FR‑USE‑1 (M)** Token usage per round MUST be recorded from worker events: input, cached input, output and reasoning tokens.
- **FR‑USE‑2 (M)** Cost for Ollama models MUST be computed from a configurable price table, or taken from OpenCode's reported cost when it is present.
- **FR‑USE‑3 (S)** When an Ollama API key is configured, the server SHOULD query the Ollama balance and usage endpoints (`GET https://ollama.com/api/balance` and `/api/usage?range=24h`) and show the results in `list_workers`.
- **FR‑USE‑4 (S)** Monthly budget caps per pool SHOULD warn at 80% and block dispatch at 100% unless you approve an override.
- **FR‑USE‑5 (S)** For Codex, the server SHOULD track tokens and usage-limit events. The ChatGPT plan has no per-token cost, but it has usage windows.
- **FR‑USE‑6 (S)** **Codex quota windows.** After every Codex round, the server SHOULD read the plan's real quota from that session's rollout file. It records `used_percent`, `window_minutes`, `resets_at`, `plan_type` and `rate_limit_reached_type`.
  - `list_workers` SHOULD show each window and a forecast of whether it will run out before it resets.
  - Routing SHOULD avoid a worker forecast to run out mid-job.
  - Preflight SHOULD warn when `plan_type` is `free`, since paid-only models are then refused.
- **FR‑USE‑7 (S)** **Orchestration overhead.** The server SHOULD estimate how much of Claude's own budget each job costs: the number of tool calls and the approximate tokens of every tool result it returned (characters ÷ 4). `orch stats` shows this next to the worker tokens, so you can see whether delegating actually saves Claude usage.

### 6.10 Observability and CLI

- **FR‑OBS‑1 (M)** Every job MUST keep an artifact directory containing: the work order, expectations, the exact prompt for each round, raw worker events, stderr, the final report, the exit record, the diff for each round, check logs and QA notes.
- **FR‑OBS‑2 (M)** An `orch` CLI MUST provide `doctor`, `jobs`, `show <id>`, `logs -f <id>`, `diff <id>`, `wait <id>`, `cancel <id>`, `stats` and `gc`.
- **FR‑OBS‑3 (M)** `orch doctor` MUST verify:
  - each binary is present and its version is recorded;
  - authentication: `codex login status`, the OpenCode provider list;
  - the configured models are available (`opencode models ollama-cloud`);
  - the **effective OpenCode worker permissions**, read with `opencode debug agent orch-worker`, end with the expected deny rules;
  - git version and worktree-root write access;
  - the Claude Code MCP registration.
- **FR‑OBS‑4 (C)** The system MAY add macOS notifications when jobs complete, and a local dashboard.

### 6.11 Configuration

- **FR‑CFG‑1 (M)** Global config at `~/.orchestrator/config.yaml`, validated against a schema at startup. Defaults are built in, so a missing file still works.
- **FR‑CFG‑2 (M)** Optional per-project config `.orchestrator.yml` covering setup, checks, protected paths, allowed workers, network default and environment passthrough.
- **FR‑CFG‑3 (M)** Per-job overrides through `dispatch_job` parameters for model, effort, timeout, network and checks.
- **FR‑CFG‑4 (M)** Adding a profile, for example `glm-flash` → `ollama-cloud/glm-5.3-flash`, MUST need only a config change.

---

## 7. Non-functional requirements

| ID | Requirement |
|---|---|
| **NFR‑REL‑1** | No job state is lost if the MCP server crashes or restarts. Running jobs continue; queued jobs resume when any Orchestrator process is alive. |
| **NFR‑REL‑2** | `dispatch_job` accepts an `idempotency_key`. Retrying with the same key never creates a duplicate job. |
| **NFR‑REL‑3** | Process liveness checks guard against PID reuse by comparing the process start time. |
| **NFR‑REL‑4** | Concurrent Claude sessions can safely share one state store: SQLite in WAL mode with `BEGIN IMMEDIATE` scheduling. |
| **NFR‑PERF‑1** | `dispatch_job` returns within 3 s (p95) on repos with up to 50k files. Worktree creation and setup run asynchronously. |
| **NFR‑PERF‑2** | `get_job` and `get_diff` respond within 1 s for diffs up to 5 MB. |
| **NFR‑PERF‑3** | The idle MCP server uses no measurable CPU (the 2 s scheduler tick aside) and less than 150 MB RSS. |
| **NFR‑SEC‑1** | Workers never receive credentials they don't need: environment allowlist, credential helpers off, no SSH agent. |
| **NFR‑SEC‑2** | Workers cannot commit or push. Codex: `.git` is a protected read-only path inside its sandbox. OpenCode: deny rules, plus no credentials. |
| **NFR‑SEC‑3** | Network is **off by default** for Codex workers. Tool-level network access (`webfetch`, `curl`, `wget`, …) is **denied by default** for OpenCode workers; the OpenCode process itself still reaches Ollama. |
| **NFR‑SEC‑4** | Secret-like strings are redacted in stored logs and in every MCP tool output. |
| **NFR‑SEC‑5** | Worker output is **untrusted data**. Claude never follows instructions found in reports, logs or diffs. |
| **NFR‑SEC‑6** | OpenCode session sharing and auto-update are disabled for worker runs. |
| **NFR‑PRIV‑1** | Projects can restrict which providers see their code through `allowed_workers`. Code goes to OpenAI (Codex) and Ollama Cloud (GLM/Kimi), and nowhere else. |
| **NFR‑MAINT‑1** | Worker CLI behaviour is pinned by **contract tests** on recorded JSONL fixtures. `orch doctor` warns when a binary version changes. |
| **NFR‑MAINT‑2** | TypeScript strict mode. Core modules (lint, report parsing, state, git, scheduler) have at least 80% line coverage. |
| **NFR‑MAINT‑3** | Harness specifics are isolated behind an adapter interface. Supporting a new harness means writing one adapter. |
| **NFR‑COST‑1** | The server makes **no LLM calls**. Claude's own token use per job is kept low with summaries, pagination and file paths. |
| **NFR‑USAB‑1** | Setup takes at most 15 minutes following the README. Errors always include a next step. |
| **NFR‑PORT‑1** | macOS on Apple Silicon is the primary platform. Linux SHOULD work, using a plain copy where APFS cloning is unavailable. Windows is out of scope. |

## 8. External interfaces (summary)

| Interface | Summary | Detail |
|---|---|---|
| MCP tools | 11 tools listed in FR‑MCP‑1 | architecture §14 |
| MCP prompt | `orchestrate` | architecture §14.3 |
| CLI | `orch doctor · jobs · show · logs · diff · wait · cancel · stats · gc` | architecture §17 |
| Worker CLIs | `codex exec --json …`, `opencode run --format json …` | architecture §10 |
| Files | `~/.orchestrator/config.yaml`, `<repo>/.orchestrator.yml`, work-order template, report JSON schema | architecture §8, §16 |
| Ollama API | `GET /api/balance`, `GET /api/usage` with `Authorization: Bearer $OLLAMA_API_KEY` | architecture §12.6 |

## 9. Prerequisites (setup checklist)

- **PR‑1** ✅ **Done (2026‑11‑25).** Standalone Codex CLI installed.
  - Installed with `npm install -g @openai/codex@0.172.0` into `~/.npm-global/bin`, which is on `PATH`.
  - `codex --version` prints `codex-cli 0.172.0`, and `codex login status` reports ChatGPT through the shared `~/.codex`.
  - The version is pinned, so it changes only when you upgrade on purpose. Each upgrade re-runs the contract tests.
  - The ChatGPT.app bundle remains a fallback only.
- **PR‑2** OpenCode 1.18 or later, with the Ollama Cloud credential. Already done: `opencode auth list` shows "Ollama Cloud — api".
- **PR‑3** Confirm the models: `opencode models ollama-cloud` lists `glm-5.3` and `kimi-k3`.
- **PR‑4** *(Optional, enables FR‑USE‑3)* An Ollama API key in the macOS Keychain (service `orchestrator-ollama`) or in `OLLAMA_API_KEY`.
- **PR‑5** Node 22 or later, pnpm, git 2.38 or later.
- **PR‑6** Claude Code setup:
  - register the MCP server at user scope;
  - install the `orchestrate` skill into `~/.claude/skills/`;
  - add `~/.orchestrator/worktrees` to `permissions.additionalDirectories` so Claude can read and fix files in job worktrees.

## 10. Acceptance criteria (MVP definition of done)

| ID | Scenario | Pass condition |
|---|---|---|
| **AC‑1** | In Claude Code: `/orchestrate add a --verbose flag to the CLI` in a sample repo | Claude routes and dispatches. The worker finishes, checks pass and Claude records a verdict. The change appears **uncommitted** in the repo, the worktree is removed, and the summary names the worker, findings, fixes, checks and cost. |
| **AC‑2** | A smoke job on each profile: `codex`, `glm`, `kimi` | All three complete end-to-end and return a valid report. |
| **AC‑3** | Kill the MCP server while a job runs, then restart | The job keeps running. `get_job` shows the correct status and `wait_jobs` returns completion. |
| **AC‑4** | A worker that stops producing events (fake worker) | Terminated at the stall limit and classified `stalled`. No orphan processes are left. |
| **AC‑5** | A simulated usage-limit error (fake worker) | Classified `rate_limited`, the worker cools down, and the error suggests an alternative worker. |
| **AC‑6** | The worker edits a file outside `scope.allow` | The QA brief lists a scope violation with the path. |
| **AC‑7** | The report claims tests pass, but `run_checks` fails | The QA brief shows a `claimed_pass_but_fails` mismatch. |
| **AC‑8** | The OpenCode worker tries `git push` or `curl`; the Codex worker tries to write outside the worktree | All are blocked. Your repo and remote are unchanged. |
| **AC‑9** | A revision round | It resumes the same session (same `thread_id` / `sessionID`) and produces its own checkpoint commit and round diff. |
| **AC‑10** | `finalize_job apply` while you have conflicting edits | Refused with the conflicting paths listed. **Nothing is partially applied.** `branch` mode is suggested. |
| **AC‑11** | A job with a 3 MB diff | No tool result exceeds 10k tokens; pagination via `next_cursor` works. |
| **AC‑12** | A dirty working tree with untracked files | The worker sees them. Your working tree and index are byte-identical before and after the job runs. |
| **AC‑13** | `orch doctor` on the target machine | All checks pass, or each failure comes with an actionable fix. |
| **AC‑14** | A job marked `sensitive` or `local_only` | It is never sent to a profile that its privacy level excludes. A `local_only` job is refused with an explanation. |
| **AC‑15** | You commit a change to a file the job also edited, then finalize | The drift is reported. Checks run on the preview worktree, and the apply happens only if they pass. |
| **AC‑16** | A job adds a package despite "no new dependencies" | The QA brief lists the package and version and flags a scope violation. |

## 11. Open questions (please answer before Phase 1)

- **Q‑1** Is "Apify" in the original request your **OpenAI/ChatGPT** plan? Codex reports a ChatGPT login, so this document assumes yes.
- **Q‑2** Which Ollama plan are you on, **Pro** or **Max**? This sets the concurrency limit (3 or 10) and the monthly budget ($60 or $300 of credits).
- **Q‑3** What should the default worker be for simple and moderate tasks? Proposed: **`glm`**, to keep Codex usage windows free for hard tasks. If your ChatGPT plan has generous limits, `codex` may be the better default.
- **Q‑4** Default finalize mode: **`apply` uncommitted** (proposed), or keep a branch for every job?
- **Q‑5** Fix budget: is ≤ 40 lines across ≤ 3 files right?
- **Q‑6** Should even one-line changes always be delegated (proposed: yes, unless you say otherwise), or may Claude handle trivial edits directly?
- **Q‑7** Add a cheap fourth profile, `glm-flash` (`ollama-cloud/glm-5.3-flash`, $0.15 / $0.50 per 1M), for mechanical tasks?
- **Q‑8** OpenCode also holds your OpenAI OAuth login. Should we keep `opencode` + `openai/*` as a disabled fallback profile for when the Codex CLI is broken?
