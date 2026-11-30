#!/usr/bin/env node
import { runRound } from "./runner.js";

const args = process.argv.slice(2);
const flags = { collect: args.includes("--collect"), crash: args.includes("--crash") };
const [jobId, nStr] = args.filter((a) => !a.startsWith("--"));
if (!jobId || !nStr || !/^\d+$/.test(nStr)) {
  process.stderr.write("usage: orch-runner <job_id> <round> [--collect] [--crash]\n");
  process.exit(2);
}
// Detached from the MCP server: ignore SIGHUP when the parent session ends.
process.on("SIGHUP", () => {});
runRound(jobId, Number(nStr), flags)
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`orch-runner: ${(err as Error).stack ?? err}\n`);
    process.exit(1);
  });
