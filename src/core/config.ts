import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { CATEGORIES } from "./types.js";
import { expandHome, orchPaths, type OrchPaths } from "../util/paths.js";

// ---------------------------------------------------------------------------
// Schemas (§16)
// ---------------------------------------------------------------------------

const WorkerSchema = z
  .object({
    harness: z.enum(["codex", "opencode"]),
    enabled: z.boolean().default(true),
    binary: z.string().default("auto"),
    model: z.string().min(1),
    effort: z.string().optional(),
    variant: z.string().optional(),
    /** Reasoning level by job tier (Codex effort / OpenCode variant); wins over effort/variant. */
    effort_by_tier: z.record(z.enum(["S", "M", "L"]), z.string()).optional(),
    ignore_user_config: z.boolean().default(true),
    max_concurrent: z.number().int().min(1).default(1),
    pool: z.string().optional(),
    capabilities: z
      .object({
        vision: z.boolean().default(false),
        structured_output: z.boolean().default(false),
        context_tokens: z.number().int().positive().optional(),
      })
      .strict()
      .default({}),
    data_policy: z.enum(["no_training", "plan_settings", "unknown"]).default("unknown"),
    location: z.enum(["cloud", "local"]).default("cloud"),
    /** Model family, used to pick a cross-reviewer from a different family (FR-QA-8). */
    family: z.string().optional(),
  })
  .strict();

const PoolSchema = z
  .object({
    max_concurrent_requests: z.number().int().min(1).default(3),
    api_key: z.string().optional(),
    prices_usd_per_mtok: z.record(z.string(), z.tuple([z.number(), z.number(), z.number()])).default({}),
    balance_url: z.string().default("https://ollama.com/api/balance"),
    usage_url: z.string().default("https://ollama.com/api/usage?range=24h"),
  })
  .strict();

const BudgetSchema = z
  .object({
    monthly_usd: z.number().positive(),
    warn_at: z.number().min(0).max(1).default(0.8),
    block_at: z.number().min(0).max(2).default(1.0),
    min_balance_usd: z.number().min(0).default(2),
  })
  .strict();

const LimitsSchema = z
  .object({
    per_repo: z.number().int().min(1).default(3),
    round_timeout_min: z.number().positive().default(45),
    stall_min: z.number().positive().default(15),
    check_timeout_min: z.number().positive().default(10),
    setup_timeout_min: z.number().positive().default(10),
    wait_default_s: z.number().int().positive().default(1800),
    wait_max_s: z.number().int().positive().default(3300),
    kill_grace_s: z.number().positive().default(15),
  })
  .strict();

const RoutingSchema = z
  .object({
    default_worker: z.string().default("glm"),
    auto_failover: z.boolean().default(false),
    stats_min_samples: z.number().int().min(1).default(5),
    stats_override_gap: z.number().min(0).max(1).default(0.15),
    tiers: z.record(z.enum(["S", "M", "L"]), z.string()).default({ S: "glm", M: "glm", L: "codex" }),
    priors: z.record(z.string(), z.array(z.string())).default({}),
    ladder: z.record(z.string(), z.array(z.string())).default({}),
  })
  .strict();

const QaSchema = z
  .object({
    max_revision_rounds: z.number().int().min(0).default(2),
    fix_budget: z
      .object({ lines: z.number().int().min(0).default(40), files: z.number().int().min(0).default(3) })
      .strict()
      .default({}),
    baseline_on_failure: z.boolean().default(true),
  })
  .strict();

export const ConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    home: z.string().default("~/.orchestrator"),
    workers: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "worker ids are lowercase [a-z0-9_-]"), WorkerSchema),
    pools: z.record(z.string(), PoolSchema).default({}),
    budgets: z.record(z.string(), BudgetSchema).default({}),
    limits: LimitsSchema.default({}),
    routing: RoutingSchema.default({}),
    qa: QaSchema.default({}),
    gc: z.object({ finalized_older_than_days: z.number().int().positive().default(14) }).strict().default({}),
    /** macOS notification when a job finishes (FR-OBS-4). */
    notifications: z.boolean().default(false),
    /** macOS: hold a `caffeinate` power assertion while a worker runs, so idle sleep cannot freeze it. */
    keep_awake: z.boolean().default(true),
    /** Override error-detection regexes per class, e.g. {rate_limited: "quota exceeded"} (§10.3/§10.4). */
    error_patterns: z.record(z.string(), z.string()).default({}),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type WorkerProfile = z.infer<typeof WorkerSchema> & { id: string };
export type PoolConfig = z.infer<typeof PoolSchema>;

export const CheckSchema = z
  .object({ name: z.string().min(1).regex(/^[A-Za-z0-9._-]+$/), cmd: z.string().min(1), timeout_min: z.number().positive().optional() })
  .strict();

export const ProjectConfigSchema = z
  .object({
    setup: z.array(z.string()).default([]),
    clone_dirs: z.array(z.string()).default([]),
    copy_files: z.array(z.string()).default([]),
    checks: z.array(CheckSchema).default([]),
    protected_paths: z.array(z.string()).default([]),
    allowed_workers: z.array(z.string()).optional(),
    network: z.boolean().default(false),
    env_passthrough: z.array(z.string()).default([]),
  })
  .strict();
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

// ---------------------------------------------------------------------------
// Built-in defaults (§16.1). config/default.config.yaml mirrors this object; a
// unit test keeps the two in sync.
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG_INPUT = {
  version: 1,
  home: "~/.orchestrator",
  workers: {
    codex: {
      harness: "codex",
      enabled: true,
      binary: "auto",
      model: "gpt-6.2-sol",
      effort: "high",
      effort_by_tier: { S: "medium", M: "medium", L: "high" },
      ignore_user_config: true,
      max_concurrent: 2,
      capabilities: { vision: true, structured_output: true },
      data_policy: "plan_settings",
      location: "cloud",
      family: "openai",
    },
    glm: {
      harness: "opencode",
      enabled: true,
      binary: "auto",
      model: "ollama-cloud/glm-5.3",
      pool: "ollama_cloud",
      variant: "max",
      effort_by_tier: { S: "high", M: "high", L: "max" },
      max_concurrent: 2,
      capabilities: { vision: false, context_tokens: 1000000 },
      data_policy: "no_training",
      location: "cloud",
      family: "zhipu",
    },
    kimi: {
      harness: "opencode",
      enabled: true,
      binary: "auto",
      model: "ollama-cloud/kimi-k3",
      pool: "ollama_cloud",
      variant: "high",
      effort_by_tier: { S: "high", M: "high", L: "high" },
      max_concurrent: 1,
      capabilities: { vision: true, context_tokens: 1000000 },
      data_policy: "no_training",
      location: "cloud",
      family: "moonshot",
    },
    luna: {
      harness: "codex",
      enabled: true,
      binary: "auto",
      model: "gpt-6-luna",
      effort: "max",
      effort_by_tier: { S: "max", M: "max", L: "max" },
      ignore_user_config: true,
      max_concurrent: 3,
      capabilities: { vision: true, structured_output: true },
      data_policy: "plan_settings",
      location: "cloud",
      family: "openai",
    },
  },
  pools: {
    ollama_cloud: {
      max_concurrent_requests: 3,
      api_key: "keychain:orchestrator-ollama",
      prices_usd_per_mtok: {
        "glm-5.3": [1.4, 0.26, 4.4],
        "kimi-k3": [3.0, 0.3, 15.0],
        "glm-5.3-flash": [0.15, 0.03, 0.5],
      },
    },
  },
  budgets: {
    ollama_cloud: { monthly_usd: 60, warn_at: 0.8, block_at: 1.0, min_balance_usd: 2 },
  },
  limits: {
    per_repo: 3,
    round_timeout_min: 45,
    stall_min: 15,
    check_timeout_min: 10,
    setup_timeout_min: 10,
    wait_default_s: 1800,
    wait_max_s: 3300,
    kill_grace_s: 15,
  },
  routing: {
    default_worker: "glm",
    auto_failover: false,
    stats_min_samples: 5,
    stats_override_gap: 0.15,
    tiers: { S: "glm", M: "glm", L: "codex" },
    // Task-type priors (§7.3): category → [1st, 2nd].
    priors: {
      bugfix: ["codex", "kimi"],
      refactor: ["codex", "kimi"],
      migration: ["codex", "kimi"],
      infra: ["codex", "glm"],
      feature: ["glm", "codex"],
      frontend: ["glm", "kimi"],
      tests: ["glm", "codex"],
      docs: ["glm"],
      research: ["kimi", "glm"],
      data: ["kimi", "glm"],
      review: ["codex", "kimi"],
    },
    // Escalation ladder (§7.4).
    ladder: { glm: ["kimi", "codex"], kimi: ["codex"], codex: ["kimi"], luna: ["codex", "kimi"] },
  },
  qa: { max_revision_rounds: 2, fix_budget: { lines: 40, files: 3 }, baseline_on_failure: true },
  gc: { finalized_older_than_days: 14 },
  notifications: false,
  keep_awake: true,
  error_patterns: {},
} as const;

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export class ConfigError extends Error {
  constructor(message: string, public readonly file?: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep merge: objects merge key by key, arrays and scalars replace. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (isPlainObject(base) && isPlainObject(over)) {
    const out: Record<string, unknown> = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
    return out;
  }
  return over;
}

function formatZodError(err: z.ZodError): string {
  return err.issues
    .map((i) => `  - ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("\n");
}

export function parseConfig(input: unknown, file?: string): { config: Config; warnings: string[] } {
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG_INPUT) as unknown, input ?? {});
  const res = ConfigSchema.safeParse(merged);
  if (!res.success) {
    throw new ConfigError(`Invalid Orchestrator config${file ? ` (${file})` : ""}:\n${formatZodError(res.error)}`, file);
  }
  const config = res.data;
  const warnings: string[] = [];
  const ids = new Set(Object.keys(config.workers));
  if (!ids.has(config.routing.default_worker)) {
    throw new ConfigError(`routing.default_worker "${config.routing.default_worker}" is not a configured worker`, file);
  }
  for (const [id, w] of Object.entries(config.workers)) {
    if (w.pool && !config.pools[w.pool]) {
      throw new ConfigError(`workers.${id}.pool "${w.pool}" has no entry under pools`, file);
    }
  }
  const refs: string[] = [
    ...Object.values(config.routing.tiers),
    ...Object.values(config.routing.priors).flat(),
    ...Object.entries(config.routing.ladder).flatMap(([k, v]) => [k, ...v]),
  ];
  for (const r of new Set(refs)) {
    if (!ids.has(r)) warnings.push(`routing references unknown worker "${r}"`);
  }
  for (const cat of Object.keys(config.routing.priors)) {
    if (!(CATEGORIES as readonly string[]).includes(cat)) warnings.push(`routing.priors has unknown category "${cat}"`);
  }
  return { config, warnings };
}

export interface LoadedConfig {
  config: Config;
  home: string;
  paths: OrchPaths;
  file: string | null;
  warnings: string[];
}

let cache: { key: string; mtime: number; loaded: LoadedConfig } | undefined;

export function defaultHome(): string {
  return process.env.ORCH_HOME ? expandHome(process.env.ORCH_HOME) : path.join(os.homedir(), ".orchestrator");
}

export function configFilePath(): string {
  if (process.env.ORCH_CONFIG) return expandHome(process.env.ORCH_CONFIG);
  return path.join(defaultHome(), "config.yaml");
}

/** Load ~/.orchestrator/config.yaml (or $ORCH_CONFIG) over the built-in defaults (FR-CFG-1). */
export function loadConfig(opts: { fresh?: boolean } = {}): LoadedConfig {
  const file = configFilePath();
  let mtime = -1;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    mtime = -1;
  }
  const key = `${file}|${process.env.ORCH_HOME ?? ""}`;
  if (!opts.fresh && cache && cache.key === key && cache.mtime === mtime) return cache.loaded;

  let input: unknown = {};
  let usedFile: string | null = null;
  if (mtime >= 0) {
    try {
      input = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
      usedFile = file;
    } catch (err) {
      throw new ConfigError(`Cannot parse ${file}: ${(err as Error).message}`, file);
    }
  }
  const { config, warnings } = parseConfig(input, usedFile ?? undefined);
  // ORCH_HOME wins over the file's `home` so tests and alternate installs stay isolated.
  const home = process.env.ORCH_HOME ? expandHome(process.env.ORCH_HOME) : expandHome(config.home);
  const loaded: LoadedConfig = { config, home, paths: orchPaths(home), file: usedFile, warnings };
  cache = { key, mtime, loaded };
  return loaded;
}

/**
 * Reasoning level for a job: explicit per-job effort → the profile's effort_by_tier[tier] →
 * the profile's effort (Codex) / variant (OpenCode).
 */
export function effortFor(profile: WorkerProfile, tier: "S" | "M" | "L" | null | undefined, explicit?: string | null): string | null {
  if (explicit) return explicit;
  const byTier = tier ? profile.effort_by_tier?.[tier] : undefined;
  if (byTier) return byTier;
  return (profile.harness === "codex" ? profile.effort : profile.variant) ?? null;
}

export function workerProfile(config: Config, id: string): WorkerProfile | null {
  const w = config.workers[id];
  return w ? { ...w, id } : null;
}

export function allProfiles(config: Config): WorkerProfile[] {
  return Object.entries(config.workers).map(([id, w]) => ({ ...w, id }));
}

/** Price table entry for a model id such as "ollama-cloud/glm-5.3" (provider prefix stripped). */
export function priceFor(config: Config, profile: WorkerProfile, model?: string): [number, number, number] | null {
  if (!profile.pool) return null;
  const pool = config.pools[profile.pool];
  if (!pool) return null;
  const m = (model ?? profile.model).split("/").pop()!;
  return pool.prices_usd_per_mtok[m] ?? null;
}

// ---------------------------------------------------------------------------
// Per-project config (FR-CFG-2)
// ---------------------------------------------------------------------------

export function loadProjectConfig(repoRoot: string): { project: ProjectConfig; file: string | null } {
  for (const name of [".orchestrator.yml", ".orchestrator.yaml"]) {
    const file = path.join(repoRoot, name);
    if (!fs.existsSync(file)) continue;
    let raw: unknown;
    try {
      raw = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
    } catch (err) {
      throw new ConfigError(`Cannot parse ${file}: ${(err as Error).message}`, file);
    }
    const res = ProjectConfigSchema.safeParse(raw);
    if (!res.success) throw new ConfigError(`Invalid project config ${file}:\n${formatZodError(res.error)}`, file);
    return { project: res.data, file };
  }
  return { project: ProjectConfigSchema.parse({}), file: null };
}
