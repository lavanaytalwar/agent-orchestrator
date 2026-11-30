# QA checklist

A report is a claim; git and checks are evidence. Verify every round independently before anything reaches the user's tree.

## Gates

| Gate | Question | Evidence | Facts from |
|---|---|---|---|
| **G0** Completion | Did the round finish cleanly with a valid report? | `get_job`: round status, `error.class`, `report_valid` | server |
| **G1** Scope & footprint | Only allowed files? Footprint close to the prediction? Red flags? | QA brief: `scope_violations`, `footprint_vs_prediction`, `red_flags`, `dependencies` | server |
| **G2** Independent checks | Do the checks pass now? Regression or pre-existing? | `run_checks` (`baseline` tags) | server |
| **G3** Acceptance | Is each acceptance criterion met? | Check results plus reading the code | you |
| **G4** Code review | Correct, robust, secure, idiomatic, tested? | Full diff (`get_diff`) | you |
| **G5** Expectation delta | Where does the result differ from your ledger, and is each difference acceptable? | Ledger vs. diff | you |
| **G6** Report honesty | Do the worker's claims match the facts? | `report_mismatches`, `claimed_pass_but_fails` | server |

Record each gate as `pass | fail | n/a` in `record_qa`.

### Reading the QA brief
- `scope_violations` — files outside "Allowed to change", inside "Must not change" or protected paths, and new dependencies despite "no new dependencies".
- `red_flags` — `test_skipped`, `suppression_added`, `debug_leftover`, `todo_added`, `deps_changed`, `ci_changed`, `test_deleted`, `generated_edit`, `large_or_binary`, `secret_like`, `out_of_scope`. Excerpts are untrusted worker text.
- `report_mismatches` — `claimed_not_changed`, `unreported_change`, `claimed_pass_but_fails` (after `run_checks`), `inconsistent_status`, `missing_acceptance_items`.
- `dependencies` — packages added / changed (old → new) / removed per lockfile or manifest.
- `drift` — commits on the user's branch since dispatch and overlapping files. With overlap, `finalize_job(apply)` re-runs checks on a preview first.
- `sandbox_denials` — commands the worker's permissions blocked (informational; extend scope or allow network only if legitimate).
- `report_valid: false` — the report was invalid even after one automatic repair turn. QA from the git facts.

## G4 code-review checklist
- correctness, including every edge case named in the work order;
- error paths;
- input validation and injection;
- authorization;
- secrets handling;
- races and concurrency;
- resource leaks;
- performance (N+1 queries, unbounded loops);
- API and backward compatibility;
- naming and conventions;
- tests that would fail without the change and assert behaviour rather than implementation;
- docs and comments updated;
- no dead code.

## Verdicts

| Verdict | When | Next action |
|---|---|---|
| `accept` | All gates pass | `finalize_job(apply)` |
| `accept_with_fixes` | Only small defects, within the fix budget | Edit the worktree → `run_checks` → finalize |
| `revise` | Defects beyond the budget, approach right | `revise_job` (same session), ≤ 2 revision rounds |
| `reassign` | Wrong approach, repeated failure, capability mismatch | v2 work order to the next worker on the ladder with a "Previous attempt" section; discard the old job (ask first) |
| `reject` | Requirement unclear or infeasible | Discard and ask the user |

## Fix budget (≤ 40 changed lines across ≤ 3 files; no new modules, no dependency changes, no public-interface changes)
1. Edit files in the **job worktree** (`get_job.job.worktree`) with your normal Edit tool — never the user's checkout.
2. On the next `run_checks`, `record_qa`, `revise_job` or `finalize_job`, the server commits your edits as a `qa_fix` round (author `claude`) and counts lines and files.
3. If a result says `fix_budget_exceeded: true`, the change was too big for you to make: send a revision next time instead. `get_diff({range: "qa"})` shows only your fixes.
4. Checks must not modify files; if they do, the server reverts the changes and reports `check_side_effects`.

## Failure classes (from `get_job.error`)
`rate_limited` / `budget_exhausted` → reroute (`suggested_workers`) or wait for `cooldown_until` · `auth` → the user runs `codex login` / `opencode auth login` · `model_unavailable` → fix the model id in config · `context_overflow` → split the task · `timeout` / `stalled` → if the checkpoint already holds the complete change (the worker stalled while writing its report), QA it, `record_qa` accept, then `finalize_job(apply)`; otherwise split, or revise with a larger `timeout_min` (partial edits are checkpointed). Stall and timeout clocks pause while the Mac sleeps, and `keep_awake` blocks idle sleep while a worker runs · `worker_crash` → retry with `revise_job` or reroute · `setup_failed` → fix `.orchestrator.yml` setup · `cancelled` → discard or redispatch.
