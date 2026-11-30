import path from "node:path";
import fs from "node:fs";
import pino from "pino";

export type Logger = pino.Logger;

let current: Logger | undefined;

/**
 * Pino JSON-lines logger writing to `<home>/logs/<name>.log`. Never writes to stdout,
 * which is reserved for the MCP protocol in the server process.
 */
export function initLogger(home: string, name: string): Logger {
  const dir = path.join(home, "logs");
  fs.mkdirSync(dir, { recursive: true });
  const dest = pino.destination({ dest: path.join(dir, `${name}.log`), sync: true, mkdir: true });
  current = pino({ level: process.env.ORCH_LOG_LEVEL ?? "info", base: { pid: process.pid, proc: name } }, dest);
  return current;
}

export function log(): Logger {
  if (!current) current = pino({ level: "silent" });
  return current;
}
