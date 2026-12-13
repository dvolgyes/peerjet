import { type FileHandle, open } from "node:fs/promises";
import { promisify } from "node:util";
import { deflate } from "node:zlib";

import { type ImagePage, PdfWriter } from "../pdf/writer.js";
import { type Converted, formatError, overLimit, type Task } from "./types.js";

const deflateAsync = promisify(deflate);

const headerSize = 1796;

class Malformed extends Error {}

/** Buffered sequential reader over a file handle. */
class Reader {
  private buf = Buffer.alloc(0);
  private off = 0;

  private readonly fh: FileHandle;

  constructor(fh: FileHandle) {
    this.fh = fh;
  }

  /** Make `n` bytes available; returns false at end of file. */
  private async fill(n: number): Promise<boolean> {
    while (this.buf.length - this.off < n) {
      const chunk = Buffer.alloc(Math.max(1 << 20, n));
      const { bytesRead } = await this.fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) return false;
      this.buf = Buffer.concat([
        this.buf.subarray(this.off),
        chunk.subarray(0, bytesRead),
      ]);
      this.off = 0;
    }
    return true;
  }

  /** Return the next `n` bytes, or `undefined` when the file ends first. */
  async bytes(n: number): Promise<Buffer | undefined> {
    if (!(await this.fill(n))) return undefined;
    const out = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return out;
  }

  async need(n: number): Promise<Buffer> {
    const b = await this.bytes(n);
    if (!b) throw new Malformed("truncated raster data");
    return b;
  }

  async u8(): Promise<number> {
    return (await this.need(1))[0]!;
  }
}

/** Page geometry and pixel layout taken from a PWG raster page header. */
export interface PageHeader {
  width: number;
  height: number;
  xdpi: number;
  ydpi: number;
  bitsPerColor: number;
  bitsPerPixel: number;
  bytesPerLine: number;
  colorSpace: ImagePage["colorSpace"];
  decode?: readonly number[];
  white: number;
}

const grayspaces = new Set([0, 18]);
const rgbspaces = new Set([1, 19, 20]);

/** Parse and validate a PWG 5102.4 page header; returns a reason when it is unsupported. */
export function parseHeader(
  h: Buffer,
  maxPageBytes: number,
): PageHeader | string {
  const u = (off: number) => h.readUInt32BE(off);
  const [xdpi, ydpi, width, height] = [u(276), u(280), u(372), u(376)];
  const [bitsPerColor, bitsPerPixel, bytesPerLine, order, space] = [
    u(384),
    u(388),
    u(392),
    u(396),
    u(400),
  ];
  if (order !== 0) return "only chunky color order is supported";
  if (xdpi < 1 || ydpi < 1 || xdpi > 9600 || ydpi > 9600)
    return "resolution out of range";
  if (width < 1 || height < 1 || width > 1 << 16 || height > 1 << 16)
    return "page dimensions out of range";
  if (![1, 8, 16].includes(bitsPerColor))
    return `unsupported bits per color ${bitsPerColor}`;
  let colors: number;
  let colorSpace: ImagePage["colorSpace"];
  let decode: readonly number[] | undefined;
  let white = 0xff;
  if (grayspaces.has(space)) {
    [colors, colorSpace] = [1, "DeviceGray"];
  } else if (space === 3) {
    [colors, colorSpace, decode, white] = [1, "DeviceGray", [1, 0], 0];
  } else if (rgbspaces.has(space)) {
    [colors, colorSpace] = [3, "DeviceRGB"];
  } else if (space === 6) {
    [colors, colorSpace, white] = [4, "DeviceCMYK", 0];
  } else {
    return `unsupported color space ${space}`;
  }
  if (bitsPerPixel !== bitsPerColor * colors)
    return "bits per pixel do not match the color space";
  if (bitsPerColor === 1 && colors !== 1)
    return "1-bit raster must have one color";
  if (bytesPerLine !== Math.ceil((width * bitsPerPixel) / 8))
    return "bytes per line do not match the width";
  if (bytesPerLine * height > maxPageBytes)
    return "page exceeds the decoded size limit";
  return {
    width,
    height,
    xdpi,
    ydpi,
    bitsPerColor,
    bitsPerPixel,
    bytesPerLine,
    colorSpace,
    white,
    ...(decode ? { decode } : {}),
  };
}

async function decodePage(
  r: Reader,
  p: PageHeader,
  signal: AbortSignal,
): Promise<Buffer> {
  const bpl = p.bytesPerLine;
  const unit = Math.max(1, p.bitsPerPixel / 8);
  const page = Buffer.alloc(bpl * p.height);
  let y = 0;
  let checked = 0;
  while (y < p.height) {
    const repeat = (await r.u8()) + 1;
    const row = page.subarray(y * bpl, (y + 1) * bpl);
    let x = 0;
    while (x < bpl) {
      const c = await r.u8();
      if (c === 128) {
        row.fill(p.white, x);
        x = bpl;
      } else if (c < 128) {
        const len = (c + 1) * unit;
        if (x + len > bpl) throw new Malformed("run exceeds the line length");
        const px = await r.need(unit);
        for (let i = 0; i < c + 1; i++) px.copy(row, x + i * unit);
        x += len;
      } else {
        const len = (257 - c) * unit;
        if (x + len > bpl)
          throw new Malformed("literal run exceeds the line length");
        (await r.need(len)).copy(row, x);
        x += len;
      }
    }
    const end = Math.min(p.height, y + repeat);
    for (let k = y + 1; k < end; k++) row.copy(page, k * bpl);
    y = end;
    if (y - checked >= 256) {
      signal.throwIfAborted();
      checked = y;
    }
  }
  return page;
}

async function writePages(
  r: Reader,
  t: Task,
  pdf: PdfWriter,
): Promise<Converted | undefined> {
  for (;;) {
    const head = await r.bytes(headerSize);
    if (!head)
      return pdf.pageCount > 0
        ? undefined
        : formatError("raster stream has no pages");
    if (pdf.pageCount >= t.limits.maxPages)
      return formatError(`raster has more than ${t.limits.maxPages} pages`);
    const p = parseHeader(head, t.limits.maxPageBytes);
    if (typeof p === "string") return formatError(p);
    const pixels = await decodePage(r, p, t.signal);
    const data = await deflateAsync(pixels);
    t.signal.throwIfAborted();
    const [pw, ph] = [(p.width * 72) / p.xdpi, (p.height * 72) / p.ydpi];
    await pdf.addPage({
      width: p.width,
      height: p.height,
      colorSpace: p.colorSpace,
      bits: p.bitsPerColor,
      filter: "FlateDecode",
      data,
      pageWidth: pw,
      pageHeight: ph,
      box: { x: 0, y: 0, w: pw, h: ph },
      ...(p.decode ? { decode: p.decode } : {}),
    });
  }
}

/** Decode a PWG raster stream page by page into an image-only PDF. */
export async function convertPwg(t: Task): Promise<Converted> {
  const fh = await open(t.input, "r");
  let pdf: PdfWriter | undefined;
  try {
    const r = new Reader(fh);
    const sync = await r.bytes(4);
    if (sync?.toString("latin1") !== "RaS2")
      return formatError("missing PWG raster sync word");
    pdf = await PdfWriter.create(t.output);
    const failed = (await writePages(r, t, pdf)) ?? overLimit(t, pdf.pageCount);
    if (failed) return failed;
    const pages = await pdf.finish(t.settings.copies);
    pdf = undefined;
    return { kind: "ok", pages, format: "image/pwg-raster" };
  } catch (error) {
    if (error instanceof Malformed) return formatError(error.message);
    throw error;
  } finally {
    await pdf?.close();
    await fh.close();
  }
}
