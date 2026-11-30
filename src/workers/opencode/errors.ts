import { compilePattern, parseResetTime, type ClassifiedError, type ExitInfo, type ParseState } from "../adapter.js";

export const OPENCODE_PATTERNS = {
  rate_limited: /\b429\b|rate limit|too many requests|usage limit/i,
  budget_exhausted: /\b402\b|payment required|insufficient (credit|balance)|usage credits/i,
  auth: /\b401\b|\b403\b|invalid api key|unauthori[sz]ed/i,
  model_unavailable: /model .*not found|unknown model|\b404\b/i,
  context_overflow: /context (length|window)|maximum context|too many tokens|context_length_exceeded/i,
};

/** A full request queue (concurrency limit) gets a short cooldown, not a quota cooldown. */
const QUEUE_FULL = /queue (is )?full|concurren|too many (concurrent|parallel|simultaneous)|server is busy|overloaded/i;

/**
 * Error classification for OpenCode rounds (§10.4). Rate limits and credits apply to
 * the whole Ollama account, so those cooldowns target the pool. `error.data.statusCode`
 * is read first; the regexes are the fallback.
 */
export function classifyOpencodeError(
  state: ParseState,
  exit: ExitInfo,
  stderrTail: string,
  overrides: Record<string, string> = {},
): ClassifiedError | null {
  const failed = (exit.code !== null && exit.code !== 0) || exit.signal !== null || state.errors.length > 0;
  if (!failed) return null;
  const pick = (name: keyof typeof OPENCODE_PATTERNS) => compilePattern(overrides[name], OPENCODE_PATTERNS[name]);

  for (const e of [...state.errors].reverse()) {
    switch (e.statusCode) {
      case 429: {
        const queueFull = QUEUE_FULL.test(e.message) && !/usage limit/i.test(e.message);
        const c: ClassifiedError = { errorClass: "rate_limited", message: e.message, scope: "pool" };
        const reset = parseResetTime(e.message);
        if (reset) c.resetAt = reset;
        if (queueFull) c.cooldownMin = 2;
        return c;
      }
      case 402:
        return { errorClass: "budget_exhausted", message: e.message, scope: "pool" };
      case 401:
      case 403:
        return { errorClass: "auth", message: e.message, scope: "worker" };
      case 404:
        return { errorClass: "model_unavailable", message: e.message, scope: "worker" };
      default:
        break;
    }
  }

  const errText = state.errors.map((e) => e.message).join("\n");
  const text = `${errText}\n${stderrTail}`;
  const line = (re: RegExp) => text.split("\n").find((l) => re.test(l))?.trim().slice(0, 500) ?? text.trim().slice(0, 500);
  if (pick("rate_limited").test(text)) {
    const c: ClassifiedError = { errorClass: "rate_limited", message: line(pick("rate_limited")), scope: "pool" };
    const reset = parseResetTime(text);
    if (reset) c.resetAt = reset;
    if (QUEUE_FULL.test(text) && !/usage limit/i.test(text)) c.cooldownMin = 2;
    return c;
  }
  if (pick("budget_exhausted").test(text)) return { errorClass: "budget_exhausted", message: line(pick("budget_exhausted")), scope: "pool" };
  if (pick("auth").test(text)) return { errorClass: "auth", message: line(pick("auth")), scope: "worker" };
  if (pick("model_unavailable").test(text)) return { errorClass: "model_unavailable", message: line(pick("model_unavailable")), scope: "worker" };
  if (pick("context_overflow").test(text)) return { errorClass: "context_overflow", message: line(pick("context_overflow")), scope: "worker" };
  // UnknownError on a model that passed preflight (and anything else unrecognized) → worker_crash.
  const msg = (errText || stderrTail || `opencode exited with code ${exit.code}${exit.signal ? ` (signal ${exit.signal})` : ""}`).trim();
  return { errorClass: "worker_crash", message: msg.slice(-500), scope: "worker" };
}
