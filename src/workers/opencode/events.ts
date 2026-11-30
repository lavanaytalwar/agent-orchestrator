import type { NormalizedEvent, ParseState } from "../adapter.js";

const DENIED_RE = /prevents you from using this specific tool call|rule which prevents|permission denied by rule/i;
const EDIT_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch"]);

interface ToolState {
  status?: string;
  input?: Record<string, unknown>;
  output?: unknown;
  error?: unknown;
  metadata?: { exit?: number; output?: string } | null;
  title?: string;
}

function patchPaths(input: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  if (!input) return out;
  if (typeof input.filePath === "string") out.push(input.filePath);
  if (typeof input.path === "string") out.push(input.path);
  const text = typeof input.patchText === "string" ? input.patchText : typeof input.patch === "string" ? input.patch : "";
  const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1]!.trim());
  return out;
}

/**
 * OpenCode `run --format json` line → normalized events (§10.4 event mapping).
 * Every event carries `type`, `timestamp`, `sessionID`; all except `error` carry `part`.
 */
export function parseOpencodeLine(line: string, state: ParseState): NormalizedEvent[] {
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
  const out: NormalizedEvent[] = [];
  const sid = typeof o.sessionID === "string" ? o.sessionID : undefined;
  if (sid && state.sessionId !== sid) {
    state.sessionId = sid;
    out.push({ kind: "session", sessionId: sid });
  }
  const part = (o.part ?? {}) as Record<string, unknown>;
  switch (o.type) {
    case "step_start":
      state.steps.push([]);
      out.push({ kind: "turn_start" });
      return out;
    case "text": {
      const text = String(part.text ?? "");
      if (!state.steps.length) state.steps.push([]);
      state.steps[state.steps.length - 1]!.push(text);
      state.messages.push(text);
      out.push({ kind: "message", text });
      return out;
    }
    case "reasoning":
      out.push({ kind: "reasoning", text: String(part.text ?? "") });
      return out;
    case "tool_use": {
      const tool = String(part.tool ?? "tool");
      const st = (part.state ?? {}) as ToolState;
      const status = String(st.status ?? "unknown");
      const errText = typeof st.error === "string" ? st.error : st.error ? JSON.stringify(st.error) : "";
      const denied = status === "error" && DENIED_RE.test(errText);
      if (tool === "bash") {
        const command = String(st.input?.command ?? st.title ?? "");
        const exit = typeof st.metadata?.exit === "number" ? st.metadata.exit : undefined;
        if (denied) state.denials.push({ tool, detail: command.slice(0, 300) });
        const ok = status === "completed" && (exit === undefined || exit === 0);
        const ev: NormalizedEvent = { kind: "command", command, status: ok ? "ok" : "failed" };
        if (exit !== undefined) ev.exitCode = exit;
        out.push(ev);
        if (denied) out.push({ kind: "tool", name: "bash", status: "denied", detail: command.slice(0, 200) });
        return out;
      }
      if (EDIT_TOOLS.has(tool) && status === "completed") {
        const paths = patchPaths(st.input);
        for (const p of paths) state.fileChanges.add(p);
        out.push({ kind: "file_change", paths });
        return out;
      }
      const detail = typeof st.input?.filePath === "string" ? st.input.filePath : typeof st.input?.pattern === "string" ? st.input.pattern : undefined;
      if (denied) state.denials.push({ tool, detail: String(detail ?? "").slice(0, 300) });
      out.push({ kind: "tool", name: tool, status: denied ? "denied" : status, detail: detail as string | undefined });
      return out;
    }
    case "step_finish": {
      const tokens = (part.tokens ?? {}) as { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
      const cacheRead = Number(tokens.cache?.read ?? 0);
      const cacheWrite = Number(tokens.cache?.write ?? 0);
      const input = Number(tokens.input ?? 0) + cacheRead + cacheWrite;
      const output = Number(tokens.output ?? 0);
      const reasoning = Number(tokens.reasoning ?? 0);
      const cost = typeof part.cost === "number" ? part.cost : undefined;
      state.usage.input += input;
      state.usage.cached += cacheRead;
      state.usage.output += output;
      state.usage.reasoning += reasoning;
      if (cost !== undefined) {
        state.usage.costUsd += cost;
        state.usage.costReported = true;
      }
      if (part.reason === "stop") state.turnCompleted = true;
      const ev: NormalizedEvent = { kind: "usage", input, cached: cacheRead, output, reasoning };
      if (cost !== undefined) ev.costUsd = cost;
      out.push(ev);
      return out;
    }
    case "error": {
      const err = (o.error ?? {}) as { name?: string; message?: string; data?: { message?: string; statusCode?: number } };
      const message = String(err.data?.message ?? err.message ?? err.name ?? "error");
      const entry: { message: string; statusCode?: number; name?: string } = { message };
      if (typeof err.data?.statusCode === "number") entry.statusCode = err.data.statusCode;
      if (err.name) entry.name = err.name;
      state.errors.push(entry);
      out.push({ kind: "error", ...entry });
      return out;
    }
    default:
      out.push({ kind: "unknown", raw: trimmed.slice(0, 500) });
      return out;
  }
}
