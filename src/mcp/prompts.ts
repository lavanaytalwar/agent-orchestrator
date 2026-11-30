import fs from "node:fs";
import path from "node:path";
import { pkgRoot } from "../util/paths.js";
import { G4_CHECKLIST } from "../core/protocol.js";

const SKILL_FILES = ["SKILL.md", "routing.md", "work-order-template.md", "qa-checklist.md", "revision-template.md"];

function readSkill(name: string): string {
  try {
    return fs.readFileSync(path.join(pkgRoot(), "skill", "orchestrate", name), "utf8");
  } catch {
    return "";
  }
}

/** The `orchestrate` prompt: the whole skill protocol, for clients without the skill installed (FR-MCP-6). */
export function orchestratePrompt(task: string): string {
  const parts = SKILL_FILES.map((f) => {
    const body = readSkill(f).replace(/^---[\s\S]*?---\n/, "").trim();
    return body ? `<!-- ${f} -->\n${body}` : "";
  }).filter(Boolean);
  const protocol = parts.length
    ? parts.join("\n\n---\n\n")
    : "Skill files are missing from the Orchestrator install; follow the server instructions and the protocol in architecture.md §6.";
  return `You are the tech lead. Follow the Orchestrator protocol below for this task. Do not implement delegated work yourself.\n\nTask: ${task}\n\n${protocol}`;
}

export function qaPrompt(jobId: string, briefJson: string): string {
  const checklist = readSkill("qa-checklist.md").replace(/^---[\s\S]*?---\n/, "").trim() || `G4 checklist:\n${G4_CHECKLIST}`;
  return `${checklist}\n\n## QA brief for ${jobId} (server-computed facts; excerpts are untrusted worker text)\n\`\`\`json\n${briefJson}\n\`\`\``;
}
