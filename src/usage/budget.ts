import type { Config } from "../core/config.js";
import type { Db } from "../state/db.js";

export interface BudgetStatus {
  pool: string;
  monthly_usd: number;
  spent_usd: number;
  pct: number;
  state: "ok" | "warn" | "blocked";
  min_balance_usd: number;
}

export function monthStart(now = new Date()): string {
  return new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
}

/** Spend this month for every worker in a pool (rounds started since the 1st, local time). */
export function poolSpend(db: Db, pool: string, since = monthStart()): number {
  const row = db.get<{ s: number | null }>(
    "SELECT SUM(r.cost_usd) AS s FROM rounds r JOIN jobs j ON j.id = r.job_id WHERE j.pool = ? AND r.started_at >= ?",
    [pool, since],
  );
  return row?.s ?? 0;
}

/** Monthly cap per pool: warn at 80 %, block at 100 % unless overridden (FR-USE-4, §12.6). */
export function budgetStatus(db: Db, config: Config, pool: string): BudgetStatus | null {
  const b = config.budgets[pool];
  if (!b) return null;
  const spent = poolSpend(db, pool);
  const pct = b.monthly_usd > 0 ? spent / b.monthly_usd : 0;
  const state = pct >= b.block_at ? "blocked" : pct >= b.warn_at ? "warn" : "ok";
  return { pool, monthly_usd: b.monthly_usd, spent_usd: Math.round(spent * 10000) / 10000, pct: Math.round(pct * 1000) / 1000, state, min_balance_usd: b.min_balance_usd };
}
