import type { Scope } from "../core/types.js";
import { normalizeCommand } from "../util/text.js";

export interface Section {
  key: string;
  heading: string;
  line: number;
  lines: { text: string; line: number; inFence: boolean }[];
}

export interface AcceptanceItem {
  id: string;
  text: string;
  verify: string | null;
  line: number;
}

export interface PathRef {
  path: string;
  isNew: boolean;
  line: number;
  section: string;
  inDenyList: boolean;
  weak: boolean;
}

export interface ParsedWorkOrder {
  title: string | null;
  sections: Map<string, Section>;
  scope: Scope;
  scopeLines: { allow: boolean; deny: boolean; new_files: boolean };
  planSteps: { n: number; text: string; line: number }[];
  acceptance: AcceptanceItem[];
  verificationCommands: string[];
  paths: PathRef[];
  /** Paths declared new (marked "(new)" anywhere or listed under "New files"). */
  newPaths: Set<string>;
}

export const REQUIRED_SECTIONS = [
  "objective",
  "context",
  "scope",
  "plan",
  "interfaces and contracts",
  "constraints",
  "acceptance criteria",
  "verification commands",
  "stop conditions",
] as const;

export const SECTION_TITLES: Record<string, string> = {
  objective: "Objective",
  context: "Context",
  scope: "Scope",
  plan: "Plan",
  "interfaces and contracts": "Interfaces & contracts",
  constraints: "Constraints",
  "acceptance criteria": "Acceptance criteria",
  "verification commands": "Verification commands",
  "stop conditions": "Stop conditions",
  pitfalls: "Pitfalls",
};

/** Map a heading to its canonical section key. */
export function sectionKey(heading: string): string {
  const h = heading
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (h.startsWith("interface") || h === "contracts") return "interfaces and contracts";
  if (h.startsWith("acceptance")) return "acceptance criteria";
  if (h.startsWith("verification")) return "verification commands";
  if (h.startsWith("stop")) return "stop conditions";
  if (h.startsWith("pitfall")) return "pitfalls";
  if (h.startsWith("objective") || h === "goal") return "objective";
  if (h.startsWith("constraint")) return "constraints";
  return h;
}

const KNOWN_EXT = new Set(
  (
    "ts tsx js jsx mjs cjs mts cts json jsonc json5 md mdx yml yaml toml lock txt py pyi go rs java kt kts swift c h cc cpp cxx hpp hh cs rb " +
    "php sh bash zsh fish ps1 css scss sass less html htm vue svelte astro sql graphql gql proto xml ini cfg conf example sample tf tfvars " +
    "hcl gradle properties csv tsv svg png jpg jpeg gif webp ico pdf ipynb dart ex exs erl hrl hs ml mli scala sc clj cljs lua r jl nim zig " +
    "sol prisma mod sum snap template tpl njk hbs ejs pug rst adoc tex bib cmake mk bzl bazel plist entitlements pbxproj xcconfig storyboard xib wasm"
  ).split(" "),
);
const KNOWN_FILES = new Set([
  "Makefile", "Dockerfile", "Jenkinsfile", "LICENSE", "README", "CHANGELOG", "Procfile", "Gemfile", "Rakefile", "Brewfile", "Justfile", "Containerfile",
]);

/** Strip a trailing `:line` or `:line-line` reference. */
export function stripLineRef(token: string): string {
  return token.replace(/:\d+(?:[-–]\d+)?$/, "");
}

/**
 * Heuristic: does a backticked token name a file path or glob?
 * "strong": a glob, a path with a known extension or trailing slash, a dotfile or a well-known file name.
 * "weak": slash-separated without an extension (e.g. `src/routes` — or `and/or`); the linter only
 * treats it as a path when its first segment exists in the repo.
 */
export function pathKind(raw: string): "strong" | "weak" | false {
  const t = stripLineRef(raw.trim());
  if (!t || t.length > 300) return false;
  if (/\s/.test(t)) return false;
  if (t.startsWith("-") || t.startsWith("$") || t.startsWith("@")) return false;
  if (/[()<>"'`=,;|&\\]/.test(t) || t.includes("://")) return false;
  if (/^[A-Z][A-Za-z]+\.js$/.test(t)) return false; // Node.js, Vue.js, Next.js …
  if (/^\d/.test(t) && !t.includes("/")) return false; // versions like 4.19.2
  const hasGlob = /[*?[\]{}]/.test(t);
  const base = t.replace(/\/+$/, "").split("/").pop() ?? "";
  const ext = /\.([A-Za-z0-9]{1,12})$/.exec(base)?.[1]?.toLowerCase();
  if (hasGlob) return t.includes("/") || t.includes("*") ? "strong" : false;
  if (t.includes("/")) {
    if (t === "/" || t.startsWith("//")) return false;
    if (t.endsWith("/") || (ext && KNOWN_EXT.has(ext)) || KNOWN_FILES.has(base)) return "strong";
    return "weak";
  }
  if (base.startsWith(".") && base.length > 1 && /^\.[A-Za-z0-9._-]+$/.test(base)) return "strong"; // .env.test, .gitignore
  if (KNOWN_FILES.has(base)) return "strong";
  if (ext && KNOWN_EXT.has(ext)) return "strong";
  return false;
}

export function isPathLike(raw: string): boolean {
  return pathKind(raw) !== false;
}

function backticks(s: string): { token: string; end: number }[] {
  const out: { token: string; end: number }[] = [];
  const re = /`([^`\n]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push({ token: m[1]!, end: m.index + m[0].length });
  return out;
}

function normalizeScopePath(p: string): string {
  return stripLineRef(p.trim()).replace(/^\.\//, "");
}

export function parseWorkOrder(md: string): ParsedWorkOrder {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const sections = new Map<string, Section>();
  let title: string | null = null;
  let current: Section | null = null;
  let fence: string | null = null;

  lines.forEach((text, idx) => {
    const line = idx + 1;
    const fm = /^\s*(`{3,}|~{3,})/.exec(text);
    if (fm) {
      const marker = fm[1]!;
      if (fence === null) fence = marker[0]!.repeat(3);
      else if (marker.startsWith(fence)) fence = null;
      current?.lines.push({ text, line, inFence: true });
      return;
    }
    if (fence === null) {
      const h1 = /^#\s+(.+?)\s*#*\s*$/.exec(text);
      if (h1 && title === null) {
        title = h1[1]!.replace(/^work order:\s*/i, "").trim();
        return;
      }
      const h2 = /^##\s+(.+?)\s*#*\s*$/.exec(text);
      if (h2) {
        const key = sectionKey(h2[1]!);
        current = { key, heading: h2[1]!, line, lines: [] };
        if (!sections.has(key)) sections.set(key, current);
        else {
          // Duplicate heading: append to the first occurrence.
          current = sections.get(key)!;
        }
        return;
      }
    }
    current?.lines.push({ text, line, inFence: fence !== null });
  });

  // --- Scope -------------------------------------------------------------
  const scope: Scope = { allow: [], deny: [], new_files: [] };
  const scopeLines = { allow: false, deny: false, new_files: false };
  const newPaths = new Set<string>();
  const sec = sections.get("scope");
  if (sec) {
    let key: "allow" | "deny" | "new_files" | null = null;
    for (const l of sec.lines) {
      if (l.inFence) continue;
      const top = /^[-*+]\s+(?:\*\*)?\s*(allowed to change|allowed|may change|must not change|do not change|forbidden|new files?)\s*(?:\*\*)?\s*:?\s*(?:\*\*)?(.*)$/i.exec(l.text);
      if (top) {
        const label = top[1]!.toLowerCase();
        key = label.startsWith("allow") || label.startsWith("may") ? "allow" : label.startsWith("new") ? "new_files" : "deny";
        scopeLines[key] = true;
        addScopeTokens(top[2]!, key);
        continue;
      }
      if (/^[-*+]\s+/.test(l.text)) {
        key = null; // another top-level bullet ends the list
        continue;
      }
      if (key && /^\s+\S/.test(l.text)) addScopeTokens(l.text, key);
    }
  }
  function addScopeTokens(rest: string, key: "allow" | "deny" | "new_files") {
    for (const b of backticks(rest)) {
      const p = normalizeScopePath(b.token);
      if (!p) continue;
      scope[key].push(p);
      const after = rest.slice(b.end);
      if (key === "new_files" || /^\s*\(new\)/i.test(after)) newPaths.add(p);
    }
  }

  // --- Plan --------------------------------------------------------------
  const planSteps: { n: number; text: string; line: number }[] = [];
  for (const l of sections.get("plan")?.lines ?? []) {
    if (l.inFence) continue;
    const m = /^(\d+)[.)]\s+(.+)$/.exec(l.text);
    if (m) planSteps.push({ n: Number(m[1]), text: m[2]!.trim(), line: l.line });
  }

  // --- Acceptance criteria ------------------------------------------------
  const acceptance: AcceptanceItem[] = [];
  let cur: AcceptanceItem | null = null;
  for (const l of sections.get("acceptance criteria")?.lines ?? []) {
    if (l.inFence) continue;
    const item = /^[-*+]\s+(.*)$/.exec(l.text) ?? /^(\d+[.)]\s+.*)$/.exec(l.text);
    if (item && !/^\s/.test(l.text)) {
      let body = item[1]!.replace(/^\d+[.)]\s+/, "");
      const idm = /^(?:\*\*)?\s*\[?((?:AC|A)[-_]?\d+[a-z]?)\]?\s*(?:\*\*)?\s*[:.)\-–—]?\s*(?:\*\*)?\s*(.*)$/i.exec(body);
      let id: string;
      if (idm) {
        id = idm[1]!.toUpperCase().replace(/[-_]/g, "");
        body = idm[2]!;
      } else {
        id = `AC${acceptance.length + 1}`;
      }
      cur = { id, text: body.trim(), verify: null, line: l.line };
      const inlineVerify = /\bverify\s*:\s*(.+)$/i.exec(body);
      if (inlineVerify) {
        cur.verify = cleanCommand(inlineVerify[1]!);
        cur.text = body.slice(0, inlineVerify.index).trim();
      }
      acceptance.push(cur);
      continue;
    }
    if (cur) {
      const v = /^\s*(?:[-*+]\s+)?(?:\*\*)?verify(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+)$/i.exec(l.text);
      if (v && !cur.verify) cur.verify = cleanCommand(v[1]!);
    }
  }

  // --- Verification commands ------------------------------------------------
  const verificationCommands: string[] = [];
  const vsec = sections.get("verification commands");
  if (vsec) {
    const fenced = vsec.lines.filter((l) => l.inFence && !/^\s*(`{3,}|~{3,})/.test(l.text));
    if (fenced.length) {
      let acc = "";
      for (const l of fenced) {
        const t = l.text.trim();
        if (!t || t.startsWith("#")) continue;
        if (t.endsWith("\\")) {
          acc += t.slice(0, -1).trim() + " ";
          continue;
        }
        verificationCommands.push(normalizeCommand((acc + t).replace(/^\$\s+/, "")));
        acc = "";
      }
      if (acc.trim()) verificationCommands.push(normalizeCommand(acc));
    } else {
      for (const l of vsec.lines) {
        const m = /^[-*+\d.)\s]*`([^`]+)`/.exec(l.text);
        if (m) verificationCommands.push(normalizeCommand(m[1]!));
      }
    }
  }

  // --- Referenced paths ---------------------------------------------------
  const paths: PathRef[] = [];
  const denySet = new Set(scope.deny);
  for (const [key, s] of sections) {
    for (const l of s.lines) {
      if (l.inFence) continue;
      const isDenyLine = key === "scope" && /must not change|do not change|forbidden/i.test(l.text);
      for (const b of backticks(l.text)) {
        const kind = pathKind(b.token);
        if (!kind) continue;
        const p = normalizeScopePath(b.token);
        const after = l.text.slice(b.end);
        const isNew = /^\s*\(new\)/i.test(after);
        if (isNew) newPaths.add(p);
        paths.push({
          path: p, isNew, line: l.line, section: key,
          inDenyList: isDenyLine || (denySet.has(p) && key === "scope"),
          weak: kind === "weak",
        });
      }
    }
  }
  for (const p of paths) if (newPaths.has(p.path)) p.isNew = true;

  return { title, sections, scope, scopeLines, planSteps, acceptance, verificationCommands, paths, newPaths };
}

function cleanCommand(s: string): string {
  let t = s.trim();
  const bt = /^`([^`]+)`/.exec(t);
  if (bt) t = bt[1]!;
  return normalizeCommand(t.replace(/^\$\s+/, ""));
}

/** Constraints text forbids new dependencies ("No new dependencies", "do not add packages", …). */
export function forbidsNewDependencies(wo: ParsedWorkOrder): boolean {
  const text = (wo.sections.get("constraints")?.lines ?? []).map((l) => l.text).join("\n");
  return /\bno new (?:dependencies|deps|packages|libraries)\b|\b(?:do not|don't|must not|never) (?:add|install|introduce) (?:any )?(?:new )?(?:dependencies|deps|packages|libraries)\b/i.test(text);
}
