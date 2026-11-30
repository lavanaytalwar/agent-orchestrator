import { git, gitRaw } from "./git.js";

export type ChangeKind = "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed";

export interface FileStat {
  path: string;
  old_path?: string;
  change: ChangeKind;
  added: number;
  deleted: number;
  binary: boolean;
}

const KIND: Record<string, ChangeKind> = {
  A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type_changed",
};

/** Parse `git diff -z --name-status -M` output. */
export function parseNameStatusZ(out: string): { status: string; path: string; old_path?: string }[] {
  const parts = out.split("\0");
  const res: { status: string; path: string; old_path?: string }[] = [];
  for (let i = 0; i < parts.length; ) {
    const st = parts[i++];
    if (!st) continue;
    const letter = st[0]!;
    if (letter === "R" || letter === "C") {
      const oldp = parts[i++]!;
      const newp = parts[i++]!;
      res.push({ status: letter, path: newp, old_path: oldp });
    } else {
      res.push({ status: letter, path: parts[i++]! });
    }
  }
  return res;
}

/** Parse `git diff -z --numstat -M` output. */
export function parseNumstatZ(out: string): Map<string, { added: number; deleted: number; binary: boolean }> {
  const map = new Map<string, { added: number; deleted: number; binary: boolean }>();
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++];
    if (!head) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head);
    if (!m) continue;
    const binary = m[1] === "-" || m[2] === "-";
    const added = binary ? 0 : Number(m[1]);
    const deleted = binary ? 0 : Number(m[2]);
    let p = m[3]!;
    if (p === "") {
      // rename/copy: old and new paths follow as separate fields
      i++; // old path
      p = parts[i++]!;
    }
    map.set(p, { added, deleted, binary });
  }
  return map;
}

/** Per-file change kind and line counts between two commits (or a commit and the working tree). */
export async function diffStat(cwd: string, from: string, to: string | null, paths: string[] = []): Promise<FileStat[]> {
  const range = to ? [from, to] : [from];
  const tail = paths.length ? ["--", ...paths] : [];
  const [ns, num] = await Promise.all([
    git(["diff", "-z", "--name-status", "-M", "--no-ext-diff", ...range, ...tail], { cwd, timeoutMs: 300_000 }),
    git(["diff", "-z", "--numstat", "-M", "--no-ext-diff", ...range, ...tail], { cwd, timeoutMs: 300_000 }),
  ]);
  const counts = parseNumstatZ(num);
  return parseNameStatusZ(ns).map((e) => {
    const c = counts.get(e.path) ?? { added: 0, deleted: 0, binary: false };
    const fs: FileStat = { path: e.path, change: KIND[e.status] ?? "modified", added: c.added, deleted: c.deleted, binary: c.binary };
    if (e.old_path) fs.old_path = e.old_path;
    return fs;
  });
}

export function totals(stats: FileStat[]): { files: number; added: number; deleted: number } {
  return stats.reduce((t, s) => ({ files: t.files + 1, added: t.added + s.added, deleted: t.deleted + s.deleted }), {
    files: 0, added: 0, deleted: 0,
  });
}

/** Unified diff text between two commits. `binary` produces an apply-able patch. */
export async function diffPatch(cwd: string, from: string, to: string, opts: { binary?: boolean; paths?: string[] } = {}): Promise<string> {
  const args = ["diff", "--no-color", "--no-ext-diff", "-M"];
  if (opts.binary) args.push("--binary", "--full-index");
  args.push(from, to);
  if (opts.paths?.length) args.push("--", ...opts.paths);
  return git(args, { cwd, timeoutMs: 300_000 });
}

/** Names of files that differ between two commits. */
export async function changedNames(cwd: string, from: string, to: string): Promise<string[]> {
  const res = await gitRaw(["diff", "--name-only", "-z", from, to], { cwd, allowFail: true });
  if (res.code !== 0) return [];
  return res.stdout.split("\0").filter(Boolean);
}
