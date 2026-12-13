import { readFile } from "node:fs/promises";

import { PdfWriter } from "../pdf/writer.js";
import { chosen, gray, noPages, order, sheets } from "./pages.js";
import { type Converted, formatError, overLimit, type Task } from "./types.js";

interface Frame {
  width: number;
  height: number;
  components: number;
}

const supportedSof = new Set([0xc0, 0xc1, 0xc2]);

/** Find the frame header of a JPEG stream; returns a reason when the stream is unsupported. */
function jpegFrame(b: Buffer): Frame | string {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8)
    return "missing JPEG start-of-image marker";
  let pos = 2;
  while (pos + 4 <= b.length) {
    if (b[pos] !== 0xff) return "corrupt JPEG marker sequence";
    const marker = b[pos + 1]!;
    if (marker === 0xff) {
      pos += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9)
      return "JPEG scan data before a frame header";
    const len = b.readUInt16BE(pos + 2);
    if (len < 2) return "corrupt JPEG segment length";
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (!supportedSof.has(marker)) return "unsupported JPEG coding process";
      if (pos + 10 > b.length) return "truncated JPEG frame header";
      const frame = {
        height: b.readUInt16BE(pos + 5),
        width: b.readUInt16BE(pos + 7),
        components: b[pos + 9]!,
      };
      if (b[pos + 4] !== 8) return "JPEG precision other than 8 bits";
      if (frame.width === 0 || frame.height === 0)
        return "JPEG without explicit dimensions";
      if (frame.components !== 1 && frame.components !== 3)
        return "JPEG must be grayscale or RGB";
      return frame;
    }
    pos += 2 + len;
  }
  return "truncated JPEG";
}

/** Convert hundredths of a millimetre to PDF points. */
function pt(hmm: number): number {
  return (hmm / 2540) * 72;
}

/**
 * Embed a JPEG unchanged on one page of the job media per copy, fitted inside the margins with its aspect ratio kept.
 *
 * A monochrome color JPEG keeps its data; a blend on the page removes the color.
 */
export async function convertJpeg(t: Task): Promise<Converted> {
  const data = await readFile(t.input);
  const frame = jpegFrame(data);
  if (typeof frame === "string") return formatError(frame);
  if (frame.width * frame.height * frame.components > t.limits.maxPageBytes)
    return formatError("JPEG is too large");
  if (!chosen(t.settings, 1)) return noPages(1);
  const over = overLimit(t, 1);
  if (over) return over;
  let [pw, ph] = [pt(t.settings.media.x), pt(t.settings.media.y)];
  if (t.settings.landscape) [pw, ph] = [ph, pw];
  const edge = pt(t.settings.margin);
  const [aw, ah] = [pw - 2 * edge, ph - 2 * edge];
  const scale = Math.min(aw / frame.width, ah / frame.height);
  const [w, h] = [frame.width * scale, frame.height * scale];
  t.signal.throwIfAborted();
  const pdf = await PdfWriter.create(t.output);
  try {
    await pdf.addPage({
      width: frame.width,
      height: frame.height,
      colorSpace: frame.components === 1 ? "DeviceGray" : "DeviceRGB",
      bits: 8,
      filter: "DCTDecode",
      data,
      pageWidth: pw,
      pageHeight: ph,
      box: { x: (pw - w) / 2, y: (ph - h) / 2, w, h },
      gray: frame.components === 3 && gray(t.settings, 1),
    });
    const pages = await pdf.finish(order(t.settings, 1));
    return {
      kind: "ok",
      pages,
      sheets: sheets(t.settings, 1),
      format: "image/jpeg",
    };
  } catch (error) {
    await pdf.close();
    throw error;
  }
}
