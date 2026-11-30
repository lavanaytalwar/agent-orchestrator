import type { NormalizedEvent, ParseState } from "../adapter.js";

const DENIAL_RE = /operation not permitted|read-only file system|permission denied|sandbox/i;

interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
  message?: string;
  changes?: { path?: string }[];
  items?: { text?: string }[];
  server?: string;
  tool?: string;
  query?: string;
}

/**
 * Codex `exec --json` line → normalized events (§10.3 event mapping). Tolerant:
 * unparseable or unknown lines become `unknown`, never an exception.
 */
export function parseCodexLine(line: string, state: ParseState): NormalizedEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(trimmed);
  } catch {
    return [{ kind: "unknown", raw: trimmed.slice(0, 500) }];
  }
  if (!o || typeof o !== "object") return [{ kind: "unknown", raw: trimmed.slice(0, 500) }];
  state.eventCount++;
  switch (o.type) {
    case "thread.started": {
      const id = String(o.thread_id ?? "");
      if (!id) return [{ kind: "unknown", raw: trimmed.slice(0, 500) }];
      state.sessionId = id;
      return [{ kind: "session", sessionId: id }];
    }
    case "turn.started":
      return [{ kind: "turn_start" }];
    case "turn.completed": {
      const u = (o.usage ?? {}) as Record<string, number>;
      const input = Number(u.input_tokens ?? 0);
      const cached = Number(u.cached_input_tokens ?? 0);
      const output = Number(u.output_tokens ?? 0);
      const reasoning = Number(u.reasoning_output_tokens ?? 0);
      state.usage.input += input;
      state.usage.cached += cached;
      state.usage.output += output;
      state.usage.reasoning += reasoning;
      state.turnCompleted = true;
      return [{ kind: "usage", input, cached, output, reasoning }];
    }
    case "turn.failed": {
      state.turnFailed = true;
      const msg = String((o.error as { message?: string } | undefined)?.message ?? "turn failed");
      state.errors.push({ message: msg });
      return [{ kind: "error", message: msg }];
    }
    case "error": {
      const msg = String(o.message ?? "error");
      state.errors.push({ message: msg });
      return [{ kind: "error", message: msg }];
    }
    case "item.started":
    case "item.updated":
    case "item.completed":
      return mapItem((o.item ?? {}) as CodexItem, o.type, state, trimmed);
    default:
      return [{ kind: "unknown", raw: trimmed.slice(0, 500) }];
  }
}

function mapItem(item: CodexItem, evType: string, state: ParseState, raw: string): NormalizedEvent[] {
  const done = evType === "item.completed";
  switch (item.type) {
    case "agent_message": {
      if (!done) return [];
      const text = String(item.text ?? "");
      state.messages.push(text);
      return [{ kind: "message", text }];
    }
    case "reasoning":
      return done ? [{ kind: "reasoning", text: String(item.text ?? "") }] : [];
    case "command_execution": {
      const command = String(item.command ?? "");
      const id = String(item.id ?? command);
      if (!done) {
        if (evType === "item.started") state.commandsInFlight.add(id);
        return evType === "item.started" ? [{ kind: "command", command, status: "started" }] : [];
      }
      state.commandsInFlight.delete(id);
      const exit = item.exit_code;
      const ok = exit === 0 && item.status !== "failed" && item.status !== "declined";
      if (!ok && DENIAL_RE.test(String(item.aggregated_output ?? ""))) {
        state.denials.push({ tool: "shell", detail: command.slice(0, 300) });
      }
      const ev: NormalizedEvent = { kind: "command", command, status: ok ? "ok" : "failed" };
      if (typeof exit === "number") ev.exitCode = exit;
      return [ev];
    }
    case "file_change": {
      if (!done) return [];
      const paths = (item.changes ?? []).map((c) => String(c.path ?? "")).filter(Boolean);
      for (const p of paths) state.fileChanges.add(p);
      return [{ kind: "file_change", paths }];
    }
    case "mcp_tool_call":
      return [{ kind: "tool", name: `mcp:${item.server ?? "?"}/${item.tool ?? "?"}`, status: String(item.status ?? evType) }];
    case "web_search":
      return [{ kind: "tool", name: "web_search", status: String(item.status ?? evType), detail: item.query }];
    case "todo_list":
      return [{ kind: "plan", items: (item.items ?? []).map((i) => String(i.text ?? "")) }];
    case "error": {
      // A warning such as missing model metadata; not a run failure by itself.
      const msg = String(item.message ?? "warning");
      state.warnings.push(msg);
      return done ? [{ kind: "error", message: msg }] : [];
    }
    default:
      return [{ kind: "unknown", raw: raw.slice(0, 500) }];
  }
}
