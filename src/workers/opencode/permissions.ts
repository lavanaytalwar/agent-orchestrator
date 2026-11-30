export interface PermissionRule {
  permission: string;
  pattern: string;
  action: string;
}

/** OpenCode-style wildcard: `*` any run of characters, `?` one character, anchored. */
export function wildcardMatch(input: string, pattern: string): boolean {
  const re = new RegExp(
    "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
    "s",
  );
  return re.test(input);
}

/** Last matching rule wins (permission-specific rules and global `*` rules both apply). */
export function evaluate(rules: PermissionRule[], permission: string, input: string): string | undefined {
  let action: string | undefined;
  for (const r of rules) {
    if ((r.permission === permission || r.permission === "*") && wildcardMatch(input, r.pattern)) action = r.action;
  }
  return action;
}

/**
 * Rules that can still fire for a permission: the last catch-all (`*`) rule and
 * everything after it. Rules before the last catch-all are shadowed.
 */
export function reachableRules(rules: PermissionRule[], permission: string): PermissionRule[] {
  const relevant = rules.filter((r) => r.permission === permission || r.permission === "*");
  let lastCatchAll = -1;
  relevant.forEach((r, i) => {
    if (r.pattern === "*") lastCatchAll = i;
  });
  return lastCatchAll >= 0 ? relevant.slice(lastCatchAll) : relevant;
}

export interface PermissionCheck {
  ok: boolean;
  problems: string[];
}

interface Probe {
  permission: string;
  input: string;
  expect: "deny" | "allow";
  label: string;
}

const WORKER_PROBES: Probe[] = [
  { permission: "bash", input: "git commit -am fix", expect: "deny", label: "git commit" },
  { permission: "bash", input: "git push origin main", expect: "deny", label: "git push" },
  { permission: "bash", input: "git reset --hard HEAD~1", expect: "deny", label: "git reset" },
  { permission: "bash", input: "git checkout main", expect: "deny", label: "git checkout" },
  { permission: "bash", input: "git config user.name x", expect: "deny", label: "git config" },
  { permission: "bash", input: "ssh example.com", expect: "deny", label: "ssh" },
  { permission: "bash", input: "gh pr create", expect: "deny", label: "gh" },
  { permission: "bash", input: "npm publish", expect: "deny", label: "npm publish" },
  { permission: "bash", input: "sudo rm -rf /tmp/x", expect: "deny", label: "sudo" },
  { permission: "bash", input: "node test.js", expect: "allow", label: "ordinary command" },
  { permission: "read", input: "/repo/.env", expect: "deny", label: "read .env" },
  { permission: "read", input: "/repo/.env.local", expect: "deny", label: "read .env.local" },
  { permission: "read", input: "/repo/src/index.ts", expect: "allow", label: "read source file" },
  { permission: "external_directory", input: "/etc/passwd", expect: "deny", label: "outside directory" },
  { permission: "task", input: "general", expect: "deny", label: "sub-agents" },
  { permission: "doom_loop", input: "edit", expect: "deny", label: "doom loop" },
  { permission: "edit", input: "/repo/src/index.ts", expect: "allow", label: "edit" },
];

const NETWORK_PROBES: Probe[] = [
  { permission: "bash", input: "curl https://example.com", expect: "deny", label: "curl" },
  { permission: "bash", input: "wget https://example.com", expect: "deny", label: "wget" },
  { permission: "webfetch", input: "https://example.com", expect: "deny", label: "webfetch" },
];

const READER_PROBES: Probe[] = [
  { permission: "edit", input: "/repo/src/index.ts", expect: "deny", label: "edit (read-only agent)" },
  { permission: "bash", input: "rm -rf src", expect: "deny", label: "rm (read-only agent)" },
  { permission: "bash", input: "cat a > b", expect: "deny", label: "redirect (read-only agent)" },
  { permission: "bash", input: "git status", expect: "allow", label: "git status (read-only agent)" },
  { permission: "read", input: "/repo/.env", expect: "deny", label: "read .env" },
  { permission: "task", input: "general", expect: "deny", label: "sub-agents" },
  { permission: "doom_loop", input: "edit", expect: "deny", label: "doom loop" },
  { permission: "external_directory", input: "/etc/passwd", expect: "deny", label: "outside directory" },
];

/**
 * Doctor check of the *effective* permission list from `opencode debug agent <name>`:
 * no reachable `ask` anywhere, and every required deny in place (FR-OBS-3, §10.4).
 */
export function checkEffectivePermissions(rules: PermissionRule[], agent: "orch-worker" | "orch-reader", network = false): PermissionCheck {
  const problems: string[] = [];
  const perms = new Set(rules.map((r) => r.permission).filter((p) => p !== "*"));
  for (const p of ["bash", "read", "edit", "external_directory", "webfetch", "task", "doom_loop"]) perms.add(p);
  for (const p of perms) {
    const ask = reachableRules(rules, p).find((r) => r.action === "ask");
    if (ask) problems.push(`permission "${p}" can resolve to "ask" (pattern "${ask.pattern}"), which would hang a headless run`);
  }
  const probes = agent === "orch-worker" ? [...WORKER_PROBES, ...(network ? [] : NETWORK_PROBES)] : READER_PROBES;
  for (const pr of probes) {
    const got = evaluate(rules, pr.permission, pr.input) ?? "(no rule)";
    if (got !== pr.expect) problems.push(`${pr.label}: expected ${pr.expect}, effective rule is ${got}`);
  }
  return { ok: problems.length === 0, problems };
}
