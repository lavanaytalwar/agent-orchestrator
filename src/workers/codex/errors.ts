import { compilePattern, parseResetTime, type ClassifiedError, type ExitInfo, type ParseState } from "../adapter.js";

export const CODEX_PATTERNS = {
  rate_limited: /usage limit|rate limit|too many requests|try again in|\b429\b/i,
  auth: /not logged in|unauthori[sz]ed|\b401\b|login required|token (expired|invalid)/i,
  model_unavailable: /unknown model|model .* (not found|not supported|unavailable)|not supported when using codex with a chatgpt account/i,
  context_overflow: /context (length|window)|maximum context|too many tokens|context_length_exceeded/i,
};

/** Error classification for Codex rounds (§10.3, §12.4). Returns null for a clean run. */
export function classifyCodexError(
  state: ParseState,
  exit: ExitInfo,
  stderrTail: string,
  overrides: Record<string, string> = {},
): ClassifiedError | null {
  const failed =
    (exit.code !== null && exit.code !== 0) || exit.signal !== null || state.turnFailed || (state.errors.length > 0 && !state.turnCompleted);
  if (!failed) return null;
  const errText = state.errors.map((e) => e.message).join("\n");
  const text = `${errText}\n${stderrTail}`;
  const pick = (name: keyof typeof CODEX_PATTERNS) => compilePattern(overrides[name], CODEX_PATTERNS[name]);
  const firstLine = (re: RegExp) => text.split("\n").find((l) => re.test(l))?.trim().slice(0, 500) ?? text.trim().slice(0, 500);

  if (pick("rate_limited").test(text)) {
    const re = pick("rate_limited");
    return { errorClass: "rate_limited", message: firstLine(re), resetAt: parseResetTime(text), scope: "worker" };
  }
  if (pick("auth").test(text)) return { errorClass: "auth", message: firstLine(pick("auth")), scope: "worker" };
  if (pick("model_unavailable").test(text)) {
    return { errorClass: "model_unavailable", message: firstLine(pick("model_unavailable")), scope: "worker" };
  }
  if (pick("context_overflow").test(text)) {
    return { errorClass: "context_overflow", message: firstLine(pick("context_overflow")), scope: "worker" };
  }
  const msg = (errText || stderrTail || `codex exited with code ${exit.code}${exit.signal ? ` (signal ${exit.signal})` : ""}`).trim();
  return { errorClass: "worker_crash", message: msg.slice(-500), scope: "worker" };
}
