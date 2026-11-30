import { z } from "zod";

/** `report.schema.json` (§8.5): strict-mode compatible, every property required. */
export const REPORT_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "OrchestratorWorkerReport",
  type: "object",
  additionalProperties: false,
  required: ["status", "summary", "steps", "files_changed", "commands_run", "acceptance", "deviations", "assumptions", "open_questions"],
  properties: {
    status: { type: "string", enum: ["completed", "partial", "blocked", "failed"] },
    summary: { type: "string", description: "What was done. For research/review modes: the full findings in Markdown." },
    steps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["step", "status", "notes"],
        properties: {
          step: { type: "integer" },
          status: { type: "string", enum: ["done", "skipped", "failed"] },
          notes: { type: "string" },
        },
      },
    },
    files_changed: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "change", "purpose"],
        properties: {
          path: { type: "string" },
          change: { type: "string", enum: ["added", "modified", "deleted", "renamed"] },
          purpose: { type: "string" },
        },
      },
    },
    commands_run: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["command", "exit_code", "result"],
        properties: {
          command: { type: "string" },
          exit_code: { type: ["integer", "null"] },
          result: { type: "string" },
        },
      },
    },
    acceptance: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "met", "evidence"],
        properties: { id: { type: "string" }, met: { type: "boolean" }, evidence: { type: "string" } },
      },
    },
    deviations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["what", "why"],
        properties: { what: { type: "string" }, why: { type: "string" } },
      },
    },
    assumptions: { type: "array", items: { type: "string" } },
    open_questions: { type: "array", items: { type: "string" } },
  },
} as const;

export const ReportSchema = z
  .object({
    status: z.enum(["completed", "partial", "blocked", "failed"]),
    summary: z.string(),
    steps: z.array(z.object({ step: z.number().int(), status: z.enum(["done", "skipped", "failed"]), notes: z.string() }).strict()),
    files_changed: z.array(
      z.object({ path: z.string(), change: z.enum(["added", "modified", "deleted", "renamed"]), purpose: z.string() }).strict(),
    ),
    commands_run: z.array(z.object({ command: z.string(), exit_code: z.number().int().nullable(), result: z.string() }).strict()),
    acceptance: z.array(z.object({ id: z.string(), met: z.boolean(), evidence: z.string() }).strict()),
    deviations: z.array(z.object({ what: z.string(), why: z.string() }).strict()),
    assumptions: z.array(z.string()),
    open_questions: z.array(z.string()),
  })
  .strict();

export type WorkerReport = z.infer<typeof ReportSchema>;

export interface ReportResult {
  report?: WorkerReport;
  /** Parsed JSON even when it failed validation (kept for QA). */
  raw?: unknown;
  errors: string[];
  source?: "final_json" | "last_message" | "fenced_json";
}

export function validateReport(value: unknown): { report?: WorkerReport; errors: string[] } {
  const res = ReportSchema.safeParse(value);
  if (res.success) return { report: res.data, errors: [] };
  const errors = res.error.issues.slice(0, 20).map((i) => {
    const at = i.path.length ? i.path.join(".") : "(root)";
    if (i.code === "unrecognized_keys") return `${at}: unexpected key(s) ${i.keys.join(", ")}`;
    return `${at}: ${i.message}`;
  });
  return { errors };
}

/** Every fenced ```json block in `text`, in order. */
export function fencedJsonBlocks(text: string): string[] {
  const out: string[] = [];
  const re = /```(?:json|JSON)?[ \t]*\n([\s\S]*?)\n?```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1]!.trim());
  return out;
}

/** Parse the last fenced JSON block, else the whole text as JSON, else the last {...} span. */
export function extractJsonFromText(text: string): { value?: unknown; error?: string; how?: "fenced" | "whole" | "span" } {
  const blocks = fencedJsonBlocks(text);
  if (blocks.length) {
    const last = blocks[blocks.length - 1]!;
    try {
      return { value: JSON.parse(last), how: "fenced" };
    } catch (err) {
      return { error: `the last fenced json block is not valid JSON: ${(err as Error).message}` };
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      return { value: JSON.parse(trimmed), how: "whole" };
    } catch {
      /* fall through */
    }
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return { value: JSON.parse(trimmed.slice(start, end + 1)), how: "span" };
    } catch {
      /* fall through */
    }
  }
  return { error: "no JSON report found in the final message" };
}

/** The repair-turn message (FR-ERR-3). */
export function repairMessage(errors: string[]): string {
  return (
    `Your final report was invalid: ${errors.slice(0, 12).join("; ")}. ` +
    "Reply with ONLY the corrected JSON report in one fenced json block. Do not run any more commands or change any files."
  );
}
