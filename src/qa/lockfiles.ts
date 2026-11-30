import path from "node:path";
import YAML from "yaml";

/** name → set of resolved versions */
export type PackageSet = Map<string, Set<string>>;

export const LOCKFILE_NAMES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock", "go.sum", "poetry.lock", "uv.lock"];
export const MANIFEST_NAMES = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Gemfile", "composer.json"];

export function isLockfile(p: string): boolean {
  return LOCKFILE_NAMES.includes(path.basename(p)) || /(^|\/)requirements[^/]*\.txt$/.test(p) || /\.lock$/.test(p) || path.basename(p).includes("-lock.");
}

export function isManifest(p: string): boolean {
  return MANIFEST_NAMES.includes(path.basename(p)) || /(^|\/)requirements[^/]*\.txt$/.test(p);
}

function add(set: PackageSet, name: string, version: string): void {
  if (!name || !version) return;
  let s = set.get(name);
  if (!s) set.set(name, (s = new Set()));
  s.add(version);
}

function parseNpmLock(text: string): PackageSet {
  const set: PackageSet = new Map();
  const j = JSON.parse(text) as { packages?: Record<string, { version?: string; link?: boolean }>; dependencies?: Record<string, unknown> };
  if (j.packages) {
    for (const [k, v] of Object.entries(j.packages)) {
      if (!k || v.link) continue;
      const idx = k.lastIndexOf("node_modules/");
      if (idx < 0) continue;
      add(set, k.slice(idx + "node_modules/".length), String(v.version ?? ""));
    }
  } else if (j.dependencies) {
    const walk = (deps: Record<string, unknown>) => {
      for (const [name, v] of Object.entries(deps)) {
        const d = v as { version?: string; dependencies?: Record<string, unknown> };
        add(set, name, String(d.version ?? ""));
        if (d.dependencies) walk(d.dependencies);
      }
    };
    walk(j.dependencies);
  }
  return set;
}

/** Split "name@version" where name may be scoped (@scope/name@1.2.3). */
function splitNameVersion(key: string): [string, string] | null {
  const k = key.replace(/^\//, "").replace(/\(.*$/, "");
  const at = k.lastIndexOf("@");
  if (at <= 0) {
    // pnpm v5 style: /name/1.2.3
    const m = /^(@?[^/]+(?:\/[^/]+)?)\/(\d[^/]*)$/.exec(k);
    return m ? [m[1]!, m[2]!] : null;
  }
  return [k.slice(0, at), k.slice(at + 1)];
}

function parsePnpmLock(text: string): PackageSet {
  const set: PackageSet = new Map();
  const doc = YAML.parse(text) as { packages?: Record<string, unknown>; snapshots?: Record<string, unknown> } | null;
  for (const key of Object.keys(doc?.packages ?? {})) {
    const nv = splitNameVersion(key);
    if (nv) add(set, nv[0], nv[1]);
  }
  return set;
}

function parseYarnLock(text: string): PackageSet {
  const set: PackageSet = new Map();
  let names: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    if (!line.startsWith(" ")) {
      names = line
        .replace(/:\s*$/, "")
        .split(",")
        .map((s) => s.trim().replace(/^"|"$/g, ""))
        .map((spec) => {
          const at = spec.lastIndexOf("@");
          return at > 0 ? spec.slice(0, at) : spec;
        })
        .filter((n) => n && n !== "__metadata");
      continue;
    }
    const m = /^\s+version:?\s+"?([^"\s]+)"?/.exec(line);
    if (m && names.length) {
      for (const n of new Set(names)) add(set, n, m[1]!);
      names = [];
    }
  }
  return set;
}

/** TOML `[[package]]` blocks with name/version (Cargo.lock, poetry.lock, uv.lock). */
function parseTomlPackages(text: string): PackageSet {
  const set: PackageSet = new Map();
  let name: string | null = null;
  let version: string | null = null;
  const flush = () => {
    if (name && version) add(set, name, version);
    name = null;
    version = null;
  };
  for (const line of text.split("\n")) {
    if (/^\s*\[\[package\]\]\s*$/.test(line)) {
      flush();
      continue;
    }
    if (/^\s*\[/.test(line)) {
      flush();
      continue;
    }
    const n = /^\s*name\s*=\s*"([^"]+)"/.exec(line);
    if (n && name === null) name = n[1]!;
    const v = /^\s*version\s*=\s*"([^"]+)"/.exec(line);
    if (v && version === null) version = v[1]!;
  }
  flush();
  return set;
}

function parseGoSum(text: string): PackageSet {
  const set: PackageSet = new Map();
  for (const line of text.split("\n")) {
    const [mod, ver] = line.trim().split(/\s+/);
    if (!mod || !ver) continue;
    add(set, mod, ver.replace(/\/go\.mod$/, ""));
  }
  return set;
}

function parseRequirements(text: string): PackageSet {
  const set: PackageSet = new Map();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([A-Za-z0-9_.\-[\]]+)\s*(?:==|>=|<=|~=|!=|>|<)\s*([^\s;,]+)/.exec(line);
    if (m) add(set, m[1]!.toLowerCase(), m[2]!);
    else if (/^[A-Za-z0-9_.-]+$/.test(line)) add(set, line.toLowerCase(), "*");
  }
  return set;
}

/** package.json dependency maps (all dependency sections). */
export function parsePackageJsonDeps(text: string): PackageSet {
  const set: PackageSet = new Map();
  const j = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
  for (const sec of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [n, v] of Object.entries(j[sec] ?? {})) add(set, n, v);
  }
  return set;
}

export function parseLockfile(file: string, text: string): PackageSet | null {
  const base = path.basename(file);
  try {
    if (base === "package-lock.json" || base === "npm-shrinkwrap.json") return parseNpmLock(text);
    if (base === "pnpm-lock.yaml") return parsePnpmLock(text);
    if (base === "yarn.lock") return parseYarnLock(text);
    if (base === "Cargo.lock" || base === "poetry.lock" || base === "uv.lock") return parseTomlPackages(text);
    if (base === "go.sum") return parseGoSum(text);
    if (/^requirements[^/]*\.txt$/.test(base)) return parseRequirements(text);
    if (base === "package.json") return parsePackageJsonDeps(text);
  } catch {
    return null;
  }
  return null;
}

export interface DependencyDiff {
  lockfile: string;
  added: string[];
  changed: string[];
  removed: string[];
  parsed: boolean;
  note?: string;
}

/** Packages added (name@version), changed ("name old → new") and removed between two package sets. */
export function diffPackageSets(file: string, before: PackageSet | null, after: PackageSet | null): DependencyDiff {
  if (!before && !after) return { lockfile: file, added: [], changed: [], removed: [], parsed: false, note: "changed, not parsed" };
  const a = before ?? new Map();
  const b = after ?? new Map();
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [name, vers] of b) {
    const old = a.get(name);
    if (!old) {
      for (const v of vers) added.push(`${name}@${v}`);
      continue;
    }
    const oldList = [...old].sort();
    const newList = [...vers].sort();
    if (oldList.join(",") !== newList.join(",")) changed.push(`${name} ${oldList.join(", ")} → ${newList.join(", ")}`);
  }
  for (const [name, vers] of a) if (!b.has(name)) for (const v of vers) removed.push(`${name}@${v}`);
  return { lockfile: file, added: added.sort(), changed: changed.sort(), removed: removed.sort(), parsed: true };
}
