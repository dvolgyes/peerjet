import { concat, text, view } from "../pdf/bytes.js";
import { PdfWriter } from "../pdf/writer.js";
import { picture } from "./media.js";
import { chosen, gray, noPages, order, sheets } from "./pages.js";
import {
  type Converted,
  formatError,
  overImage,
  overLimit,
  type Task,
} from "./types.js";

interface Frame {
  width: number;
  height: number;
  components: number;
  /** The Exif Orientation value, 1 to 8; 1 when the stream has none. */
  turn: number;
  /** Horizontal and vertical pixels per inch from JFIF or Exif; absent when the stream gives none. */
  dpi?: [number, number];
  /** The embedded ICC profile, when it is complete and matches the components. */
  icc?: Uint8Array;
}

/** Exif data that placement uses. */
interface Exif {
  turn: number;
  dpi?: [number, number];
}

type Matrix = [number, number, number, number, number, number];

const iccTag = "ICC_PROFILE\0";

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
function exif(app1: Uint8Array): Exif | undefined {
  if (app1.length < 14 || text(app1, 0, 6) !== "Exif\0\0") return undefined;
  const tiff = app1.subarray(6);
  const endian = text(tiff, 0, 2);
  if (endian !== "II" && endian !== "MM") return { turn: 1 };
  const le = endian === "II";
  const v = view(tiff);
  const u16 = (o: number) => v.getUint16(o, le);
  const u32 = (o: number) => v.getUint32(o, le);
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
function jfif(app0: Uint8Array): [number, number] | undefined {
  if (app0.length < 12 || text(app0, 0, 5) !== "JFIF\0") return undefined;
  const per = { 1: 1, 2: 2.54 }[app0[7]!];
  if (per === undefined) return undefined;
  const v = view(app0);
  const dpi: [number, number] = [v.getUint16(8) * per, v.getUint16(10) * per];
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
  chunks: readonly Uint8Array[],
  components: number,
): Uint8Array | undefined {
  const count = chunks[0]?.[13];
  if (!count || chunks.length !== count) return undefined;
  const parts: Uint8Array[] = [];
  for (const c of chunks) {
    const seq = c[12]!;
    if (c[13] !== count || seq < 1 || seq > count || parts[seq - 1])
      return undefined;
    parts[seq - 1] = c.subarray(14);
  }
  const p = concat(parts);
  if (p.length < 128 || view(p).getUint32(0) !== p.length) return undefined;
  if (text(p, 36, 40) !== "acsp") return undefined;
  return text(p, 16, 20) === iccSpace[components] ? p : undefined;
}

function jpegFrame(b: Uint8Array): Frame | string {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8)
    return "missing JPEG start-of-image marker";
  const v = view(b);
  let meta: Exif | undefined;
  let density: [number, number] | undefined;
  const chunks: Uint8Array[] = [];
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
    const len = v.getUint16(pos + 2);
    if (len < 2) return "corrupt JPEG segment length";
    const payload = b.subarray(pos + 4, pos + 2 + len);
    if (marker === 0xe0) density ??= jfif(payload);
    if (marker === 0xe1) meta ??= exif(payload);
    if (marker === 0xe2 && text(payload, 0, 12) === iccTag)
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
        height: v.getUint16(pos + 5),
        width: v.getUint16(pos + 7),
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
 * Embed a JPEG unchanged on one page of the job media per copy, centered and scaled as `print-scaling` asks.
 *
 * The image size comes from its JFIF or Exif resolution, 72 pixels per inch without one.
 * The page shows the image turned and mirrored as its Exif Orientation asks.
 * Without `orientation-requested`, the page is landscape when the shown image is wider than it is tall.
 * A monochrome color JPEG keeps its data; a blend on the page removes the color.
 * A complete embedded ICC profile that matches the components becomes the image color space.
 */
export async function convertJpeg(
  t: Task,
  data: Uint8Array,
): Promise<Converted> {
  const big = overImage(t, "JPEG", data.length, 0, 0);
  if (big !== undefined) return big;
  const frame = jpegFrame(data);
  if (typeof frame === "string") return formatError(frame);
  const wide = overImage(t, "JPEG", 0, frame.width, frame.height);
  if (wide !== undefined) return wide;
  if (!chosen(t.settings, 1)) return noPages(1);
  const over = overLimit(t, 1);
  if (over) return over;
  const [xd, yd] = frame.dpi ?? [baseDpi, baseDpi];
  const [sw, sh] = [(frame.width * 72) / xd, (frame.height * 72) / yd];
  const [iw, ih] = frame.turn >= 5 ? [sh, sw] : [sw, sh];
  const {
    size: [pw, ph],
    k,
    at: [x, y],
  } = picture(t.settings, [iw, ih]);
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
      matrix: place(frame.turn, x, y, iw * k, ih * k),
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
    await pdf.abort();
    throw error;
  }
}
