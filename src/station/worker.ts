/** The CLI conversion worker (convert.ts): one request in, one reply out. */

/* oxlint-disable unicorn/require-post-message-target-origin -- a worker_threads port has no origin */

import { parentPort } from "node:worker_threads";
import { type Request, run, thrown } from "../convert/job.js";

parentPort?.once("message", (request: Request) => {
  void run(request).then(
    (reply) =>
      parentPort?.postMessage(
        reply,
        reply.kind === "ok" ? [reply.pdf.buffer] : [],
      ),
    (error: unknown) => parentPort?.postMessage(thrown(error)),
  );
});
