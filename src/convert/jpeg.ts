import { readFile } from "node:fs/promises";

import type { JobSettings } from "../ipp/template.js";
import { PdfWriter } from "../pdf/writer.js";
import { chosen, gray, noPages, order, sheets } from "./pages.js";
import { type Converted, formatError, overLimit, type Task } from "./types.js";

interface Frame {
  width: number;
  height: number;
  components: number;
  /** The Exif Orientation value, 1 to 8; 1 when the stream has none. */
  turn: number;
  /** Horizontal and vertical pixels per inch from JFIF or Exif; absent when the stream gives none. */
  dpi?: [number, number];
  /** The embedded ICC profile, when it is complete and matches the components. */
  icc?: Buffer;
}

/** Exif data that placement uses. */
interface Exif {
  turn: number;
  dpi?: [number, number];
}

type Matrix = [number, number, number, number, number, number];

const iccTag = Buffer.from("ICC_PROFILE\0", "latin1");

/** The ICC color space signature for each supported component count. */
const iccSpace: Record<number, string> = { 1: "GRAY", 3: "RGB " };

const supportedSof = new Set([0xc0, 0xc1, 0xc2]);

/** The resolution that the Exif standard assumes when an image gives none. */
const baseDpi = 72;

/** Accept a resolution only within a range that a real image can have. */
function sane(dpi: number): boolean {
  return Number.isFinite(dpi) && dpi >= 1 && dpi <= 100_000;
}

/**
 * Read Orientation (0x0112), XResolution (0x011a), YResolution (0x011b) and ResolutionUnit (0x0128) of IFD0 from an
 * APP1 segment payload.
 *
 * Returns `undefined` for an APP1 segment that is not Exif. Malformed Exif gives orientation 1 and no resolution; an
 * invalid tag value counts as absent.
 */
function exif(app1: Buffer): Exif | undefined {
  if (app1.length < 14 || app1.toString("latin1", 0, 6) !== "Exif\0\0")
    return undefined;
  const tiff = app1.subarray(6);
  const endian = tiff.toString("latin1", 0, 2);
  if (endian !== "II" && endian !== "MM") return { turn: 1 };
  const le = endian === "II";
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (u16(2) !== 42) return { turn: 1 };
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return { turn: 1 };
  const tags = new Map<number, number>();
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > tiff.length) return { turn: 1 };
    const [tag, type] = [u16(e), u16(e + 2)];
    if (type === 3 && u32(e + 4) === 1) tags.set(tag, u16(e + 8));
    if (type === 5 && u32(e + 4) === 1) {
      const at = u32(e + 8);
      if (at + 8 <= tiff.length && u32(at + 4) > 0)
        tags.set(tag, u32(at) / u32(at + 4));
    }
  }
  const t = tags.get(0x0112) ?? 1;
  const turn = Number.isInteger(t) && t >= 1 && t <= 8 ? t : 1;
  const per = { 2: 1, 3: 2.54 }[tags.get(0x0128) ?? 2];
  const [x, y] = [tags.get(0x011a), tags.get(0x011b)];
  if (per === undefined || x === undefined || y === undefined) return { turn };
  const dpi: [number, number] = [x * per, y * per];
  return dpi.every(sane) ? { turn, dpi } : { turn };
}

/** Read the pixel density of a JFIF APP0 segment payload; undefined without an absolute unit. */
function jfif(app0: Buffer): [number, number] | undefined {
  if (app0.length < 12 || app0.toString("latin1", 0, 5) !== "JFIF\0")
    return undefined;
  const per = { 1: 1, 2: 2.54 }[app0[7]!];
  if (per === undefined) return undefined;
  const dpi: [number, number] = [
    app0.readUInt16BE(8) * per,
    app0.readUInt16BE(10) * per,
  ];
  return dpi.every(sane) ? dpi : undefined;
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

/**
 * Find the frame header, Exif orientation and resolution of a JPEG stream; returns a reason when the stream is
 * unsupported.
 *
 * A JFIF density takes precedence over an Exif resolution.
 */
/**
 * Join the APP2 ICC_PROFILE chunks of a JPEG into one profile (ICC.1 annex B.4).
 *
 * Gives `undefined` unless every chunk names the same count, each sequence number from 1 to the count occurs once,
 * and the joined profile has the declared size, the `acsp` signature and the color space of `components`.
 */
function profile(
  chunks: readonly Buffer[],
  components: number,
): Buffer | undefined {
  const count = chunks[0]?.[13];
  if (!count || chunks.length !== count) return undefined;
  const parts: Buffer[] = [];
  for (const c of chunks) {
    const seq = c[12]!;
    if (c[13] !== count || seq < 1 || seq > count || parts[seq - 1])
      return undefined;
    parts[seq - 1] = c.subarray(14);
  }
  const p = Buffer.concat(parts);
  if (p.length < 128 || p.readUInt32BE(0) !== p.length) return undefined;
  if (p.toString("latin1", 36, 40) !== "acsp") return undefined;
  return p.toString("latin1", 16, 20) === iccSpace[components] ? p : undefined;
}

function jpegFrame(b: Buffer): Frame | string {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8)
    return "missing JPEG start-of-image marker";
  let meta: Exif | undefined;
  let density: [number, number] | undefined;
  const chunks: Buffer[] = [];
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
    const payload = b.subarray(pos + 4, pos + 2 + len);
    if (marker === 0xe0) density ??= jfif(payload);
    if (marker === 0xe1) meta ??= exif(payload);
    if (marker === 0xe2 && payload.subarray(0, 12).equals(iccTag))
      chunks.push(payload);
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (!supportedSof.has(marker)) return "unsupported JPEG coding process";
      if (pos + 10 > b.length) return "truncated JPEG frame header";
      const dpi = density ?? meta?.dpi;
      const components = b[pos + 9]!;
      const icc = profile(chunks, components);
      const frame = {
        height: b.readUInt16BE(pos + 5),
        width: b.readUInt16BE(pos + 7),
        components,
        turn: meta?.turn ?? 1,
        ...(dpi ? { dpi } : {}),
        ...(icc ? { icc } : {}),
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

/**
 * Return the factor that scales a document of w × h points onto a page of pw × ph points whose printable area is
 * aw × ah (PWG 5100.16 section 6.2.2).
 *
 * `auto` and `auto-fit` keep a document that is smaller than the page at its size unless the job asks for fidelity.
 * `fill` covers the whole page and `none` keeps the size; the page edge crops what extends beyond it.
 */
function scale(
  s: JobSettings,
  [w, h]: [number, number],
  [pw, ph]: [number, number],
  [aw, ah]: [number, number],
): number {
  let mode = s.scaling;
  if (mode === "auto" || mode === "auto-fit") {
    const big = s.fidelity || w > pw || h > ph;
    if (!big) mode = "none";
    else mode = mode === "auto" && s.margin === 0 ? "fill" : "fit";
  }
  if (mode === "fill") return Math.max(pw / w, ph / h);
  if (mode === "none") return 1;
  return Math.min(aw / w, ah / h);
}

/** Convert hundredths of a millimetre to PDF points. */
function pt(hmm: number): number {
  return (hmm / 2540) * 72;
}

/**
 * Embed a JPEG unchanged on one page of the job media per copy, centered and scaled as `print-scaling` asks.
 *
 * The image size comes from its JFIF or Exif resolution, 72 pixels per inch without one.
 * The page shows the image turned and mirrored as its Exif Orientation asks.
 * Without `orientation-requested`, the page is landscape when the shown image is wider than it is tall.
 * A monochrome color JPEG keeps its data; a blend on the page removes the color.
 * A complete embedded ICC profile that matches the components becomes the image color space.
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
  const [xd, yd] = frame.dpi ?? [baseDpi, baseDpi];
  const [sw, sh] = [(frame.width * 72) / xd, (frame.height * 72) / yd];
  const [iw, ih] = frame.turn >= 5 ? [sh, sw] : [sw, sh];
  const o = t.settings.orientation;
  const wide = o === 4 || (o === undefined && iw > ih);
  let [pw, ph] = [pt(t.settings.media.x), pt(t.settings.media.y)];
  if (wide !== pw > ph) [pw, ph] = [ph, pw];
  const edge = pt(t.settings.margin);
  const [aw, ah] = [pw - 2 * edge, ph - 2 * edge];
  const k = scale(t.settings, [iw, ih], [pw, ph], [aw, ah]);
  const [w, h] = [iw * k, ih * k];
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
      ...(frame.icc ? { icc: frame.icc } : {}),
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
