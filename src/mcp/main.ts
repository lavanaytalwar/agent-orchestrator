#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";
import { getCtx } from "../core/context.js";
import { tick } from "../core/scheduler.js";
import { warmHealth } from "../core/health.js";
import { initLogger, log } from "../util/log.js";
import { defaultHome } from "../core/config.js";

async function main(): Promise<void> {
  let home = defaultHome();
  try {
    home = getCtx().loaded.home;
  } catch {
    /* config errors surface in tool results */
  }
  initLogger(home, `server-${process.pid}`);
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log().info("orchestrator MCP server connected");

  // Startup recovery + the 2 s scheduler tick (§12.2, FR-ERR-6). Unref'd so stdin decides lifetime.
  const doTick = () => {
    try {
      tick(getCtx());
    } catch (err) {
      log().warn({ err: (err as Error).message }, "tick failed");
    }
  };
  doTick();
  // Probe worker health in the background now, so list_workers answers from cache (≈1 ms, not ≈3.5 s).
  try {
    warmHealth(getCtx());
  } catch (err) {
    log().warn({ err: (err as Error).message }, "health warm-up failed");
  }
  const timer = setInterval(doTick, 2000);
  timer.unref();

  const shutdown = () => {
    clearInterval(timer);
    log().info("orchestrator MCP server exiting");
    process.exit(0);
  };
  server.server.onclose = shutdown;
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  process.stderr.write(`orchestrator MCP server failed to start: ${(err as Error).stack ?? err}\n`);
  process.exit(1);
});
