/** The conversion worker (convert.ts): one request in, one reply out. Its imports have no bare specifier. */

import { type Request, run, thrown } from "../convert/job.js";

addEventListener("message", (event: MessageEvent<Request>) => {
  void run(event.data).then(
    (reply) =>
      postMessage(
        reply,
        reply.kind === "ok" ? { transfer: [reply.pdf.buffer] } : {},
      ),
    (error: unknown) => postMessage(thrown(error)),
  );
});
