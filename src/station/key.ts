/**
 * The station key file of the CLI station (ADR 0002, PLAN.md decision 28): the exported Trystero identity, readable only
 * by its owner. The key never goes in an argument, because other local users can read the process list.
 */

import { open, readFile, stat } from "node:fs/promises";
import {
  createIdentity,
  exportIdentity,
  type Identity,
  importIdentity,
} from "peer-file-send/p2p/room.js";
import type { Result } from "./result.js";

function code(error: unknown): string | undefined {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/** Reads the key in `path`; a file that other users can read is refused. */
export async function load(path: string): Promise<Result<Identity>> {
  const info = await stat(path).catch((error: unknown) => {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  });
  if (info === undefined)
    return {
      ok: false,
      error: `${path} does not exist; make a key with --new-key ${path}`,
    };
  if ((info.mode & 0o077) !== 0)
    return {
      ok: false,
      error: `other users can read ${path}; run chmod 600 ${path}`,
    };
  const text = (await readFile(path, "utf8")).trim();
  return importIdentity(text).then(
    (value): Result<Identity> => ({ ok: true, value }),
    (): Result<Identity> => ({
      ok: false,
      error: `${path} is not a station key`,
    }),
  );
}

/** Makes a new key and writes it to `path` with mode 0600; an existing file stays as it is. */
export async function make(path: string): Promise<Result<Identity>> {
  const value = await createIdentity();
  const file = await open(path, "wx", 0o600).catch((error: unknown) => {
    if (code(error) === "EEXIST") return undefined;
    throw error;
  });
  if (file === undefined)
    return {
      ok: false,
      error: `${path} exists; use --key ${path}, or choose a new file`,
    };
  try {
    await file.writeFile(`${exportIdentity(value)}\n`);
  } finally {
    await file.close();
  }
  return { ok: true, value };
}
