import fs from "node:fs";
import path from "node:path";
import type { Expectation, Mode } from "../core/types.js";
import { pkgRoot } from "../util/paths.js";
import { REPORT_JSON_SCHEMA } from "./report.js";

export const DEFAULT_PREAMBLE = `You are a worker agent executing a work order from an engineering orchestrator.
Non-negotiable rules:
1. Do exactly what the work order specifies. No extra features, refactors, renames or reformatting outside its scope.
2. Work only inside the current directory. Never run git commit, push, reset, checkout, switch, rebase, merge, stash or clean.
3. Do not add, remove or upgrade dependencies unless the work order lists them.
4. Do not weaken tests, add skips, or add lint/type suppressions unless the work order says so.
5. If anything is ambiguous, contradictory or impossible, stop and report status "blocked" with the exact question. Do not guess.
6. Before finishing, run every command under "Verification commands" and report the real exit codes.
   Never claim a command passed unless you ran it in this session.
7. Your final message must be the report described at the end of this prompt.`;

const READ_ONLY_NOTE = `This is a READ-ONLY job (mode: {mode}). Do not create, modify or delete any file.
Put your complete findings in the report's "summary" field as Markdown, and leave "files_changed" empty.`;

export function loadPreamble(): string {
  try {
    return fs.readFileSync(path.join(pkgRoot(), "config", "worker-preamble.md"), "utf8").trim();
  } catch {
    return DEFAULT_PREAMBLE;
  }
}

/** Harness-specific report contract (§8.4). */
export function reportContract(harness: "codex" | "opencode", acceptanceIds: string[]): string {
  const ids = acceptanceIds.length ? acceptanceIds.join(", ") : "every acceptance criterion";
  const fields = [
    "- status: completed | partial | blocked | failed",
    "- summary: what you did (research/review: the full findings in Markdown)",
    "- steps: one entry per plan step: {step: <number>, status: done | skipped | failed, notes}",
    "- files_changed: {path, change: added | modified | deleted | renamed, purpose} for every file you changed",
    "- commands_run: {command, exit_code (integer, or null if it never finished), result} for every verification command you ran",
    `- acceptance: {id, met: true | false, evidence} for each of ${ids}`,
    "- deviations: {what, why} for anything you did differently from the work order",
    "- assumptions: strings",
    "- open_questions: strings",
    "Every field is required; use an empty array when nothing applies.",
  ].join("\n");
  if (harness === "codex") {
    return `## Final report\nYour final message must be one JSON object; its schema is enforced. Fields:\n${fields}`;
  }
  return (
    `## Final report\nEnd your final message with exactly one fenced \`json\` block containing only the report object. Fields:\n${fields}\n\n` +
    "JSON schema of the report object:\n```json\n" +
    JSON.stringify(REPORT_JSON_SCHEMA) +
    "\n```"
  );
}

export interface PromptParts {
  jobId: string;
  round: number;
  mode: Mode;
  harness: "codex" | "opencode";
  body: string;
  preamble?: string;
  contextFiles?: string[];
  changedByOrchestrator?: string[];
  sharedExpectations?: Expectation[];
  acceptanceIds?: string[];
  reviewRange?: { base: string; head: string };
  reviewChecklist?: string;
}

/** Final prompt = header + preamble + context + work/revision order + shared expectations + report contract (FR-WO-4). */
export function assemblePrompt(p: PromptParts): string {
  const out: string[] = [];
  out.push(`# ORCHESTRATOR WORK ORDER ${p.jobId} · round ${p.round} · mode ${p.mode}`);
  out.push(p.preamble ?? loadPreamble());
  if (p.mode !== "implement") out.push(READ_ONLY_NOTE.replace("{mode}", p.mode));
  if (p.reviewRange) {
    out.push(
      `Review range: the change under review is \`git diff ${p.reviewRange.base}..${p.reviewRange.head}\` in this repository. ` +
        "Read the full diff and the surrounding code, then report your findings.",
    );
    if (p.reviewChecklist) out.push(`Review checklist:\n${p.reviewChecklist}`);
  }
  if (p.contextFiles?.length) out.push(`Read these files first:\n${p.contextFiles.map((f) => `- ${f}`).join("\n")}`);
  if (p.changedByOrchestrator?.length) {
    out.push(
      `Orchestrator changed these files since your last turn; do not revert them:\n${p.changedByOrchestrator.map((f) => `- ${f}`).join("\n")}`,
    );
  }
  out.push("---");
  out.push(p.body.trim());
  const shared = (p.sharedExpectations ?? []).filter((e) => e.shared);
  if (shared.length) {
    out.push(`## Additional acceptance notes\n${shared.map((e) => `- ${e.id} (${e.type}): ${e.statement}`).join("\n")}`);
  }
  out.push("---");
  out.push(reportContract(p.harness, p.acceptanceIds ?? []));
  return out.join("\n\n") + "\n";
}
