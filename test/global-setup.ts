import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Tag this run's temp directories (homes, repos, worktrees) so teardown can remove them all,
 * even when a worker process is terminated without running exit hooks.
 */
export default function setup(): () => void {
  const run = Date.now().toString(36);
  process.env.ORCH_TEST_RUN = run;
  return () => {
    const prefix = `orch-t${run}-`;
    const tmp = os.tmpdir();
    for (const name of fs.readdirSync(tmp)) {
      if (!name.startsWith(prefix)) continue;
      try {
        fs.rmSync(path.join(tmp, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* a runner may still be finishing; best effort */
      }
    }
  };
}
