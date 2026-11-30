export interface DiffLine {
  line: number;
  text: string;
}

export interface DiffFile {
  path: string;
  oldPath: string | null;
  isNew: boolean;
  isDeleted: boolean;
  binary: boolean;
  added: DiffLine[];
  removed: DiffLine[];
}

function unquote(p: string): string {
  if (p.startsWith('"') && p.endsWith('"')) {
    try {
      return JSON.parse(p) as string;
    } catch {
      return p.slice(1, -1);
    }
  }
  return p;
}

function stripPrefix(p: string): string {
  const u = unquote(p.trim());
  if (u === "/dev/null") return u;
  return u.replace(/^[ab]\//, "");
}

/** Parse a unified diff (as produced by `git diff`) into per-file added/removed lines with line numbers. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let newLine = 0;
  let oldLine = 0;
  let inHunk = false;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/.exec(raw);
      cur = { path: m ? m[2]! : raw.slice(11), oldPath: m ? m[1]! : null, isNew: false, isDeleted: false, binary: false, added: [], removed: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (raw.startsWith("new file mode")) cur.isNew = true;
      else if (raw.startsWith("deleted file mode")) cur.isDeleted = true;
      else if (raw.startsWith("Binary files") || raw.startsWith("GIT binary patch")) cur.binary = true;
      else if (raw.startsWith("rename to ")) cur.path = unquote(raw.slice(10));
      else if (raw.startsWith("rename from ")) cur.oldPath = unquote(raw.slice(12));
      else if (raw.startsWith("--- ")) {
        const p = stripPrefix(raw.slice(4));
        if (p !== "/dev/null") cur.oldPath = p;
      } else if (raw.startsWith("+++ ")) {
        const p = stripPrefix(raw.slice(4));
        if (p !== "/dev/null") cur.path = p;
      }
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) {
      oldLine = Number(h[1]);
      newLine = Number(h[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("+")) {
      cur.added.push({ line: newLine, text: raw.slice(1) });
      newLine++;
    } else if (raw.startsWith("-")) {
      cur.removed.push({ line: oldLine, text: raw.slice(1) });
      oldLine++;
    } else if (raw.startsWith(" ") || raw === "") {
      newLine++;
      oldLine++;
    } else if (raw.startsWith("\\")) {
      // "\ No newline at end of file"
    } else {
      inHunk = false;
    }
  }
  return files;
}
