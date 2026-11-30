import { loadConfig, type LoadedConfig } from "./config.js";
import { openDb, type Db } from "../state/db.js";
import { ensureDir } from "../util/fsx.js";

export interface Ctx {
  db: Db;
  loaded: LoadedConfig;
}

/** Load config (cached by mtime) and open the shared state store. */
export function getCtx(): Ctx {
  const loaded = loadConfig();
  for (const d of [loaded.paths.home, loaded.paths.tmp, loaded.paths.logs, loaded.paths.jobs, loaded.paths.worktrees]) ensureDir(d);
  return { db: openDb(loaded.paths.db), loaded };
}
