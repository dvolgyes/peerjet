import { constants } from "node:fs";
import { copyFile, open, readFile } from "node:fs/promises";

import { PDFDocument, PDFName, PDFPage } from "pdf-lib";

import { type Converted, formatError, overLimit, type Task } from "./types.js";

const inherited = ["Resources", "MediaBox", "CropBox", "Rotate"].map((k) =>
  PDFName.of(k),
);

async function load(bytes: Uint8Array): Promise<PDFDocument | string> {
  try {
    return await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
  } catch (error) {
    return error instanceof Error
      ? error.message.split("\n")[0]!
      : "unreadable PDF";
  }
}

/** Append `copies - 1` more copies of all pages; copies share the source page content and resources. */
function repeat(doc: PDFDocument, copies: number): void {
  const pages = doc.getPages();
  for (let c = 1; c < copies; c++) {
    for (const p of pages) {
      const leaf = p.node.clone();
      for (const key of inherited) {
        const v = p.node.getInheritableAttribute(key);
        if (v) leaf.set(key, v);
      }
      doc.addPage(PDFPage.of(leaf, doc.context.register(leaf), doc));
    }
  }
}

async function sync(path: string): Promise<void> {
  const fh = await open(path, "r+");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/**
 * Validate a PDF and write the job copies to the output file.
 *
 * One copy keeps the original bytes unchanged; more copies are appended collated.
 * An encrypted PDF cannot be rewritten without its key, so it is written once, unchanged.
 */
export async function convertPdf(t: Task): Promise<Converted> {
  const doc = await load(await readFile(t.input));
  t.signal.throwIfAborted();
  if (typeof doc === "string") return formatError(`invalid PDF: ${doc}`);
  const count = doc.getPageCount();
  if (count < 1) return formatError("PDF has no pages");
  if (count > t.limits.maxPages)
    return formatError(`PDF has more than ${t.limits.maxPages} pages`);
  const copies = doc.isEncrypted ? 1 : t.settings.copies;
  const over = overLimit(t, doc.isEncrypted ? 1 : count);
  if (over) return over;
  if (copies === 1) {
    await copyFile(t.input, t.output, constants.COPYFILE_EXCL);
  } else {
    repeat(doc, copies);
    const bytes = await doc.save();
    t.signal.throwIfAborted();
    const fh = await open(t.output, "wx");
    try {
      await fh.writeFile(bytes);
    } finally {
      await fh.close();
    }
  }
  await sync(t.output);
  const note =
    copies < t.settings.copies
      ? `${t.settings.copies} copies were not applied to an encrypted PDF.`
      : undefined;
  return {
    kind: "ok",
    pages: count * copies,
    format: "application/pdf",
    ...(note ? { note } : {}),
  };
}
