import {
  concatTransformationMatrix,
  drawObject,
  PDFDocument,
  type PDFImage,
  popGraphicsState,
  pushGraphicsState,
} from "pdf-lib";

import { text, view } from "../pdf/bytes.js";
import { emit } from "../pdf/sink.js";
import { picture } from "./media.js";
import { chosen, noPages, order, sheets } from "./pages.js";
import { arrange } from "./pdf.js";
import {
  type Converted,
  formatError,
  overImage,
  overLimit,
  type Task,
} from "./types.js";

interface Header {
  width: number;
  height: number;
  /** Bits per pixel of the stored image data. */
  bits: number;
  /** Horizontal and vertical pixels per inch from pHYs; absent when the image gives none. */
  dpi?: [number, number];
  /** The IDAT chunk payloads, in order. */
  data: Uint8Array[];
}

const signature = "\x89PNG\r\n\x1a\n";

/** The allowed bit depths of each color type (PNG section 11.2.2). */
const depths: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

const samples: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const metre = 0.0254;

/** Read and check the IHDR fields; returns a reason when they are invalid. */
function ihdr(d: Uint8Array): Omit<Header, "data" | "dpi"> | string {
  if (d.length !== 13) return "corrupt PNG header";
  const v = view(d);
  const [width, height, depth, type] = [
    v.getUint32(0),
    v.getUint32(4),
    d[8]!,
    d[9]!,
  ];
  if (width === 0 || height === 0 || width >= 2 ** 31 || height >= 2 ** 31)
    return "PNG without valid dimensions";
  if (!depths[type]?.includes(depth))
    return "invalid PNG bit depth or color type";
  if (d[10] !== 0 || d[11] !== 0 || d[12]! > 1)
    return "unsupported PNG compression, filter or interlace method";
  return { width, height, bits: depth * samples[type]! };
}

/** Read the pHYs resolution in pixels per inch; undefined unless the unit is the metre and the values are sane. */
function phys(d: Uint8Array): [number, number] | undefined {
  if (d.length !== 9 || d[8] !== 1) return undefined;
  const v = view(d);
  const dpi: [number, number] = [
    v.getUint32(0) * metre,
    v.getUint32(4) * metre,
  ];
  return dpi.every((x) => x >= 1 && x <= 100_000) ? dpi : undefined;
}

/** Find the header, resolution and image data of a PNG; returns a reason when the file is malformed. */
function header(b: Uint8Array): Header | string {
  if (text(b, 0, 8) !== signature) return "missing PNG signature";
  const v = view(b);
  let head: Omit<Header, "data" | "dpi"> | undefined;
  let dpi: [number, number] | undefined;
  const data: Uint8Array[] = [];
  for (let pos = 8; pos + 12 <= b.length;) {
    const len = v.getUint32(pos);
    const type = text(b, pos + 4, pos + 8);
    const end = pos + 12 + len;
    if (end > b.length) return "truncated PNG chunk";
    const d = b.subarray(pos + 8, pos + 8 + len);
    if (!head && type !== "IHDR")
      return "PNG does not start with a header chunk";
    if (type === "IHDR") {
      if (head) return "PNG with two header chunks";
      const h = ihdr(d);
      if (typeof h === "string") return h;
      head = h;
    }
    if (type === "pHYs") dpi ??= phys(d);
    if (type === "IDAT") data.push(d);
    if (type === "IEND" && head)
      return data.length > 0
        ? { ...head, ...(dpi ? { dpi } : {}), data }
        : "PNG without image data";
    pos = end;
  }
  return "truncated PNG";
}

/**
 * Return whether the zlib stream in `parts` inflates without error to at most `cap` bytes.
 *
 * The decoder inflates without a bound, so this check stops a small file that expands to a huge one first.
 */
function plain(part: Uint8Array): part is Uint8Array<ArrayBuffer> {
  return part.buffer instanceof ArrayBuffer;
}

/* oxlint-disable no-await-in-loop */
async function bounded(
  parts: readonly Uint8Array[],
  cap: number,
): Promise<boolean> {
  const reader = new Blob(parts.map((p) => (plain(p) ? p : p.slice())))
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      total += value.length;
      if (total > cap) {
        await reader.cancel();
        return false;
      }
    }
  } catch {
    return false;
  }
}
/* oxlint-enable no-await-in-loop */

async function embed(
  doc: PDFDocument,
  data: Uint8Array,
): Promise<PDFImage | string> {
  try {
    return await doc.embedPng(data);
  } catch (error) {
    return error instanceof Error ? error.message : "unreadable PNG";
  }
}

/**
 * Draw a PNG on one page of the job media per copy, centered and scaled as `print-scaling` asks.
 *
 * The image size comes from its pHYs resolution, 72 pixels per inch without one.
 * Without `orientation-requested`, the page is landscape when the image is wider than it is tall.
 * Transparent areas show the page; a monochrome page has its color removed as for a PDF.
 */
export async function convertPng(
  t: Task,
  data: Uint8Array,
): Promise<Converted> {
  const big = overImage(t, "PNG", data.length, 0, 0);
  if (big !== undefined) return big;
  const png = header(data);
  if (typeof png === "string") return formatError(png);
  const wide = overImage(t, "PNG", 0, png.width, png.height);
  if (wide !== undefined) return wide;
  const row = 1 + Math.ceil((png.width * png.bits) / 8);
  if (!(await bounded(png.data, 2 * row * png.height)))
    return formatError("PNG image data is corrupt or larger than the image");
  if (!chosen(t.settings, 1)) return noPages(1);
  const over = overLimit(t, 1);
  if (over) return over;
  const [xd, yd] = png.dpi ?? [72, 72];
  const [iw, ih] = [(png.width * 72) / xd, (png.height * 72) / yd];
  const {
    size,
    k,
    at: [x, y],
  } = picture(t.settings, [iw, ih]);
  t.signal.throwIfAborted();
  const doc = await PDFDocument.create({ updateMetadata: false });
  const image = await embed(doc, data);
  if (typeof image === "string") return formatError(`invalid PNG: ${image}`);
  const page = doc.addPage(size);
  page.pushOperators(
    pushGraphicsState(),
    concatTransformationMatrix(iw * k, 0, 0, ih * k, x, y),
    drawObject(page.node.newXObject("Im", image.ref)),
    popGraphicsState(),
  );
  arrange(doc, t.settings, [1]);
  const bytes = await doc.save();
  t.signal.throwIfAborted();
  await emit(t.output, bytes);
  return {
    kind: "ok",
    pages: order(t.settings, 1).length,
    sheets: sheets(t.settings, 1),
    format: "image/png",
  };
}
