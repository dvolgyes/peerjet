import type { JobSettings } from "../ipp/template.js";
import type { Sink } from "../pdf/sink.js";

/** Resource limits that a conversion enforces while it runs. */
export interface Limits {
  maxPages: number;
  /** Largest decoded raster page. */
  maxPageBytes: number;
  maxOutputPages: number;
  /** Largest JPEG or PNG file. */
  maxImageBytes: number;
  /** Most pixels on each side of a JPEG or PNG image. */
  maxImageSide: number;
}

/** The limits of the IPP printer and the print station. */
export const limits: Limits = {
  maxPages: 1000,
  maxPageBytes: 256 * 1024 * 1024,
  maxOutputPages: 10_000,
  maxImageBytes: 64_000_000,
  maxImageSide: 10_000,
};

/** `bytes` in decimal megabytes, rounded down. */
function mb(bytes: number): string {
  return `${Math.floor(bytes / 1_000_000)} MB`;
}

/** Return an error when an image file or its pixel size is over the limits. */
export function overImage(
  t: Task,
  label: string,
  bytes: number,
  width: number,
  height: number,
): Converted | undefined {
  const { maxImageBytes: most, maxImageSide: side } = t.limits;
  if (bytes > most) return formatError(`${label} is larger than ${mb(most)}`);
  return width > side || height > side
    ? formatError(`${label} is larger than ${side} × ${side} pixels`)
    : undefined;
}

/** One conversion: the job settings and the sink that receives the PDF. */
export interface Task {
  output: Sink;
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
