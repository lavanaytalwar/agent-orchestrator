import crypto from "node:crypto";

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

/** `j-<yymmdd>-<4 base32>`, e.g. `j-261125-7qk2` (§11.1). */
export function newJobId(now = new Date()): string {
  const yy = String(now.getFullYear() % 100).padStart(2, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const bytes = crypto.randomBytes(4);
  let s = "";
  for (let i = 0; i < 4; i++) s += B32[bytes[i]! % 32];
  return `j-${yy}${mm}${dd}-${s}`;
}

export const JOB_ID_RE = /^j-\d{6}-[a-z2-7]{4,8}$/;
