import picomatch from "picomatch";
import type { Expectation, LintIssue, Mode, Tier } from "../core/types.js";
import { REQUIRED_SECTIONS, SECTION_TITLES, type ParsedWorkOrder } from "./parse.js";
import { findSecrets } from "../security/redact.js";
import { normalizeCommand } from "../util/text.js";
import { isGlob } from "../git/scope.js";

export interface LintContext {
  text: string;
  parsed: ParsedWorkOrder;
  /** Files in the base snapshot. */
  files: string[];
  /** package.json at the base snapshot, if any. */
  packageJson: Record<string, unknown> | null;
  mode: Mode;
  tier: Tier | null;
  network: boolean;
  images: string[];
  vision: boolean;
  expectations: Expectation[];
}

export interface LintResult {
  errors: LintIssue[];
  warnings: LintIssue[];
}

const PNPM_BUILTINS = new Set(
  ("add audit bin config create dedupe deploy dlx env exec fetch i import init install install-test it licenses link list ls outdated " +
    "pack patch patch-commit prune publish rebuild remove rm root run server setup store uninstall unlink up update upgrade why doctor " +
    "approve-builds ignored-builds self-update help version cat-file cat-index find-hash recursive multi m").split(" "),
);
const YARN_BUILTINS = new Set(
  ("add install remove upgrade upgrade-interactive init info why workspaces workspace dlx exec run config cache global link unlink pack " +
    "publish set up plugin version npm node bin constraints dedupe explain patch rebuild search stage unplug import outdated audit help").split(" "),
);
const SCRIPT_ALIASES: Record<string, string> = { t: "test", tst: "test" };
/** Common CLI binaries and the package that provides them (for `pnpm <bin>` fallbacks). */
const BIN_PACKAGES: Record<string, string> = {
  tsc: "typescript", tsserver: "typescript", vitest: "vitest", jest: "jest", eslint: "eslint", prettier: "prettier", tsx: "tsx",
  "ts-node": "ts-node", mocha: "mocha", playwright: "@playwright/test", next: "next", vite: "vite", biome: "@biomejs/biome",
  tsup: "tsup", nx: "nx", turbo: "turbo", astro: "astro", ava: "ava", c8: "c8", nyc: "nyc", rollup: "rollup", webpack: "webpack",
  esbuild: "esbuild", oxlint: "oxlint", knip: "knip", stylelint: "stylelint", cypress: "cypress", "svelte-kit": "@sveltejs/kit",
  nuxt: "nuxt", remix: "@remix-run/dev", jasmine: "jasmine", karma: "karma", tap: "tap", uvu: "uvu", "vue-tsc": "vue-tsc",
};

const VAGUE = /(?<![A-Za-z])(as needed|etc\.?|appropriately|and so on|TBD|if necessary)(?![A-Za-z])/gi;
const INSTALL =
  /\b(npm (?:i|install|add|ci)\b|pnpm (?:i|install|add)\b|yarn (?:add|install)\b|bun (?:add|install)\b|pip3? install\b|uv (?:add|pip install)\b|poetry add\b|cargo (?:add|install|fetch)\b|go (?:get|mod download|install)\b|gem install\b|bundle install\b|brew install\b|apt(?:-get)? install\b|curl\s|wget\s|git clone\b|npx\s)/i;

function issue(rule: string, level: "error" | "warn", message: string, line?: number): LintIssue {
  return line === undefined ? { rule, level, message } : { rule, level, message, line };
}

export function lintWorkOrder(ctx: LintContext): LintResult {
  const errors: LintIssue[] = [];
  const warnings: LintIssue[] = [];
  const { parsed, text } = ctx;
  const add = (i: LintIssue) => (i.level === "error" ? errors : warnings).push(i);

  // WO001 required sections
  const missing = REQUIRED_SECTIONS.filter((s) => !parsed.sections.has(s));
  if (missing.length) {
    add(issue("WO001", "error", `Missing required section(s): ${missing.map((m) => `"## ${SECTION_TITLES[m]}"`).join(", ")}.`));
  }

  // WO002 plan steps
  if (parsed.sections.has("plan") && parsed.planSteps.length === 0) {
    add(issue("WO002", "error", "Plan has no numbered steps (use `1. …`).", parsed.sections.get("plan")!.line));
  }

  // WO003 acceptance criteria with Verify lines
  if (parsed.sections.has("acceptance criteria")) {
    if (parsed.acceptance.length === 0) {
      add(issue("WO003", "error", "There are no acceptance criteria (use `- AC1: …` with a `Verify:` line).", parsed.sections.get("acceptance criteria")!.line));
    }
    for (const ac of parsed.acceptance) {
      if (!ac.verify) add(issue("WO003", "error", `Acceptance criterion ${ac.id} has no \`Verify:\` line.`, ac.line));
    }
    const ids = parsed.acceptance.map((a) => a.id);
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (dup.length) add(issue("WO003", "error", `Duplicate acceptance criterion id(s): ${[...new Set(dup)].join(", ")}.`));
  }

  // WO004 referenced paths exist
  lintPaths(ctx, add);

  // WO005 package scripts
  lintScripts(ctx, add);

  // WO006 images on a text-only profile
  if (ctx.images.length && !ctx.vision) {
    add(issue("WO006", "error", `${ctx.images.length} image(s) attached, but this worker profile has no vision capability. Route to a vision-capable worker (kimi, codex or luna).`));
  }

  // WO007 implement mode needs an allowed scope
  if (ctx.mode === "implement" && parsed.scope.allow.length === 0 && parsed.scope.new_files.length === 0) {
    add(issue("WO007", "error", 'Scope has no "Allowed to change" entries. List every path or glob the worker may change, in backticks.', parsed.sections.get("scope")?.line));
  }

  // WO008 expectation ledger
  if (!ctx.expectations.length) add(issue("WO008", "error", "The expectation ledger is empty; dispatch at least one expectation."));
  else {
    const ids = ctx.expectations.map((e) => e.id);
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (dup.length) add(issue("WO008", "error", `Expectation ids are not unique: ${[...new Set(dup)].join(", ")}.`));
  }

  // WO009 / WO104 size
  if (text.length > 200_000) add(issue("WO009", "error", `Work order is ${text.length} characters; the limit is 200,000. Split the task.`));
  else if (text.length > 40_000) add(issue("WO104", "warn", `Work order is ${text.length} characters (over 40,000). Consider trimming or splitting.`));

  // WO010 secrets
  const secrets = findSecrets(text);
  if (secrets.length) {
    add(issue("WO010", "error", `Secret-like string(s) found (${[...new Set(secrets.map((s) => s.kind))].join(", ")}). Never put secrets into work orders.`));
  }

  // WO101 vague phrasing
  const seen = new Set<string>();
  for (const sec of parsed.sections.values()) {
    for (const l of sec.lines) {
      if (l.inFence) continue;
      VAGUE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = VAGUE.exec(l.text))) {
        const phrase = m[1]!.toLowerCase();
        const key = `${phrase}@${l.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        add(issue("WO101", "warn", `Vague phrasing "${m[1]}": say exactly what to do.`, l.line));
      }
    }
  }

  // WO102 network off but the plan installs or fetches
  if (!ctx.network) {
    for (const l of parsed.sections.get("plan")?.lines ?? []) {
      const m = INSTALL.exec(l.text);
      if (m) {
        add(issue("WO102", "warn", `network is off, but the plan mentions "${m[1]!.trim()}". The worker cannot reach the network; pre-install via project setup or dispatch with network: true.`, l.line));
      }
    }
  }

  // WO103 Verify commands listed under Verification commands
  const vset = new Set(parsed.verificationCommands.map(normalizeCommand));
  for (const ac of parsed.acceptance) {
    if (ac.verify && looksLikeCommand(ac.verify) && !vset.has(normalizeCommand(ac.verify))) {
      add(issue("WO103", "warn", `${ac.id}'s Verify command \`${ac.verify}\` is not listed under "Verification commands".`, ac.line));
    }
  }

  // WO105 tier L needs pitfalls
  if (ctx.tier === "L" && !parsed.sections.has("pitfalls")) {
    add(issue("WO105", "warn", 'Tier L work order without a "## Pitfalls" section.'));
  }

  // WO106 repo-root ** in allowed scope
  for (const g of parsed.scope.allow) {
    if (/^(\.\/)?\*\*/.test(g) || g === "*" || g === "./") {
      add(issue("WO106", "warn", `"Allowed to change" contains \`${g}\`, which allows the whole repo. Narrow it to the paths the task needs.`));
    }
  }

  return { errors, warnings };
}

/** Verify lines may also be "inspect" or prose; only shell-ish ones must appear as commands. */
function looksLikeCommand(s: string): boolean {
  return /^(?:[A-Z_]+=\S+\s+)*(?:\.\/|[a-z][\w.-]*)(?:\s|$)/.test(s) && !/^(inspect|manual|review|read)\b/i.test(s);
}

function lintPaths(ctx: LintContext, add: (i: LintIssue) => void): void {
  const fileSet = new Set(ctx.files);
  const dirSet = new Set<string>();
  const basenames = new Map<string, number>();
  for (const f of ctx.files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirSet.add(parts.slice(0, i).join("/"));
    const b = parts[parts.length - 1]!;
    basenames.set(b, (basenames.get(b) ?? 0) + 1);
  }
  const newList = [...ctx.parsed.newPaths];
  const reported = new Set<string>();
  for (const ref of ctx.parsed.paths) {
    if (ref.isNew || ref.inDenyList) continue;
    const p = ref.path.replace(/\/+$/, "");
    if (!p || reported.has(p)) continue;
    let ok: boolean;
    if (isGlob(p)) {
      const m = picomatch([p, `${p}/**`], { dot: true });
      ok = ctx.files.some((f) => m(f)) || newList.some((f) => m(f));
    } else if (ref.weak) {
      const first = p.split("/")[0]!;
      if (!dirSet.has(first) && !fileSet.has(first)) continue; // e.g. "and/or": not a repo path
      ok = fileSet.has(p) || dirSet.has(p);
    } else {
      ok = fileSet.has(p) || dirSet.has(p);
      if (!ok && !p.includes("/") && basenames.has(p)) {
        add(issue("WO004", "warn", `\`${p}\` is only a file name; use the repo-relative path so the worker edits the right file.`, ref.line));
        reported.add(p);
        continue;
      }
    }
    if (!ok) {
      reported.add(p);
      add(issue("WO004", "error", `\`${p}\` does not exist in the base snapshot${isGlob(p) ? " (the glob matches no file)" : ""}. Fix the path, or mark it \`(new)\` if the worker should create it.`, ref.line));
    }
  }
}

function lintScripts(ctx: LintContext, add: (i: LintIssue) => void): void {
  const candidates = new Set<string>();
  for (const c of ctx.parsed.verificationCommands) candidates.add(c);
  for (const a of ctx.parsed.acceptance) if (a.verify) candidates.add(a.verify);
  for (const sec of ctx.parsed.sections.values()) {
    for (const l of sec.lines) {
      if (l.inFence) {
        if (sec.key === "plan" || sec.key === "verification commands") candidates.add(l.text.trim());
        continue;
      }
      const re = /`([^`\n]+\s[^`\n]*)`/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(l.text))) candidates.add(m[1]!);
    }
  }
  const pkg = ctx.packageJson;
  const scripts = (pkg?.scripts ?? {}) as Record<string, string>;
  const deps = new Set<string>([
    ...Object.keys((pkg?.dependencies ?? {}) as object),
    ...Object.keys((pkg?.devDependencies ?? {}) as object),
    ...Object.keys((pkg?.optionalDependencies ?? {}) as object),
    ...Object.keys((pkg?.peerDependencies ?? {}) as object),
  ]);
  const reported = new Set<string>();
  const report = (key: string, i: LintIssue) => {
    if (reported.has(key)) return;
    reported.add(key);
    add(i);
  };

  for (const raw of candidates) {
    for (const cmd of raw.split(/&&|\|\||;|\|/).map((s) => s.trim())) {
      if (!cmd) continue;
      if (/(^|\s)(--filter|-F|-C|--dir|-r|--recursive|--prefix|--workspace|-w|--cwd)(\s|=|$)/.test(cmd) || /^cd\s/.test(cmd)) continue;
      let m = /^(?:[A-Z_]+=\S+\s+)*(npm|pnpm|yarn|bun)\s+run(?:-script)?\s+([A-Za-z0-9:_.@/-]+)/.exec(cmd);
      if (m) {
        const name = m[2]!;
        if (!pkg) report(`nopkg`, issue("WO005", "error", `\`${m[0]}\` references a package script, but there is no package.json at the repo root.`));
        else if (!(name in scripts)) report(`script:${name}`, issue("WO005", "error", `Script "${name}" (from \`${cmd}\`) does not exist in package.json.`));
        continue;
      }
      m = /^(?:[A-Z_]+=\S+\s+)*(npm|pnpm|yarn|bun)\s+([A-Za-z0-9:_.@/-]+)/.exec(cmd);
      if (!m) continue;
      const tool = m[1]!;
      let name = m[2]!;
      if (name.startsWith("-")) continue;
      name = SCRIPT_ALIASES[name] ?? name;
      if (tool === "npm") {
        if (["test", "start", "stop", "restart"].includes(name)) {
          if (!pkg) report("nopkg", issue("WO005", "error", `\`${cmd}\` needs a package.json at the repo root.`));
          else if (name === "test" && !("test" in scripts)) report("script:test", issue("WO005", "error", `\`${cmd}\` runs the "test" script, which does not exist in package.json.`));
        }
        continue;
      }
      if (tool === "bun") continue;
      const builtins = tool === "pnpm" ? PNPM_BUILTINS : YARN_BUILTINS;
      if (name === "test" || name === "start") {
        if (pkg && !(name in scripts)) report(`script:${name}`, issue("WO005", "error", `\`${cmd}\` runs the "${name}" script, which does not exist in package.json.`));
        continue;
      }
      if (builtins.has(name)) continue;
      if (name in scripts) continue;
      if (deps.has(name) || (BIN_PACKAGES[name] && deps.has(BIN_PACKAGES[name]!))) continue;
      if (!pkg) {
        report("nopkg", issue("WO005", "error", `\`${cmd}\` references a package script, but there is no package.json at the repo root.`));
        continue;
      }
      report(`bin:${name}`, issue("WO005", "warn", `\`${cmd}\`: package.json has no script or dependency named "${name}". Check the command.`));
    }
  }
}
