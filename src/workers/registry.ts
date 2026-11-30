import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerProfile } from "../core/config.js";
import type { WorkerAdapter } from "./adapter.js";
import { codexAdapter } from "./codex/adapter.js";
import { opencodeAdapter } from "./opencode/adapter.js";
import { expandHome } from "../util/paths.js";

export function adapterFor(harness: "codex" | "opencode"): WorkerAdapter {
  return harness === "codex" ? codexAdapter : opencodeAdapter;
}

function isExecutable(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function onPath(name: string, envPath = process.env.PATH ?? ""): string | null {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    if (isExecutable(p)) return p;
  }
  return null;
}

export const CHATGPT_APP_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

export interface ResolvedBinary {
  path: string | null;
  source: string;
  warning?: string;
  tried: string[];
}

/**
 * Binary auto-detection (FR-EXE-8): config value → env var → PATH → known install
 * locations (ChatGPT.app's bundled Codex is a last-resort fallback that logs a warning).
 */
export function resolveBinary(profile: WorkerProfile): ResolvedBinary {
  const tried: string[] = [];
  const check = (p: string | undefined | null, source: string): ResolvedBinary | null => {
    if (!p) return null;
    const full = expandHome(p);
    tried.push(full);
    return isExecutable(full) ? { path: full, source, tried } : null;
  };
  if (profile.binary && profile.binary !== "auto") {
    return check(profile.binary, "config") ?? { path: null, source: "config", tried };
  }
  const home = os.homedir();
  if (profile.harness === "codex") {
    const found =
      check(process.env.CODEX_BIN, "CODEX_BIN") ??
      check(onPath("codex"), "PATH") ??
      check(path.join(home, ".npm-global/bin/codex"), "known") ??
      check("/opt/homebrew/bin/codex", "known") ??
      check("/usr/local/bin/codex", "known");
    if (found) return found;
    const app = check(CHATGPT_APP_CODEX, "chatgpt-app");
    if (app) {
      return {
        ...app,
        warning: "Using the Codex CLI bundled in ChatGPT.app (an older alpha that updates with the app). Install the standalone CLI and pin it in workers.codex.binary.",
      };
    }
    return { path: null, source: "none", tried };
  }
  return (
    check(process.env.OPENCODE_BIN, "OPENCODE_BIN") ??
    check(onPath("opencode"), "PATH") ??
    check(path.join(home, ".opencode/bin/opencode"), "known") ??
    check("/opt/homebrew/bin/opencode", "known") ??
    check("/usr/local/bin/opencode", "known") ?? { path: null, source: "none", tried }
  );
}
