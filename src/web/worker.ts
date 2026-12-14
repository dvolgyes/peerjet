/** The conversion worker (convert.ts): one request in, one reply out. Its imports have no bare specifier. */

import { convertJpeg } from "../convert/jpeg.js";
import { convertPdf } from "../convert/pdf.js";
import { convertPng } from "../convert/png.js";
import type { Converted, Task } from "../convert/types.js";
import type { Kind } from "../core/protocol.js";
import { memory } from "../pdf/sink.js";
import type { Reply, Request } from "./convert.js";

const converters: Readonly<
  Record<Kind, (t: Task, data: Uint8Array) => Promise<Converted>>
> = { pdf: convertPdf, jpeg: convertJpeg, png: convertPng };

async function run({ kind, data, settings, limits }: Request): Promise<Reply> {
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

addEventListener("message", (event: MessageEvent<Request>) => {
  void run(event.data).then(
    (reply) =>
      postMessage(
        reply,
        reply.kind === "ok" ? { transfer: [reply.pdf.buffer] } : {},
      ),
    (error: unknown) =>
      postMessage({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      } satisfies Reply),
  );
});
