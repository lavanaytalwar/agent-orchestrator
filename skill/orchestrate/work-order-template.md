# Work-order template

The server parses **Scope** (backticked paths/globs) into the machine-enforced scope and runs **Verification commands**
as checks named `wo-1`, `wo-2`, … in order (merged with the project's `.orchestrator.yml` checks, de-duplicated by command).
Work orders must be self-contained: the worker never sees the conversation and cannot open links — inline any spec text.

````markdown
# Work order: <imperative title, ≤ 80 chars>

## Objective
<1–3 sentences describing the outcome, observable from outside the code.>

## Context
- Stack: <language, framework, versions>
- Relevant files:
  - `src/server/app.ts`: Express app; middleware registered at lines 40–62.
  - `src/config/index.ts`: typed config loader; new keys go in `AppConfig`.
- Conventions: <error handling, logging, naming, test framework and file pattern>
- Background: <why; inline any spec text>

## Scope
- Allowed to change: `src/middleware/**`, `src/config/index.ts`, `tests/middleware/**` (new)
- Must not change: `package.json`, `pnpm-lock.yaml`, `src/routes/**`, `.github/**`
- New files: `src/middleware/rateLimit.ts` (new), `tests/middleware/rateLimit.test.ts` (new)

## Plan
1. **Config.** In `src/config/index.ts`, add `rateLimit: { windowMs: number; max: number }` to `AppConfig`.
   Default to `{ windowMs: 60000, max: 100 }`. Read from `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX`.
   - Check: `pnpm tsc --noEmit`
2. **Middleware.** Create `src/middleware/rateLimit.ts` implementing the contract below.
3. **Wire-up.** In `src/server/app.ts`, register the limiter before routes (after line 47). Do not move `express.json()`.
4. **Tests.** Create `tests/middleware/rateLimit.test.ts` covering AC1–AC3 with an injected clock.

## Interfaces & contracts
```ts
export function createRateLimiter(opts: { windowMs: number; max: number; now?: () => number }): RequestHandler;
```
- Key: `req.ip`. Fixed window. Over the limit → `429`, body `{"error":"rate_limited"}`, header `Retry-After: <integer seconds ≥ 1>`.
- Edge cases: the first request in a new window resets the count; `max = 0` blocks every request.

## Constraints
- No new dependencies. No network access needed.
- Do not edit existing tests. Do not add skips or lint/type suppressions.
- Keep the public exports of `src/server/app.ts` unchanged. Named exports only; 2-space indent.

## Acceptance criteria
- AC1: The 101st request from one IP inside a window gets 429 with an integer `Retry-After`.
  Verify: `pnpm vitest run tests/middleware/rateLimit.test.ts`
- AC2: Typecheck is clean.
  Verify: `pnpm tsc --noEmit`
- AC3: The existing suite still passes.
  Verify: `pnpm vitest run`

## Verification commands
```bash
pnpm vitest run tests/middleware/rateLimit.test.ts
pnpm tsc --noEmit
pnpm vitest run
```

## Pitfalls
- `app.ts` registers `express.json()` after the routes for legacy reasons. Leave it there.

## Stop conditions
- If `req.ip` is undefined in tests because of proxy settings, report `blocked`. Do not change `trust proxy`.
````

The server appends the worker preamble, any `context_files`, your `shared: true` expectations (as “Additional acceptance notes”) and the harness-specific report contract. The exact prompt of every round is stored as `round-N/prompt.md`.

## Expectation ledger (`expectations`, ≥ 1 item)

Your prediction of a correct result. `shared: true` items are copied into the prompt; `shared: false` items stay private and act as QA probes.

```json
[
  {"id":"E1","type":"interface","statement":"src/middleware/rateLimit.ts exports createRateLimiter(opts) returning an Express RequestHandler","verify":"inspect","shared":true},
  {"id":"E2","type":"behavior","statement":"101st request in a window → 429 + integer Retry-After ≥ 1","verify":"check:wo-1","shared":true},
  {"id":"E3","type":"non_change","statement":"package.json and pnpm-lock.yaml unchanged","verify":"diff","shared":true},
  {"id":"E4","type":"footprint","statement":"≈4 files, ≈150 added lines","verify":"diff","shared":false},
  {"id":"E5","type":"design","statement":"Fixed-window Map keyed by req.ip with lazy cleanup; no setInterval","verify":"inspect","shared":false}
]
```
- `type` ∈ `interface | behavior | file | non_change | check | footprint | design | doc`
- `verify` ∈ `inspect | diff | check:<name> | cmd:<command>`
- Write the footprint as “≈N files, ≈M added lines” — the QA brief compares it with the real diff.
- QA result per item: `met | partial | missed | diverged_ok`.

## Linter rules (errors block dispatch; warnings are returned)

| Rule | Level | Check |
|---|---|---|
| WO001 | error | All sections present: Objective, Context, Scope, Plan, Interfaces & contracts, Constraints, Acceptance criteria, Verification commands, Stop conditions |
| WO002 | error | Plan has at least one numbered step |
| WO003 | error | At least one acceptance criterion, each with a `Verify:` line |
| WO004 | error | Each backticked path exists in the base snapshot unless marked `(new)`; globs match ≥ 1 file (deny-list entries are exempt) |
| WO005 | error | `npm run X` / `pnpm X` scripts exist in package.json (`pnpm <bin>` with no script or dependency is a warning) |
| WO006 | error | Images attached for a text-only profile |
| WO007 | error | `implement` mode with no "Allowed to change" entries |
| WO008 | error | Expectation ledger empty or ids not unique |
| WO009 | error | Over 200k characters |
| WO010 | error | Secret-like string present |
| WO101 | warn | Vague phrasing: “as needed”, “etc.”, “appropriately”, “and so on”, “TBD”, “if necessary” |
| WO102 | warn | `network: false` but the plan mentions install/fetch commands |
| WO103 | warn | An acceptance criterion's `Verify:` command is missing from Verification commands |
| WO104 | warn | Over 40k characters |
| WO105 | warn | Tier L without a Pitfalls section |
| WO106 | warn | “Allowed to change” contains `**` at the repo root |

## Read-only jobs
- `mode: "research"`: a code map or investigation. Scope may be empty; findings come back in `report.summary`.
- `mode: "review"` with `review_of: "<job_id>"`: the worktree is created at that job's latest checkpoint and the prompt includes the review range and the G4 checklist. Prefer a different model family than the author.
