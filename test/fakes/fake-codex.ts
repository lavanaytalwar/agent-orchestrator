#!/usr/bin/env -S node --no-warnings
// Fake `codex exec --json` for integration tests. Emits events in the recorded Codex shape
// (test/contract/fixtures/codex) and follows a ```fake-worker {json}``` directive in the prompt.
import fs from "node:fs";
import crypto from "node:crypto";
import {
  acceptanceIds, applyEdits, buildReport, firstTime, loadSession, parseSpec, planSteps, saveSession, sleep, spawnGrandchild, verificationCommands,
  type Session,
} from "./common.ts";

const argv = process.argv.slice(2);
const emit = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  if (argv[0] === "--version") {
    process.stdout.write("codex-cli 0.172.0\n");
    return;
  }
  if (argv[0] === "login" && argv[1] === "status") {
    process.stdout.write("Logged in using ChatGPT\n");
    return;
  }
  if (argv[0] === "debug" && argv[1] === "models") {
    process.stdout.write(JSON.stringify({ models: [{ slug: "gpt-6.2-sol", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] }, { slug: "gpt-6-luna", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }, { effort: "max" }] }] }));
    return;
  }
  if (argv[0] !== "exec") {
    process.stderr.write(`fake-codex: unsupported args ${argv.join(" ")}\n`);
    process.exit(2);
  }
  const wt = flag("--cd")!;
  const finalFile = flag("--output-last-message");
  const resume = argv.includes("resume");
  const prompt = await readStdin();
  if (!wt || !finalFile || !argv.includes("--json") || !argv.includes("--output-schema")) {
    process.stderr.write("fake-codex: missing required flags\n");
    process.exit(2);
  }
  if (!argv.includes('approval_policy="never"') || !argv.includes("sandbox_workspace_write.exclude_slash_tmp=true")) {
    process.stderr.write("fake-codex: sandbox flags missing\n");
    process.exit(2);
  }

  let session: Session;
  const threadId = resume ? argv[argv.length - 2]! : crypto.randomUUID();
  const existing = resume ? loadSession(threadId) : null;
  if (resume && !existing) {
    emit({ type: "error", message: `no rollout found for thread id ${threadId}` });
    process.exit(1);
  }
  const directive = parseSpec(prompt);
  if (existing) {
    session = existing;
    if (directive) session.spec = { ...session.spec, ...directive };
  } else {
    session = { id: threadId, acIds: acceptanceIds(prompt), commands: verificationCommands(prompt), steps: planSteps(prompt), turns: 0, spec: directive ?? {} };
  }
  session.turns++;
  saveSession(session);
  const spec = session.spec;
  const scenario = spec.scenario ?? "success";
  const isRepair = /Your final report was invalid/.test(prompt);

  emit({ type: "thread.started", thread_id: threadId });
  emit({ type: "turn.started" });
  emit({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Working on the work order." } });
  if (spec.spawn_child) spawnGrandchild();

  if (scenario === "rate_limit") {
    emit({ type: "error", message: "You've hit your usage limit. Upgrade to Pro or try again in 2 hours." });
    emit({ type: "turn.failed", error: { message: "You've hit your usage limit. Upgrade to Pro or try again in 2 hours." } });
    process.exit(1);
  }
  if (scenario === "auth") {
    emit({ type: "error", message: "Not logged in. Please run codex login." });
    emit({ type: "turn.failed", error: { message: "Not logged in" } });
    process.exit(1);
  }
  if (scenario === "crash" || (scenario === "crash_once" && firstTime(wt))) {
    process.stderr.write("thread 'main' panicked: fake crash\n");
    process.exit(3);
  }
  if (scenario === "stall") {
    await sleep(3_600_000);
  }
  if (spec.sleep_s) await sleep(spec.sleep_s * 1000);

  let files: { path: string; change: string; purpose: string }[] = [];
  if (!isRepair) {
    const edits = session.turns > 1 && spec.revision_edits ? spec.revision_edits : spec.edits ?? [];
    files = applyEdits(wt, edits);
    for (const [i, cmd] of session.commands.entries()) {
      const id = `item_${i + 1}`;
      emit({ type: "item.started", item: { id, type: "command_execution", command: `/bin/zsh -lc '${cmd}'`, aggregated_output: "", exit_code: null, status: "in_progress" } });
      emit({ type: "item.completed", item: { id, type: "command_execution", command: `/bin/zsh -lc '${cmd}'`, aggregated_output: "ok\n", exit_code: 0, status: "completed" } });
    }
  }
  let final: string;
  if ((scenario === "invalid_report" || scenario === "invalid_then_repair") && !isRepair) final = '{"status":"completed","summary":"done"}';
  else if (scenario === "invalid_report" && isRepair) final = "I fixed the report. PINEAPPLE";
  else final = JSON.stringify(buildReport(session, files));
  emit({ type: "item.completed", item: { id: "item_99", type: "agent_message", text: final } });
  fs.writeFileSync(finalFile, final);
  emit({ type: "turn.completed", usage: { input_tokens: 12000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 400, reasoning_output_tokens: 50 } });
  process.exit(spec.exit_code ?? 0);
}

main().catch((err) => {
  process.stderr.write(`fake-codex: ${(err as Error).stack}\n`);
  process.exit(1);
});
