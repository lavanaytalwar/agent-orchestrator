#!/usr/bin/env node
import { buildProgram } from "./orch.js";
import { initLogger } from "../util/log.js";
import { defaultHome } from "../core/config.js";

initLogger(process.env.ORCH_HOME ?? defaultHome(), "cli");
buildProgram()
  .parseAsync(process.argv)
  .catch((err: Error & { what_happened?: string; next_step?: string }) => {
    if (err.what_happened) process.stderr.write(`error: ${err.what_happened}\nnext: ${err.next_step ?? ""}\n`);
    else process.stderr.write(`error: ${err.message}\n`);
    process.exit(1);
  });
