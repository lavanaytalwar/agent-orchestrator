# Revision orders

Send with `revise_job({job_id, revision_order})`. The worker resumes its own session, so you do not need to repeat the
original work order — but every defect must stand on its own. The server prepends the list of files you changed in
`qa_fix` rounds with an instruction not to revert them.

```markdown
# Revision order: <job_id> round <n+1>

## Verdict so far
<one paragraph: what is good, what must change>

## Defects (fix all; nothing else)
1. **[major] `src/middleware/rateLimit.ts:42`**
   - Expected: `Retry-After` is an integer number of seconds ≥ 1
   - Actual: fractional value (`12.4`)
   - Required change: `Math.max(1, Math.ceil(msLeft / 1000))`
   - Re-verify: `pnpm vitest run tests/middleware/rateLimit.test.ts`
2. ...

## Do not change
<files and behaviour that are already accepted>

## Verification commands
```bash
<the full list again>
```
```

Rules (FR-QA-7): number each defect; give its location as `path:line`; state expected vs actual behaviour, the exact change required, and the commands that must pass again. Severity ∈ `blocker | major | minor | nit`.
The limit is 2 revision rounds per job; after that, reassign or escalate. `override_round_limit: "<reason>"` only after the user agreed.

# Reassignment (verdict `reassign`)

Dispatch a **new job** to the next worker on the ladder (`routing.md`). Copy the original work order, fix what made it fail, and add:

```markdown
## Previous attempt
- Worker: glm · job j-261125-7qk2 · 2 rounds
- What went wrong: <the approach or the specific failure, factually>
- Keep: <anything correct worth reusing, by path>
- Avoid: <what not to do again>
```

Then ask the user before discarding the old job with `finalize_job({job_id, action: "discard"})` (or keep it with `action: "branch"` for reference).
