# Agent Orchestrator

**Claude as tech lead, other coding agents as the team.** A local MCP server that lets Claude (in Claude Code) delegate
coding tasks to worker agents — **Codex**, **GPT‑6 Luna**, **GLM‑5.3** and **Kimi K3** — in isolated git worktrees, then
verify their work independently before a single line reaches your repo.

> TypeScript · Node 22 · Model Context Protocol · SQLite (WAL) · git worktrees · Vitest (165 tests: unit, recorded CLI contracts, integration with fake workers)

```
You ──task──▶ Claude  (plans · routes · verifies · fixes — never implements)
                 │  MCP over stdio
                 ▼
        Orchestrator MCP server  (deterministic, makes no LLM calls)
                 │ spawns one detached runner per round
       ┌─────────┴──────────┐
       ▼                    ▼
   runner ─▶ Codex CLI   runner ─▶ OpenCode ─▶ Ollama Cloud (GLM‑5.3 / Kimi K3)
       ▼                    ▼
  ~/.orchestrator/worktrees/<repo>/<job>   (one git worktree per job)
                 │
                 ▼  after QA: finalize(apply)
          your repo — uncommitted changes you review and commit
```

---

## Why I built this

I was paying for several coding-agent subscriptions — a ChatGPT plan that includes Codex, and Ollama Cloud credits for
open-weights models like GLM and Kimi — while doing most of my real work in Claude Code. Each agent was good at
something, but using them meant copy-pasting context between terminals and trusting whatever each one said it had done.

The idea: let the strongest planner/reviewer act like a **senior engineer who plans and reviews**, and let the cheaper or
already-paid-for agents **do the typing**. Two rules shaped everything:

1. **Precision in.** Every delegated task gets a work order detailed enough that an engineer with no access to the
   conversation could finish it without asking a question — exact files, interfaces, acceptance criteria, verification
   commands. The work order is linted before it can be dispatched.
2. **Verification out.** A worker's report is a *claim*, never evidence. Nothing reaches your working tree until the diff,
   the scope, and independently re-run checks agree with what was expected.

The result is a system where Claude spends its tokens on judgement (routing, specs, review) and the workers spend theirs
on implementation — and you still get one reviewed, uncommitted change at the end, as if you'd written it yourself.

## What it does

- **Routes** each task to the right worker by difficulty tier (S/M/L), task type, capabilities (images → Kimi/Codex),
  privacy level, rate-limit cooldowns, budgets and Codex quota forecasts — then refines those priors with measured
  per-worker acceptance stats.
- **Dispatches** a linted Markdown work order plus an *expectation ledger* (Claude's itemised prediction of what a
  correct result looks like).
- **Runs** the worker headless (`codex exec --json` / `opencode run --format json`) in its own git worktree, under
  timeouts, stall detection, cancellation and an environment allowlist — surviving MCP-server restarts and laptop sleep.
- **Builds a QA brief** after every round: changed files, scope violations, red flags (new dependencies, skipped or
  deleted tests, lint suppressions, secret-like strings, CI edits), and mismatches between what the worker *said* and what actually happened.
- **Re-runs checks** itself and tags each failure as a `regression` or `pre_existing` by re-running it on the base commit.
- **Closes the loop**: Claude fixes small gaps directly (within a fix budget), sends a revision that resumes the same
  worker session, or reassigns up an escalation ladder — then applies the change atomically, uncommitted.

## When to use it (and when not to)

**Good fit**

- You already pay for more than one coding agent and want them working *for* your main assistant, not beside it.
- Well-specified, parallelisable work: endpoints, CLI flags, tests for existing code, mechanical refactors, docs,
  UI from a mockup — anything where a precise spec plus independent checks can prove correctness.
- You want to save your primary model's budget and context for planning and review on larger tasks.
- You care about guardrails: isolated worktrees, no commits or pushes, nothing applied before review.

**Not a good fit**

- Tiny edits — writing the work order costs more than just making the change.
- Exploratory work where the requirement itself is unclear (the orchestrator will `reject` and ask you).
- Teams or CI pipelines: it's a single-user, local, macOS-first tool by design. It never pushes, opens PRs, or runs in the cloud.
- Machines without the worker CLIs (Codex CLI, OpenCode) and their accounts.

---

## How to use it

### Prerequisites

Node ≥ 22.13, pnpm, git ≥ 2.38, macOS. At least one worker:

- **Codex CLI**, logged in with a ChatGPT plan (`codex login status`) — for the `codex` and `luna` profiles.
- **OpenCode** ≥ 1.18 with an Ollama Cloud credential (`opencode auth list`) — for the `glm` and `kimi` profiles.

### Install (≈ 10 minutes)

```bash
pnpm install
```

```bash
pnpm build
```

```bash
node dist/cli.js doctor
```

`doctor` checks binaries and versions, auth, model availability, the *effective* OpenCode permissions, git, paths and
the Claude Code registration. Every failure prints its fix.

Connect it to Claude Code. `install` registers the MCP server at user scope, links the `orchestrate` skill into
`~/.claude/skills/`, and adds the worktree folder to Claude Code's allowed directories (backing up settings first).
Preview with `--dry-run`:

```bash
node dist/cli.js install --dry-run
```

```bash
node dist/cli.js install
```

Optional: put the CLI on your PATH as `orch` (`pnpm link --global`), and run one real smoke job per worker (uses quota, asks first):

```bash
node dist/cli.js doctor --contract
```

### Delegate a task

In Claude Code:

```
/orchestrate add a --verbose flag to the CLI that prints each step's timing
```

Claude then follows the protocol in [skill/orchestrate/SKILL.md](skill/orchestrate/SKILL.md):

1. **Explore** the repo and decide the tier (S/M/L).
2. **Route** with `list_workers` (health, load, cooldowns, budgets, quota, measured stats).
3. **Write** the work order + expectation ledger and `dispatch_job` (returns immediately; jobs run in parallel).
4. **Wait** with `wait_jobs`, then **QA** with `get_job` (report + QA brief), `get_diff` and `run_checks` through gates
   G0–G6: completion, scope, independent checks, acceptance, code review, expectation delta, report honesty.
5. **Fix** small gaps in the job worktree, or `revise_job` / reassign.
6. `record_qa`, then `finalize_job(apply)` — the change lands in your repo **uncommitted**. Review it and commit when you choose.

Without the skill, the same protocol is available as the MCP prompt `/mcp__orchestrator__orchestrate`.

### Per-project config

Optional `<repo>/.orchestrator.yml`:

```yaml
setup: [pnpm install --frozen-lockfile]
clone_dirs: [node_modules]          # APFS clone when the lockfile matches
copy_files: []                      # opt-in ignored files, e.g. .env.test
checks:
  - { name: typecheck, cmd: "pnpm tsc --noEmit", timeout_min: 5 }
  - { name: test, cmd: "pnpm vitest run" }
protected_paths: [".github/**", "migrations/**"]
allowed_workers: [codex, luna, glm, kimi]
network: false
env_passthrough: []
```

Global config lives in `~/.orchestrator/config.yaml`; every key is optional and defaults are in
[config/default.config.yaml](config/default.config.yaml). Adding a new worker profile is config only.

### MCP interface

Eleven tools: `list_workers`, `dispatch_job`, `wait_jobs`, `get_job`, `get_diff`, `run_checks`, `revise_job`,
`cancel_job`, `finalize_job`, `record_qa`, `list_jobs`. Prompts: `orchestrate`, `qa`.
Resources: `orch://jobs/{id}/work-order | report | qa-brief | diff`.

### CLI (`orch`)

| Command | Purpose |
|---|---|
| `orch doctor [--contract] [--json]` | Environment and worker checks |
| `orch workers [--stats]` | Availability, load, budgets, Codex quota |
| `orch jobs [--status s] [--repo p]` | List jobs |
| `orch show <id> [--round n]` | Job, rounds, report, QA brief, timeline |
| `orch logs <id> [-f] [--raw]` | Normalized events, or raw JSONL |
| `orch diff <id> [--round n] [--qa] [--stat]` | Print a diff |
| `orch wait <id…> [--any]` | Block until done |
| `orch cancel <id>` | Terminate the worker's process group |
| `orch stats [--since 30d]` | Acceptance, rounds, time, spend per worker and category |
| `orch codex-usage [--since 7d] [--json]` | Codex subscription token usage with equivalent API list-price cost |
| `orch gc [--older-than 14d] [--dry-run]` | Remove finalized worktrees, branches and artifacts |
| `orch install [--mcp] [--skill] [--settings] [--dry-run]` | Claude Code setup |

---

## How it's built

| Path | Responsibility |
|---|---|
| `src/mcp/` | MCP server, tool schemas, prompts, resources, output discipline (≤ ~8k tokens per result, with paging) |
| `src/core/` | Config, state, dispatch/revise/finalize, scheduler, routing filters, cooldowns, stats |
| `src/runner/` | Detached per-round runner: prepare, supervise (timeouts, stall, cancel, sleep-aware watchdog), collect |
| `src/workers/` | Adapter interface; Codex and OpenCode adapters (flags, event parsing, report extraction, error classification) |
| `src/git/` | Snapshot via temp index (your index never changes), worktrees, checkpoints, diff, scope, finalize, gc |
| `src/workorder/` | Work-order parser, linter (rules WO001–WO106), prompt assembly, strict report schema |
| `src/qa/` | QA brief, red flags, lockfile dependency diff, checks runner, baseline-on-failure |
| `src/usage/`, `src/security/` | Pricing, budgets, quota ledger; env allowlist and secret redaction |
| `skill/orchestrate/` | The Claude-side playbook: routing, work-order template, QA checklist, revision template |

The full design is in [requirements.md](requirements.md) and [architecture.md](architecture.md), including a decision
log of every major trade-off and the alternatives rejected. In short:

- **Headless CLIs, not SDKs** — one process model for every harness, explicit flags, easy to kill, contract-testable JSONL.
- **One git worktree per job** — isolation and parallelism for free; your checkout is untouched until finalize.
- **Detached runner per round + SQLite WAL, no daemon** — jobs survive MCP restarts and closed sessions, with nothing to install as a service.
- **No LLM inside the server** — predictable, testable, free to run; all judgement stays with Claude.
- **Async dispatch + blocking wait** — fits Claude Code's tool-timeout model without burning tokens on polling.
- **Apply as uncommitted** — you review with your normal tools; auto-commit would be an outward action you didn't approve.

## Things I learned

**1. A worker's report is a claim; git is the evidence.** An agent's final summary can list files it never touched,
leave out files it did change, or claim a passing exit code for a check that actually fails. So the server diffs the
worktree, re-runs every claimed check itself, and flags each mismatch (`claimed_not_changed`, `unreported_change`,
`claimed_pass_but_fails`, missing acceptance items) under its own QA gate, "report honesty". Designing around distrust made the system far more useful than a better prompt would have.

**2. Record the contract before you write the adapter.** Before writing adapter code I ran each CLI for real and saved
the JSONL event streams — successes, resumes, sandbox denials, a `429` session limit, a crash, a `SIGTERM` mid-write.
Those recordings became contract tests and the template for the fake workers in the integration tests. Several
assumptions (how errors surface, which IDs persist across resume) only got settled by looking at the actual bytes.

**3. Keep the LLM out of the infrastructure.** It was tempting to put a small router model in the server. Keeping the
server deterministic means every behaviour is testable, it costs nothing to run, and the "smart" part lives in one
reviewable playbook (the skill) instead of being split across two models.

**4. Precision has to be enforced, not requested.** Asking for "detailed specs" isn't enough; a template plus a linter
is. Work orders missing acceptance criteria, verification commands or an explicit file scope — or containing secrets —
are rejected before dispatch. The expectation ledger (writing down what a correct diff *should* look like before seeing
it) is the best tool I found for catching subtle misses in review.

**5. Your laptop sleeps.** Early runs died because the stall/timeout watchdog counted sleep time and killed rounds that
were nearly done. Runners now keep the machine awake while a worker runs, and the watchdog pauses across sleep.
Real-world reliability bugs rarely show up in CI.

**6. Latency in the control path compounds.** `list_workers` originally ran health probes synchronously — 3.5–4 s on
every routing decision. Serving it from a cache warmed at startup and refreshed in the background brought it to ~5 ms.
Small waits inside a loop an agent runs dozens of times add up fast.

**7. Check *effective* configuration, not declared configuration.** A single reachable `ask` permission in an agent
harness makes a headless run hang forever waiting for a human. `doctor` verifies the permissions the harness will
actually apply, not the ones written in the config file.

**8. Separate regressions from pre-existing failures.** Fresh worktrees expose flaky or already-broken tests. Re-running
a failing check on the base commit and tagging it `regression` vs `pre_existing` stops the orchestrator from blaming
(and endlessly revising) workers for failures they didn't cause.

**9. Don't touch the user's git state until the very end.** Snapshots use a temporary index, all work happens in
worktrees, and finalize runs `git apply --check` first so it's all-or-nothing. The user's checkout and staging area are
never left half-applied.

**10. Context is the orchestrator's scarcest resource.** Every tool result is capped (~8k tokens) with paging and file
paths for anything bigger. Without that, one large diff could crowd out the reasoning the orchestrator exists to do.

## Tests

```bash
pnpm test
```

- **Contract** (`test/contract`): both adapters against JSONL recorded from real Codex and OpenCode runs.
- **Integration** (`test/integration`): the full flow on throwaway repos with **fake workers** that emit the recorded
  event shapes — success, revision resume, invalid report + repair, rate limit, stall, crash + auto-retry, timeout,
  cancel, runner death, scope violations, false claims, dependency additions, conflicting finalize, dirty trees, MCP
  server kill/restart, 3 MB diff paging, and latency.
- **Unit** (`test/unit`): linter rules, parser, report schema, config, scheduler admission, routing, cooldowns,
  redaction, env allowlist, red flags, lockfile parsers, git helpers, usage ledger.

## Status

v0.1 — a working personal tool. Not yet built: MCP Tasks for `dispatch_job`, a local dashboard, and an OS-level sandbox
wrapper for OpenCode. `auto_failover` and macOS notifications exist behind config flags, off by default.

## License

[MIT](LICENSE)
