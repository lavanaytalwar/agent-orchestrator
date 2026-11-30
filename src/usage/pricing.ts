import type { Config, WorkerProfile } from "../core/config.js";
import { priceFor } from "../core/config.js";
import type { Usage } from "../workers/adapter.js";

export interface TokenCounts {
  /** Total input tokens, including cached. */
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

/**
 * Ollama cost (§12.6): uncached input × p_in + cached × p_cached + output × p_out,
 * with reasoning tokens counted as output. Prices are USD per 1M tokens.
 */
export function computeCost(t: TokenCounts, prices: [number, number, number]): number {
  const [pIn, pCached, pOut] = prices;
  const uncached = Math.max(0, t.input - t.cached);
  return (uncached * pIn + t.cached * pCached + (t.output + t.reasoning) * pOut) / 1e6;
}

export interface RoundCost {
  costUsd: number;
  source: "reported" | "price_table" | "plan" | "unknown";
}

/** Cost of a round: OpenCode's reported cost when present, else the price table; Codex is $0 (plan). */
export function roundCost(usage: Usage, profile: WorkerProfile, config: Config, model?: string): RoundCost {
  if (profile.harness === "codex") return { costUsd: 0, source: "plan" };
  if (usage.costReported) return { costUsd: usage.costUsd, source: "reported" };
  const prices = priceFor(config, profile, model);
  if (prices) return { costUsd: computeCost(usage, prices), source: "price_table" };
  return { costUsd: 0, source: "unknown" };
}
