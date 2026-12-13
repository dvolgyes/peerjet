import { type FileHandle, open } from "node:fs/promises";

import type { Sink } from "../pdf/sink.js";

/**
 * Return a sink that creates the file at `path` with its first write and fails when the file exists.
 *
 * A conversion that fails before it writes leaves no file.
 */
export function file(path: string): Sink {
  let fh: FileHandle | undefined;
  const opened = async () => (fh ??= await open(path, "wx"));
  return {
    async write(bytes) {
      await (await opened()).writeFile(bytes);
    },
    async finish() {
      const h = await opened();
      await h.sync();
      await h.close();
    },
    async abort() {
      await fh?.close().catch(() => undefined);
    },
  };
}
