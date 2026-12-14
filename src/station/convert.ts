/**
 * Conversion off the main thread, as on the station page: each file gets a fresh worker with its own heap limit, which
 * ends after its reply, after an error, or at the time limit. A hostile file can then cost at most one worker.
 */

import { Worker } from "node:worker_threads";
import type { Reply, Request } from "../convert/job.js";

/** Converts `request` in a new worker; the request's bytes move to the worker. */
export function convert(request: Request, timeout: number): Promise<Reply> {
  const worker = new Worker(new URL("worker.js", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 2048 },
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
    worker.once("message", (reply: Reply) => end(reply));
    worker.once("error", () =>
      end({ kind: "error", message: "The converter stopped with an error." }),
    );
    worker.once("exit", () =>
      end({ kind: "error", message: "The converter stopped." }),
    );
    worker.postMessage(request, [request.data.buffer]);
  }).finally(() => void worker.terminate());
}
