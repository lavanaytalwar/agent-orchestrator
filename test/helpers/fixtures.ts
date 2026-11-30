import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newParseState, type NormalizedEvent, type ParseState, type WorkerAdapter } from "../../src/workers/adapter.js";

export const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "contract", "fixtures");

export function fixturePath(harness: "codex" | "opencode", name: string): string {
  return path.join(FIXTURES, harness, name);
}

export function fixtureLines(harness: "codex" | "opencode", name: string): string[] {
  return fs.readFileSync(fixturePath(harness, name), "utf8").split("\n");
}

export function replay(adapter: WorkerAdapter, harness: "codex" | "opencode", name: string): { state: ParseState; events: NormalizedEvent[] } {
  const state = newParseState();
  const events: NormalizedEvent[] = [];
  for (const line of fixtureLines(harness, name)) events.push(...adapter.parseLine(line, state));
  return { state, events };
}
