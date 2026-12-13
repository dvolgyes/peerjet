import { readFile } from "node:fs/promises";

import { PdfWriter } from "../pdf/writer.js";
import { chosen, gray, noPages, order, sheets } from "./pages.js";
import { type Converted, formatError, overLimit, type Task } from "./types.js";

interface Frame {
  width: number;
  height: number;
  components: number;
  /** The Exif Orientation value, 1 to 8; 1 when the stream has none. */
  turn: number;
}

type Matrix = [number, number, number, number, number, number];

const supportedSof = new Set([0xc0, 0xc1, 0xc2]);

/**
 * Read the Orientation tag (0x0112) of IFD0 from an APP1 segment payload.
 *
 * Returns `undefined` for an APP1 segment that is not Exif, and 1 for Exif data that is malformed or lacks a valid value.
 */
function orientation(app1: Buffer): number | undefined {
  if (app1.length < 14 || app1.toString("latin1", 0, 6) !== "Exif\0\0")
    return undefined;
  const tiff = app1.subarray(6);
  const endian = tiff.toString("latin1", 0, 2);
  if (endian !== "II" && endian !== "MM") return 1;
  const le = endian === "II";
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (u16(2) !== 42) return 1;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return 1;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > tiff.length) return 1;
    if (u16(e) !== 0x0112) continue;
    const v = u16(e + 8);
    return u16(e + 2) === 3 && v >= 1 && v <= 8 ? v : 1;
  }
  return 1;
}

/**
 * Map the image unit square onto the box at (x, y) of size w × h so that the image appears as Exif Orientation `turn` asks.
 *
 * For `turn` 5 to 8, `w` and `h` are the displayed size, the stored height and width.
 */
function place(
  turn: number,
  x: number,
  y: number,
  w: number,
  h: number,
): Matrix {
  switch (turn) {
    case 2:
      return [-w, 0, 0, h, x + w, y];
    case 3:
      return [-w, 0, 0, -h, x + w, y + h];
    case 4:
      return [w, 0, 0, -h, x, y + h];
    case 5:
      return [0, -h, -w, 0, x + w, y + h];
    case 6:
      return [0, -h, w, 0, x, y + h];
    case 7:
      return [0, h, w, 0, x, y];
    case 8:
      return [0, h, -w, 0, x + w, y];
    default:
      return [w, 0, 0, h, x, y];
  }
}

/** Find the frame header and Exif orientation of a JPEG stream; returns a reason when the stream is unsupported. */
function jpegFrame(b: Buffer): Frame | string {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8)
    return "missing JPEG start-of-image marker";
  let turn: number | undefined;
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
    if (marker === 0xe1)
      turn ??= orientation(b.subarray(pos + 4, pos + 2 + len));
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
        turn: turn ?? 1,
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
 * The page shows the image turned and mirrored as its Exif Orientation asks.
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
  const [iw, ih] =
    frame.turn >= 5 ? [frame.height, frame.width] : [frame.width, frame.height];
  const scale = Math.min(aw / iw, ah / ih);
  const [w, h] = [iw * scale, ih * scale];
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
      matrix: place(frame.turn, (pw - w) / 2, (ph - h) / 2, w, h),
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
