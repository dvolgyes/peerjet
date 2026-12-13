import { constants } from "node:fs";
import { copyFile, open, readFile } from "node:fs/promises";

import { PDFDocument } from "pdf-lib";

import { type Converted, formatError, type Task } from "./types.js";

/** Return the page count of a PDF, or a reason why the bytes are not a usable PDF. */
export async function pdfPages(
  bytes: Uint8Array,
): Promise<{ pages: number } | { error: string }> {
  try {
    const doc = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    return { pages: doc.getPageCount() };
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message.split("\n")[0]!
          : "unreadable PDF",
    };
  }
}

/** Validate a PDF and copy its original bytes unchanged to the output file. */
export async function convertPdf(t: Task): Promise<Converted> {
  const check = await pdfPages(await readFile(t.input));
  t.signal.throwIfAborted();
  if ("error" in check) return formatError(`invalid PDF: ${check.error}`);
  if (check.pages < 1) return formatError("PDF has no pages");
  if (check.pages > t.limits.maxPages)
    return formatError(`PDF has more than ${t.limits.maxPages} pages`);
  await copyFile(t.input, t.output, constants.COPYFILE_EXCL);
  const fh = await open(t.output, "r+");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
  return { kind: "ok", pages: check.pages, format: "application/pdf" };
}
