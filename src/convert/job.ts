/** One conversion request of a print station and its reply; the page worker and the CLI worker both run it. */

import type { Kind } from "../core/protocol.js";
import type { JobSettings } from "../ipp/template.js";
import { memory } from "../pdf/sink.js";
import { convertJpeg } from "./jpeg.js";
import { convertPdf } from "./pdf.js";
import { convertPng } from "./png.js";
import type { Converted, Limits, Task } from "./types.js";

export type Request = {
  readonly kind: Kind;
  readonly data: Uint8Array<ArrayBuffer>;
  readonly settings: JobSettings;
  readonly limits: Limits;
};

export type Reply =
  | {
      readonly kind: "ok";
      readonly pdf: Uint8Array<ArrayBuffer>;
      readonly pages: number;
    }
  | { readonly kind: "error"; readonly message: string };

const converters: Readonly<
  Record<Kind, (t: Task, data: Uint8Array) => Promise<Converted>>
> = { pdf: convertPdf, jpeg: convertJpeg, png: convertPng };

/** Converts the request into one PDF, or says why it cannot. */
export async function run({
  kind,
  data,
  settings,
  limits,
}: Request): Promise<Reply> {
  const output = memory();
  const signal = new AbortController().signal;
  const done = await converters[kind](
    { output, settings, signal, limits },
    data,
  );
  if (done.kind === "error") return { kind: "error", message: done.message };
  return {
    kind: "ok",
    pdf: new Uint8Array(output.bytes()),
    pages: done.pages,
  };
}

/** The reply for a converter that threw. */
export function thrown(error: unknown): Reply {
  return {
    kind: "error",
    message: error instanceof Error ? error.message : String(error),
  };
}
