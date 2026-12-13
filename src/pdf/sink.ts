import { concat } from "./bytes.js";

/** A destination for the bytes of one output document. */
export interface Sink {
  write(bytes: Uint8Array): Promise<void>;
  /** Complete the document; its bytes are durable when the promise resolves. */
  finish(): Promise<void>;
  /** Give up an incomplete document. */
  abort(): Promise<void>;
}

/** Return a sink that keeps the document in memory. */
export function memory(): Sink & { bytes(): Uint8Array } {
  let parts: Uint8Array[] = [];
  return {
    write(bytes) {
      parts.push(bytes);
      return Promise.resolve();
    },
    finish: () => Promise.resolve(),
    abort() {
      parts = [];
      return Promise.resolve();
    },
    bytes: () => concat(parts),
  };
}

/** Write a whole document to `sink`; abort the sink when a write fails. */
export async function emit(sink: Sink, bytes: Uint8Array): Promise<void> {
  try {
    await sink.write(bytes);
    await sink.finish();
  } catch (error) {
    await sink.abort();
    throw error;
  }
}
