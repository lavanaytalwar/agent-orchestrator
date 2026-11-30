import picomatch from "picomatch";
import type { DiffFile } from "./unidiff.js";
import { findSecrets } from "../security/redact.js";
import { isLockfile, isManifest } from "./lockfiles.js";

export interface RedFlag {
  type:
    | "test_skipped" | "suppression_added" | "debug_leftover" | "todo_added" | "deps_changed" | "ci_changed" | "test_deleted"
    | "generated_edit" | "large_or_binary" | "secret_like" | "out_of_scope";
  path: string;
  line?: number;
  excerpt?: string;
  detail?: string;
}

const LINE_RULES: { type: RedFlag["type"]; re: RegExp; pyOnly?: boolean }[] = [
  { type: "test_skipped", re: /\.(skip|only)\(|\bx(it|describe|test)\(|@pytest\.mark\.skip|\bt\.Skip\(|#\[ignore\]/ },
  { type: "suppression_added", re: /eslint-disable|@ts-ignore|@ts-expect-error|#\s*type:\s*ignore|#\s*noqa|\/\/\s*nolint|#\[allow\(/ },
  { type: "debug_leftover", re: /console\.(log|debug)\(|\bdebugger;|\bdbg!\(|\bfmt\.Println\(/ },
  { type: "todo_added", re: /\b(TODO|FIXME|XXX|HACK)\b/ },
];
const PY_PRINT = /(^|[^\w.])print\(/;

const isCi = picomatch([".github/**", ".gitlab-ci.yml", ".gitlab/**", ".circleci/**", "Jenkinsfile", "**/Jenkinsfile", ".buildkite/**", "azure-pipelines.yml", ".travis.yml"], { dot: true });
const isGenerated = picomatch(
  ["dist/**", "**/dist/**", "vendor/**", "**/vendor/**", "**/node_modules/**", "**/*.min.*", "**/*_pb2.py", "**/*_pb2_grpc.py", "**/*.pb.go", "**/*.generated.*", "**/__generated__/**", "**/*.g.dart"],
  { dot: true },
);
const isTestPath = picomatch(
  ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**", "**/test_*.py", "**/*_test.py", "**/*_test.go", "test_*.py", "*_test.go", "**/*Test.java", "**/*Tests.cs"],
  { dot: true },
);
const TEST_CASE = /\b(?:it|test)(?:\.each\([^)]*\))?\s*\(\s*['"`]|^\s*def test_|^\s*func Test\w*\(|#\[test\]|@Test\b/;

export function isTestFile(p: string): boolean {
  return isTestPath(p);
}

const MAX_PER_TYPE = 15;
const LARGE_BYTES = 500 * 1024;

export interface RedFlagResult {
  flags: RedFlag[];
  counts: Record<string, number>;
}

/** Scan the added lines (and file-level facts) of a diff for red flags (§9.1). */
export function detectRedFlags(files: DiffFile[], opts: { sizes?: Map<string, number> } = {}): RedFlagResult {
  const flags: RedFlag[] = [];
  const counts: Record<string, number> = {};
  const push = (f: RedFlag) => {
    counts[f.type] = (counts[f.type] ?? 0) + 1;
    if (counts[f.type]! <= MAX_PER_TYPE) flags.push(f);
  };
  for (const f of files) {
    const p = f.path;
    const test = isTestPath(p);
    if (f.isDeleted && test) push({ type: "test_deleted", path: f.oldPath ?? p, detail: "test file deleted" });
    if (isCi(p)) push({ type: "ci_changed", path: p });
    if (isGenerated(p)) push({ type: "generated_edit", path: p });
    if (!f.isDeleted && (isLockfile(p) || (isManifest(p) && !p.endsWith("package.json")))) push({ type: "deps_changed", path: p });
    const size = opts.sizes?.get(p);
    if (f.binary || (size !== undefined && size > LARGE_BYTES)) {
      push({ type: "large_or_binary", path: p, detail: f.binary ? "binary file" : `${Math.round((size ?? 0) / 1024)} KB` });
    }
    if (f.isDeleted) continue;
    for (const l of f.added) {
      for (const r of LINE_RULES) {
        if (r.type === "debug_leftover" && test) continue;
        if (r.re.test(l.text)) push({ type: r.type, path: p, line: l.line, excerpt: l.text.trim().slice(0, 160) });
      }
      if (p.endsWith(".py") && !test && PY_PRINT.test(l.text)) {
        push({ type: "debug_leftover", path: p, line: l.line, excerpt: l.text.trim().slice(0, 160) });
      }
      const secrets = findSecrets(l.text);
      if (secrets.length) push({ type: "secret_like", path: p, line: l.line, detail: secrets.map((s) => s.kind).join(", ") });
    }
    if (test && !f.isDeleted) {
      const removedCases = f.removed.filter((l) => TEST_CASE.test(l.text)).length;
      const addedCases = f.added.filter((l) => TEST_CASE.test(l.text)).length;
      if (removedCases > addedCases) push({ type: "test_deleted", path: p, detail: `net ${removedCases - addedCases} fewer test case(s)` });
    }
  }
  return { flags, counts };
}
