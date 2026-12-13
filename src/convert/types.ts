import type { JobSettings } from "../ipp/template.js";

/** Resource limits that a conversion enforces while it runs. */
export interface Limits {
  maxPages: number;
  maxPageBytes: number;
  maxOutputPages: number;
}

/** Input of one conversion: a spooled document and the file to create. */
export interface Task {
  input: string;
  output: string;
  settings: JobSettings;
  signal: AbortSignal;
  limits: Limits;
}

export type Converted =
  | {
      kind: "ok";
      pages: number;
      sheets: number;
      format: string;
      note?: string;
    }
  | { kind: "error"; reason: string; message: string };

/** Return a conversion failure caused by the document content. */
export function formatError(message: string): Converted {
  return { kind: "error", reason: "document-format-error", message };
}

/** Return a job failure that the job settings cause. */
export function settingsError(message: string): Converted {
  return { kind: "error", reason: "aborted-by-system", message };
}

/** Return an error when `pages` source pages times the job copies exceed the output limit. */
export function overLimit(t: Task, pages: number): Converted | undefined {
  const total = pages * t.settings.copies;
  return total > t.limits.maxOutputPages
    ? settingsError(
        `${t.settings.copies} copies of ${pages} pages exceed ${t.limits.maxOutputPages} output pages`,
      )
    : undefined;
}
