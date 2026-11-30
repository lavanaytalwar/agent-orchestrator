# Routing

The same tables live in `~/.orchestrator/config.yaml` under `routing:` (`tiers`, `priors`, `ladder`, `default_worker`).
`list_workers` returns the live values plus availability, so prefer what it says when it differs from this file.

## Profiles

| Profile | Harness | Model | Paid through | Traits |
|---|---|---|---|---|
| `codex` | Codex CLI (`codex exec`) | `gpt-6.2-sol`, effort by tier | ChatGPT plan (usage windows, $0 per token) | OS-level sandbox, schema-enforced report, accepts images |
| `luna` | Codex CLI (`codex exec`) | `gpt-6-luna`, effort `max` at every tier | Same ChatGPT plan as `codex` (shares its usage windows and rate-limit cooldown; API list price $0.10 / $0.50 per 1M, ~20× cheaper than Sol) | Small, fast model reasoning at max depth; up to 3 at once; accepts images. Use to fan out several S/M jobs as parallel sub-agents, or for read-only research and reviews, while saving Sol quota |
| `glm` | OpenCode | `ollama-cloud/glm-5.3`, variant by tier | Ollama credits: $1.40 / $4.40 per 1M (in/out) | 753B, 1M context, **text only**; strong coder, cheapest |
| `kimi` | OpenCode | `ollama-cloud/kimi-k3`, variant by tier | Ollama credits: $3.00 / $15.00 per 1M | 2.81T, 1M context, text + image + video; long-horizon agentic work |

## Hard filters (applied before any preference, in this order)
1. Enabled, and its health check passes (binary, auth, model).
2. No active cooldown on the worker or its pool (`rate_limited`, `budget_exhausted`). Codex usage windows belong to the ChatGPT account, so a Codex rate limit pauses both `codex` and `luna`. Ollama limits are account-wide, so a cooldown on `glm` or `kimi` usually covers the whole `ollama_cloud` pool.
3. The pool's monthly budget cap is not reached (or the user approved `override_budget`).
4. The project's `allowed_workers` includes it.
5. It has the capabilities the job needs: **images require `kimi`, `codex` or `luna`; `glm` is text-only.**
6. Privacy: `sensitive` → `data_policy: no_training` only (`glm`, `kimi`; `codex` only if the user turned training off); `local_only` → a local worker only. **No v1 profile is local**, so `local_only` jobs are refused — tell the user. Failover never relaxes privacy.
7. Quota forecast: a Codex profile forecast to exhaust its tightest window within the job's timeout is ranked last (`quota.rank_last`), not removed.

## Difficulty and risk tiers

| Tier | Definition | Default worker |
|---|---|---|
| **S** | ≤ ~3 files, mechanical or a well-trodden pattern, small blast radius | `glm` |
| **M** | One subsystem, clear spec, normal risk | `glm` (`codex` if correctness-critical) |
| **L** | Cross-cutting, subtle invariants, unknown root cause, concurrency, security or data-loss risk | `codex` |

Reasoning defaults scale with the tier (`effort_by_tier` in config; `list_workers` shows the live values). Override per job with `effort`.

| Worker | S | M | L | Levels |
|---|---|---|---|---|
| `codex` | `medium` | `medium` | `high` | low, medium, high, xhigh, max |
| `luna` | `max` | `max` | `max` | low, medium, high, xhigh, max |
| `glm` | `high` | `high` | `max` | low, high, max |
| `kimi` | `high` | `high` | `high` | low, high, max |

S jobs use the same level as M; only L reasons deepest. Deep levels are slow: one GLM `max` turn has produced 32k output tokens over ≈2 minutes, so raise `effort` on an S or M job only when it is subtle.

## Task-type priors (category → 1st, 2nd)

| Task type | Category | 1st | 2nd | Why |
|---|---|---|---|---|
| Debugging, failing tests, unknown root cause | `bugfix` | `codex` | `kimi` | Strict instruction following, sandboxed test loop, flat-rate iteration |
| Complex refactor or migration with invariants | `refactor`, `migration` | `codex` | `kimi` | Correctness is critical |
| Security-sensitive or data-loss risk | any (tier L) | `codex` | — | OS sandbox; add a cross-review (`mode: "review"` on another family) |
| Standard feature from a precise spec | `feature` | `glm` | `codex` | Strong, cheap; saves Codex quota |
| Frontend/UI from a written spec | `frontend` | `glm` | `kimi` | |
| UI from a mockup/screenshot, visual bug | `frontend` + images | `kimi` | `codex` | Multimodal; GLM can't see images |
| Tests for existing code | `tests` | `glm` | `codex` | |
| Bulk mechanical edits, docs | `docs` | `glm` | — | Cheapest per token |
| Large-repo exploration, code map (read-only) | `research` | `kimi` | `glm` | 1M context, agentic knowledge work |
| Long-horizon build (new subsystem, greenfield) | `feature` (tier L) | `kimi` or `codex` | `glm` | `codex` when exactness matters most |
| Data viz, dashboards | `data` | `kimi` | `glm` | Called out in the Kimi K3 model card |
| Infra / build / CI config | `infra` | `codex` | `glm` | Risky blast radius |
| Several small independent jobs at once (parallel sub-agents) | any (tier S/M) | `luna` | `glm` | Opt-in: dispatch one `luna` job per piece; max reasoning on a cheap model, no Ollama credits, light on Sol quota |
| Independent review of another worker's diff | `review` | `codex` (read-only) | `kimi` | A different model family catches different mistakes |

## Tie-breakers (in order)
1. Measured stats (below) → 2. current queue and load (`running/queued/max`) → 3. marginal cost: `codex` ($0 inside its window) → `glm` → `kimi`.

## Escalation ladder
After **2 failed rounds** on one worker, or immediately on a rate limit / budget block:
- `glm → kimi → codex → you (the user)`
- `kimi → codex → you`
- `codex → kimi → you`
- `luna → codex → kimi → you`

Error results carry `suggested_workers`, already filtered by availability and ordered by this ladder.

## Measured stats override (learning loop)
`list_workers({include_stats: true})` returns per worker and category: jobs, first-pass acceptance, average rounds, minutes, cost and Claude fix lines, plus `routing.measured_overrides`.
Once a category has **≥ 5 samples** and two workers' first-pass acceptance differs by **≥ 15 points**, prefer the measured winner over the priors above.

Categories: `feature, bugfix, refactor, tests, frontend, research, review, docs, infra, data, migration`.
