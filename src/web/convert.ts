/**
 * Conversion off the page thread: each document gets a fresh module worker (worker.ts), which ends after its reply,
 * after an error, or at the time limit. A hostile document can then cost at most one worker and its time.
 */

import type { Limits } from "../convert/types.js";
import type { Kind } from "../core/protocol.js";
import type { JobSettings } from "../ipp/template.js";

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

/** The limits of the IPP printer, which the station applies too. */
export const limits: Limits = {
  maxPages: 500,
  maxPageBytes: 256 * 1024 * 1024,
  maxOutputPages: 10_000,
};

/** Converts `request` in a new worker; the request's bytes move to the worker. */
export function convert(request: Request, timeout: number): Promise<Reply> {
  const worker = new Worker(new URL("worker.js", import.meta.url), {
    type: "module",
  });
  return new Promise<Reply>((done) => {
    const timer = setTimeout(
      () =>
        done({
          kind: "error",
          message: `The conversion took longer than ${Math.round(timeout / 1000)} s.`,
        }),
      timeout,
    );
    const end = (reply: Reply) => {
      clearTimeout(timer);
      done(reply);
    };
    worker.addEventListener("message", (event: MessageEvent<Reply>) =>
      end(event.data),
    );
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      end({ kind: "error", message: "The converter stopped with an error." });
    });
    worker.addEventListener("messageerror", () =>
      end({ kind: "error", message: "The converter sent a broken reply." }),
    );
    worker.postMessage(request, { transfer: [request.data.buffer] });
  }).finally(() => worker.terminate());
}
