import type { JobSettings } from "../ipp/template.js";

/** Resource limits that a conversion enforces while it runs. */
export interface Limits {
  maxPages: number;
  maxPageBytes: number;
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
  | { kind: "ok"; pages: number; format: string }
  | { kind: "error"; reason: string; message: string };

/** Return a conversion failure caused by the document content. */
export function formatError(message: string): Converted {
  return { kind: "error", reason: "document-format-error", message };
}
