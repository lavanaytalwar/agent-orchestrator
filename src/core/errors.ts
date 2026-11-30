/**
 * Every error returned to Claude says what happened, the likely cause, the next
 * step and which workers are available (FR-ERR-4, §14.2).
 */
export class OrchError extends Error {
  constructor(
    readonly code: string,
    readonly what_happened: string,
    readonly likely_cause: string,
    readonly next_step: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(what_happened);
    this.name = "OrchError";
  }
}

export interface ErrorPayload {
  error: {
    code: string;
    what_happened: string;
    likely_cause: string;
    next_step: string;
    suggested_workers: string[];
    details?: Record<string, unknown>;
  };
}

export function toErrorPayload(err: unknown, suggested: string[]): ErrorPayload {
  if (err instanceof OrchError) {
    const e: ErrorPayload["error"] = {
      code: err.code,
      what_happened: err.what_happened,
      likely_cause: err.likely_cause,
      next_step: err.next_step,
      suggested_workers: suggested,
    };
    if (err.details) e.details = err.details;
    return { error: e };
  }
  const name = (err as Error)?.name ?? "Error";
  const msg = (err as Error)?.message ?? String(err);
  if (name === "ConfigError") {
    return {
      error: {
        code: "config_error", what_happened: msg, likely_cause: "The Orchestrator or project config file is invalid.",
        next_step: "Fix the file named in the message, then retry. `orch doctor` validates the config.", suggested_workers: suggested,
      },
    };
  }
  if (name === "GitError") {
    return {
      error: {
        code: "git_error", what_happened: msg, likely_cause: "A git command failed (see the message).",
        next_step: "Check the repository state (locked index, missing refs, permissions) and retry.", suggested_workers: suggested,
      },
    };
  }
  return {
    error: {
      code: "internal_error", what_happened: msg, likely_cause: "Unexpected error inside the Orchestrator.",
      next_step: "Retry once; if it persists, check ~/.orchestrator/logs and run `orch doctor`.", suggested_workers: suggested,
    },
  };
}

export const notFound = (jobId: string) =>
  new OrchError("job_not_found", `No job with id "${jobId}".`, "The id is wrong or the job was garbage-collected.", "Use list_jobs to find the job id.");
