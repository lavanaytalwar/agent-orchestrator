import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pkgRoot } from "../util/paths.js";
import { run } from "../util/proc.js";
import { loadConfig } from "../core/config.js";

export interface InstallOptions {
  dryRun?: boolean;
  mcp?: boolean;
  skill?: boolean;
  settings?: boolean;
}

export function mcpEntry(home: string): Record<string, unknown> {
  return {
    type: "stdio",
    command: process.execPath,
    args: [path.join(pkgRoot(), "dist", "mcp.js")],
    env: { ORCH_HOME: home },
    timeout: 3_600_000,
  };
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function versionKey(v: string): number[] {
  return v.split(".").map((x) => parseInt(x, 10) || 0);
}

/**
 * The Claude Code CLI: $CLAUDE_BIN → PATH → common install locations → the CLI bundled with
 * the Claude desktop app (newest version), which is not on PATH for desktop-only users.
 */
export function findClaudeCli(): string | null {
  const env = process.env.CLAUDE_BIN;
  if (env && isExecutable(env)) return env;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir && isExecutable(path.join(dir, "claude"))) return path.join(dir, "claude");
  }
  const home = os.homedir();
  for (const p of [path.join(home, ".local/bin/claude"), path.join(home, ".claude/local/claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]) {
    if (isExecutable(p)) return p;
  }
  const base = path.join(home, "Library", "Application Support", "Claude", "claude-code");
  try {
    const versions = fs.readdirSync(base).filter((v) => /^\d+\.\d+\.\d+/.test(v)).sort((a, b) => {
      const x = versionKey(a);
      const y = versionKey(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
      return 0;
    });
    for (const v of versions) {
      for (const h of fs.readdirSync(path.join(base, v))) {
        const p = path.join(base, v, h, "claude.app", "Contents", "MacOS", "claude");
        if (isExecutable(p)) return p;
      }
    }
  } catch {
    /* no desktop app install */
  }
  return null;
}

function claudeJson(): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The user-scope `orchestrator` entry in ~/.claude.json, if registered. */
export function registeredMcp(): Record<string, unknown> | null {
  const j = claudeJson();
  const servers = (j?.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
  return servers.orchestrator ?? null;
}

export function skillLinkPath(): string {
  return path.join(os.homedir(), ".claude", "skills", "orchestrate");
}

export function claudeSettingsPath(): string {
  return path.join(os.homedir(), ".claude", "settings.json");
}

/**
 * Claude Code setup (requirements PR-6): register the MCP server at user scope,
 * symlink the skill, and allow Claude to read/fix job worktrees.
 */
export async function install(opts: InstallOptions): Promise<string[]> {
  const all = !opts.mcp && !opts.skill && !opts.settings;
  const { home, paths } = loadConfig();
  const out: string[] = [];
  const say = (s: string) => out.push(opts.dryRun ? `[dry-run] ${s}` : s);

  if (all || opts.mcp) {
    const entry = mcpEntry(home);
    const existing = registeredMcp();
    if (existing && JSON.stringify(existing.args) === JSON.stringify(entry.args)) {
      say("MCP server already registered at user scope (orchestrator).");
    } else {
      const claude = findClaudeCli();
      const json = JSON.stringify(entry);
      if (claude) {
        if (!opts.dryRun) {
          if (existing) await run(claude, ["mcp", "remove", "--scope", "user", "orchestrator"], { timeoutMs: 60_000 });
          const r = await run(claude, ["mcp", "add-json", "--scope", "user", "orchestrator", json], { timeoutMs: 60_000 });
          if (r.code !== 0) throw new Error(`claude mcp add-json failed: ${r.stderr || r.stdout}`);
        }
        say(`Registered MCP server at user scope with ${claude}:\n  mcp add-json --scope user orchestrator '${json}'`);
      } else {
        say(`The claude CLI was not found (set CLAUDE_BIN). Register manually:\n  claude mcp add-json --scope user orchestrator '${json}'`);
      }
    }
  }

  if (all || opts.skill) {
    const target = path.join(pkgRoot(), "skill", "orchestrate");
    const link = skillLinkPath();
    let current: string | null = null;
    try {
      current = fs.readlinkSync(link);
    } catch {
      current = fs.existsSync(link) ? "(a regular directory)" : null;
    }
    if (current === target) say(`Skill already linked: ${link} → ${target}`);
    else if (current) say(`Skill path ${link} already exists (${current}); not overwriting. Remove it and re-run to link ${target}.`);
    else {
      if (!opts.dryRun) {
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(target, link);
      }
      say(`Linked skill: ${link} → ${target}`);
    }
  }

  if (all || opts.settings) {
    const file = claudeSettingsPath();
    let settings: Record<string, unknown> = {};
    try {
      settings = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch (err) {
      if (fs.existsSync(file)) throw new Error(`${file} is not valid JSON (${(err as Error).message}); fix it first.`);
    }
    const perms = (settings.permissions ??= {}) as Record<string, unknown>;
    const dirs = (perms.additionalDirectories ??= []) as string[];
    if (dirs.includes(paths.worktrees)) say(`additionalDirectories already contains ${paths.worktrees}`);
    else {
      dirs.push(paths.worktrees);
      if (!opts.dryRun) {
        if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.orch-bak`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
      }
      say(`Added ${paths.worktrees} to permissions.additionalDirectories in ${file}${fs.existsSync(file) && !opts.dryRun ? " (backup: settings.json.orch-bak)" : ""}`);
    }
  }
  return out;
}
