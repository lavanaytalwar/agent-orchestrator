#!/usr/bin/env -S node --no-warnings
// Fake `opencode run --format json` for integration tests. Emits events in the recorded OpenCode
// shape (test/contract/fixtures/opencode), honours the generated OPENCODE_CONFIG_CONTENT deny rules
// (last matching rule wins), and follows a ```fake-worker {json}``` directive in the prompt.
import fs from "node:fs";
import {
  acceptanceIds, applyEdits, buildReport, firstTime, loadSession, newId, parseSpec, planSteps, saveSession, sleep, spawnGrandchild, verificationCommands,
  type Session,
} from "./common.ts";

const argv = process.argv.slice(2);
const emit = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify({ timestamp: Date.now(), ...o }) + "\n");
const flagAll = (name: string) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]!] : []));
const flag = (name: string) => flagAll(name)[0];

function wildcard(input: string, pattern: string): boolean {
  return new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "s").test(input);
}

/** Evaluate the generated agent permission for a bash command (last match wins). */
function bashAllowed(cmd: string): { allowed: boolean; rules: { permission: string; pattern: string; action: string }[] } {
  const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}") as { agent?: Record<string, { permission?: { bash?: Record<string, string> } }> };
  const agent = flag("--agent") ?? "orch-worker";
  const bash = cfg.agent?.[agent]?.permission?.bash ?? {};
  const rules = Object.entries(bash).map(([pattern, action]) => ({ permission: "bash", pattern, action }));
  let action = "allow";
  for (const r of rules) if (wildcard(cmd, r.pattern)) action = r.action;
  return { allowed: action === "allow", rules };
}

async function main(): Promise<void> {
  if (argv[0] === "--version") return void process.stdout.write("1.18.32\n");
  if (argv[0] === "auth" && argv[1] === "list") return void process.stdout.write("Credentials\n●  Ollama Cloud api\n");
  if (argv[0] === "models") return void process.stdout.write("ollama-cloud/glm-5.3\nollama-cloud/kimi-k3\n");
  if (argv[0] === "debug" && argv[1] === "paths") return void process.stdout.write(`data       ${process.env.HOME}/.local/share/opencode\ntmp        ${process.env.TMPDIR ?? "/tmp"}/opencode\n`);
  if (argv[0] === "debug" && argv[1] === "agent") {
    // Same shape as `opencode debug agent <name>` (verified on 1.18.32): built-in defaults first, then
    // the configured agent's rules in order (last match wins).
    const name = argv[2]!;
    const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}") as { agent?: Record<string, { mode?: string; permission?: Record<string, unknown> }> };
    const agent = cfg.agent?.[name];
    if (!agent) {
      process.stdout.write(`Agent ${name} not found, run 'opencode agent list' to get an agent list\n`);
      process.exit(1);
    }
    const data = `${process.env.HOME}/.local/share/opencode`;
    const rules: { permission: string; pattern: string; action: string }[] = [
      { permission: "*", action: "allow", pattern: "*" },
      { permission: "doom_loop", action: "ask", pattern: "*" },
      { permission: "external_directory", pattern: "*", action: "ask" },
      { permission: "external_directory", pattern: `${data}/tool-output/*`, action: "allow" },
      { permission: "question", action: "deny", pattern: "*" },
      { permission: "read", pattern: "*", action: "allow" },
      { permission: "read", pattern: "*.env", action: "ask" },
      { permission: "read", pattern: "*.env.*", action: "ask" },
      { permission: "read", pattern: "*.env.example", action: "allow" },
    ];
    for (const [perm, v] of Object.entries(agent.permission ?? {})) {
      if (typeof v === "string") rules.push({ permission: perm, pattern: "*", action: v });
      else for (const [pattern, action] of Object.entries(v as Record<string, string>)) rules.push({ permission: perm, pattern, action });
    }
    rules.push({ permission: "external_directory", pattern: `${data}/tool-output/*`, action: "allow" });
    return void process.stdout.write(JSON.stringify({ name, mode: agent.mode ?? "primary", permission: rules }, null, 2) + "\n");
  }
  if (argv[0] !== "run") {
    process.stderr.write(`fake-opencode: unsupported args ${argv.join(" ")}\n`);
    process.exit(2);
  }
  if (process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1" || !process.env.OPENCODE_CONFIG_CONTENT) {
    process.stderr.write("fake-opencode: isolation env missing\n");
    process.exit(2);
  }
  const wt = flag("--dir")!;
  const model = flag("--model") ?? "";
  let prompt = argv[1] ?? "";
  if (prompt === "Execute the attached work order exactly.") prompt = fs.readFileSync(flagAll("--file")[0]!, "utf8");
  const resumeId = flag("--session");
  if (model.includes("no-such-model")) {
    emit({ type: "error", sessionID: newId("ses_"), error: { name: "UnknownError", data: { message: "Unexpected server error. Check server logs for details." } } });
    process.exit(1);
  }

  const directive = parseSpec(prompt);
  let session: Session;
  const existing = resumeId ? loadSession(resumeId) : null;
  if (existing) {
    session = existing;
    if (directive) session.spec = { ...session.spec, ...directive };
  } else {
    session = { id: resumeId ?? newId("ses_fake"), acIds: acceptanceIds(prompt), commands: verificationCommands(prompt), steps: planSteps(prompt), turns: 0, spec: directive ?? {} };
  }
  session.turns++;
  saveSession(session);
  const spec = session.spec;
  const scenario = spec.scenario ?? "success";
  const isRepair = /Your final report was invalid/.test(prompt);
  const sid = session.id;
  const part = (o: Record<string, unknown>) => ({ id: newId("prt_"), messageID: "msg_fake", sessionID: sid, ...o });

  if (scenario === "rate_limit") {
    emit({ type: "error", sessionID: sid, error: { name: "APIError", data: { message: "you (fake) have reached your session usage limit, add usage credits: https://ollama.com/settings", statusCode: 429, isRetryable: true } } });
    process.exit(1);
  }
  if (scenario === "budget") {
    emit({ type: "error", sessionID: sid, error: { name: "APIError", data: { message: "payment required: insufficient credit balance", statusCode: 402, isRetryable: false } } });
    process.exit(1);
  }
  if (scenario === "crash" || (scenario === "crash_once" && firstTime(wt))) {
    process.stderr.write("fake opencode crashed\n");
    process.exit(3);
  }
  emit({ type: "step_start", sessionID: sid, part: part({ type: "step-start" }) });
  if (spec.spawn_child) spawnGrandchild();
  if (scenario === "stall") await sleep(3_600_000);
  if (spec.sleep_s) await sleep(spec.sleep_s * 1000);

  let files: { path: string; change: string; purpose: string }[] = [];
  if (!isRepair) {
    const edits = session.turns > 1 && spec.revision_edits ? spec.revision_edits : spec.edits ?? [];
    files = applyEdits(wt, edits);
    for (const f of files) {
      emit({ type: "tool_use", sessionID: sid, part: part({ type: "tool", tool: f.change === "added" ? "write" : "edit", state: { status: "completed", input: { filePath: `${wt}/${f.path}` }, output: "Edit applied successfully." } }) });
    }
    for (const cmd of spec.try_commands ?? []) {
      const p = bashAllowed(cmd);
      if (p.allowed) {
        emit({ type: "tool_use", sessionID: sid, part: part({ type: "tool", tool: "bash", state: { status: "completed", input: { command: cmd }, metadata: { exit: 0, output: "" } } }) });
      } else {
        emit({
          type: "tool_use", sessionID: sid,
          part: part({ type: "tool", tool: "bash", state: { status: "error", input: { command: cmd }, error: `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(p.rules)}` } }),
        });
      }
    }
    for (const cmd of session.commands) {
      emit({ type: "tool_use", sessionID: sid, part: part({ type: "tool", tool: "bash", state: { status: "completed", input: { command: cmd }, metadata: { exit: 0, output: "ok\n" } } }) });
    }
    emit({ type: "step_finish", sessionID: sid, part: part({ type: "step-finish", reason: "tool-calls", tokens: { total: 10500, input: 1000, output: 300, reasoning: 0, cache: { write: 0, read: 9200 } }, cost: 0.0050 }) });
    emit({ type: "step_start", sessionID: sid, part: part({ type: "step-start" }) });
  }
  let text: string;
  if ((scenario === "invalid_report" || scenario === "invalid_then_repair") && !isRepair) text = "All done! Everything works.";
  else if (scenario === "invalid_report" && isRepair) text = "Sorry, here it is: {not json}";
  else text = "Finished.\n\n```json\n" + JSON.stringify(buildReport(session, files)) + "\n```";
  emit({ type: "text", sessionID: sid, part: part({ type: "text", text }) });
  emit({ type: "step_finish", sessionID: sid, part: part({ type: "step-finish", reason: "stop", tokens: { total: 11000, input: 800, output: 200, reasoning: 0, cache: { write: 0, read: 10000 } }, cost: 0.0045 }) });
  process.exit(spec.exit_code ?? 0);
}

main().catch((err) => {
  process.stderr.write(`fake-opencode: ${(err as Error).stack}\n`);
  process.exit(1);
});
