import picomatch from "picomatch";
import type { Scope } from "../core/types.js";

type Matcher = (p: string) => boolean;

function expand(pattern: string): string[] {
  const p = pattern.replace(/^\.\//, "").trim();
  if (!p) return [];
  if (p.endsWith("/")) return [`${p}**`];
  // A bare directory name also covers everything below it.
  return [p, `${p}/**`];
}

export function compileGlobs(patterns: string[]): Matcher {
  const globs = patterns.flatMap(expand);
  if (!globs.length) return () => false;
  return picomatch(globs, { dot: true });
}

export interface ScopeMatcher {
  check(path: string): { in_scope: boolean; reason?: "not_allowed" | "denied" | "protected" };
}

/**
 * In scope = matches "Allowed to change" or "New files", and matches neither
 * "Must not change" nor the project's protected paths (§11.5).
 */
export function compileScope(scope: Scope, protectedPaths: string[] = []): ScopeMatcher {
  const allow = compileGlobs([...scope.allow, ...scope.new_files]);
  const deny = compileGlobs(scope.deny);
  const prot = compileGlobs(protectedPaths);
  return {
    check(p: string) {
      if (deny(p)) return { in_scope: false, reason: "denied" };
      if (prot(p)) return { in_scope: false, reason: "protected" };
      if (!allow(p)) return { in_scope: false, reason: "not_allowed" };
      return { in_scope: true };
    },
  };
}

export function isGlob(p: string): boolean {
  return picomatch.scan(p).isGlob;
}
