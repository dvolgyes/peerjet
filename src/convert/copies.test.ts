import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { crc32, deflateSync } from "node:zlib";

import {
  degrees,
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  rgb,
} from "pdf-lib";

import { mediaList } from "../ipp/printer.js";
import { defaults, type JobSettings } from "../ipp/template.js";
import { memory } from "../pdf/sink.js";
import { file } from "./file.js";
import { convertJpeg } from "./jpeg.js";
import { convertPdf } from "./pdf.js";
import { convertPng } from "./png.js";
import { convertPwg as pwgFile } from "./pwg.js";
import { type Converted, limits, type Task } from "./types.js";

let dir = "";
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "peerjet-copies-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

let seq = 0;

function pt(hmm: number): number {
  return (hmm / 2540) * 72;
}

function task(opts: Partial<JobSettings>, output: Task["output"]): Task {
  return {
    output,
    settings: { ...defaults, media: mediaList[0]!, ...opts },
    signal: new AbortController().signal,
    limits: {
      maxPages: 10,
      maxPageBytes: 1 << 20,
      maxOutputPages: 20,
      maxImageBytes: 1 << 20,
      maxImageSide: 4096,
    },
  };
}

async function run(
  convert: (t: Task, data: Uint8Array) => Promise<Converted>,
  input: Buffer,
  opts: Partial<JobSettings> = {},
) {
  seq += 1;
  const output = join(dir, `${seq}.pdf`);
  const result = await convert(task(opts, file(output)), input);
  return { result, output };
}

/** Run the streaming PWG converter on `data` written to a spool file. */
async function convertPwg(t: Task, data: Uint8Array): Promise<Converted> {
  const input = join(dir, `${seq}.pwg`);
  await writeFile(input, data);
  return pwgFile(t, input);
}

const ident = PDFName.of("Ident");

/** Return the Ident entry of each output page, or the width of its first image for a raster page. */
async function ids(path: string): Promise<number[]> {
  const doc = await PDFDocument.load(await readFile(path));
  return doc.getPages().map((p) => {
    const id = p.node.get(ident);
    if (id instanceof PDFNumber) return id.asNumber();
    const xo = p.node.Resources()?.lookup(PDFName.of("XObject"), PDFDict);
    const image = xo?.lookup(xo.keys()[0]!);
    assert.ok(image instanceof PDFRawStream);
    return image.dict.lookup(PDFName.of("Width"), PDFNumber).asNumber();
  });
}

/** A PDF of pages `w` points wide, each marked with `w` as its Ident. */
async function source(widths: number[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (const w of widths)
    doc.addPage([w, 300]).node.set(ident, PDFNumber.of(w));
  return Buffer.from(await doc.save());
}

/**
 * Return how each page sits on the media: the scale, the offset and the clipped source box [x, y, w, h].
 *
 * A page that keeps its own size has no placement.
 */
async function frames(path: string): Promise<(number[] | undefined)[]> {
  const doc = await PDFDocument.load(await readFile(path));
  return doc.getPages().map((p) => {
    const c = p.node.Contents();
    const first = c instanceof PDFArray ? doc.context.lookup(c.get(0)) : c;
    if (!(first instanceof PDFRawStream)) return undefined;
    const ops = Buffer.from(first.contents).toString("latin1");
    const m =
      /^q (\S+) 0 0 \S+ (\S+) (\S+) cm (\S+) (\S+) (\S+) (\S+) re W n/.exec(
        ops,
      );
    return m?.slice(1).map(Number);
  });
}

void test("PDF copies repeat the document collated", async () => {
  const pdf = await source([100, 200, 300]);
  const three = await run(convertPdf, pdf, { copies: 3 });
  assert.deepEqual(three.result, {
    kind: "ok",
    pages: 9,
    sheets: 9,
    format: "application/pdf",
  });
  assert.deepEqual(
    await ids(three.output),
    [100, 200, 300, 100, 200, 300, 100, 200, 300],
  );
});

void test("PDF copies keep attributes inherited from an inner page tree node", async () => {
  const doc = await PDFDocument.create();
  const first = doc.addPage([100, 300]);
  const second = doc.addPage([200, 300]);
  const box = PDFName.of("MediaBox");
  const kids = PDFName.of("Kids");
  const root = doc.catalog.Pages();
  const rootRef = doc.context.getObjectRef(root)!;
  const inner = doc.context.obj({
    Type: "Pages",
    Parent: rootRef,
    Kids: [first.ref],
    Count: 1,
    MediaBox: first.node.get(box)!,
  });
  const innerRef = doc.context.register(inner);
  first.node.delete(box);
  first.node.set(PDFName.of("Parent"), innerRef);
  root.set(kids, doc.context.obj([innerRef, second.ref]));
  const two = await run(convertPdf, Buffer.from(await doc.save()), {
    copies: 2,
  });
  const widths = (await frames(two.output)).map((f) => f?.[5]);
  assert.deepEqual(widths, [100, 200, 100, 200]);
});

void test("output beyond the page limit is a job error", async () => {
  const pdf = await source([100, 200, 300]);
  const r = await run(convertPdf, pdf, { copies: 7 });
  assert.equal(
    r.result.kind === "error" && r.result.reason,
    "aborted-by-system",
  );
});

function rasterPage(width: number): Buffer {
  const h = Buffer.alloc(1796);
  for (const [off, v] of [
    [276, 72],
    [280, 72],
    [372, width],
    [376, 2],
    [384, 8],
    [388, 8],
    [392, width],
    [396, 0],
    [400, 18],
    [420, 1],
  ] as const) {
    h.writeUInt32BE(v, off);
  }
  return Buffer.concat([h, Buffer.from([0x01, 0x80])]);
}

void test("raster copies repeat the pages collated and share the images", async () => {
  const raster = Buffer.concat([
    Buffer.from("RaS2", "latin1"),
    rasterPage(100),
    rasterPage(200),
  ]);
  const one = await run(convertPwg, raster);
  const two = await run(convertPwg, raster, { copies: 2 });
  assert.deepEqual(two.result, {
    kind: "ok",
    pages: 4,
    sheets: 4,
    format: "image/pwg-raster",
  });
  assert.deepEqual(await ids(two.output), [100, 200, 100, 200]);
  const growth =
    (await readFile(two.output)).length - (await readFile(one.output)).length;
  assert.ok(growth < 400, `two copies added ${growth} bytes`);
});

const jpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x20, 0x01, 0x01,
  0x11, 0x00, 0xff, 0xd9,
]);

async function placement(path: string): Promise<number[]> {
  const doc = await PDFDocument.load(await readFile(path));
  const stream = doc.context.lookup(doc.getPage(0).node.Contents());
  assert.ok(stream instanceof PDFRawStream);
  const ops = Buffer.from(stream.contents).toString("latin1");
  const m = /q (\S+) 0 0 (\S+) (\S+) (\S+) cm/.exec(ops);
  assert.ok(m, ops);
  return m.slice(1).map(Number);
}

void test("a JPEG fits inside the job margins and repeats per copy", async () => {
  const borderless = await run(convertJpeg, jpeg, {
    scaling: "fit",
    orientation: 3,
  });
  const [w0] = await placement(borderless.output);
  assert.ok(Math.abs(w0! - pt(mediaList[0]!.x)) < 0.01);
  const bordered = await run(convertJpeg, jpeg, {
    copies: 2,
    orientation: 3,
    margin: 423,
    scaling: "fit",
  });
  assert.equal(bordered.result.kind === "ok" && bordered.result.pages, 2);
  const [w, , x] = await placement(bordered.output);
  assert.ok(Math.abs(w! - pt(mediaList[0]!.x - 2 * 423)) < 0.01);
  assert.ok(Math.abs(x! - pt(423)) < 0.01);
});

void test("an encrypted PDF is written once, unchanged, with a note about copies", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([100, 300]);
  doc.context.trailerInfo.Encrypt = doc.context.register(
    doc.context.obj({ Filter: "Standard" }),
  );
  const pdf = Buffer.from(await doc.save());
  const r = await run(convertPdf, pdf, { copies: 3 });
  assert.equal(r.result.kind, "ok");
  assert.equal(r.result.kind === "ok" && r.result.pages, 1);
  assert.match((r.result.kind === "ok" && r.result.note) || "", /encrypted/);
  assert.deepEqual(await readFile(r.output), pdf);
});

void test("page-ranges print only the selected pages and drop the others from the file", async () => {
  const doc = await PDFDocument.create();
  for (const w of [100, 200, 300, 400])
    doc.addPage([w, 300]).node.set(ident, PDFNumber.of(w));
  doc
    .getPage(1)
    .node.set(
      PDFName.of("Contents"),
      doc.context.register(doc.context.stream("BT (EXCLUDED-TEXT) Tj ET")),
    );
  const r = await run(convertPdf, Buffer.from(await doc.save()), {
    copies: 2,
    pages: [
      { lower: 1, upper: 1 },
      { lower: 3, upper: 9 },
    ],
  });
  assert.equal(r.result.kind === "ok" && r.result.pages, 6);
  assert.deepEqual(await ids(r.output), [100, 300, 400, 100, 300, 400]);
  assert.ok(!(await readFile(r.output)).includes("EXCLUDED-TEXT"));
});

void test("uncollated copies repeat each sheet; a two-sided sheet holds two pages", async () => {
  const pdf = await source([100, 200, 300]);
  const one = await run(convertPdf, pdf, { copies: 2, collate: false });
  assert.deepEqual(await ids(one.output), [100, 100, 200, 200, 300, 300]);
  assert.equal(one.result.kind === "ok" && one.result.sheets, 6);
  const two = await run(convertPdf, pdf, {
    copies: 2,
    collate: false,
    sides: "two-sided-long-edge",
  });
  assert.deepEqual(await ids(two.output), [100, 200, 100, 200, 300, 300]);
  assert.equal(two.result.kind === "ok" && two.result.sheets, 4);
  const collated = await run(convertPdf, pdf, {
    copies: 2,
    sides: "two-sided-short-edge",
  });
  assert.deepEqual(await ids(collated.output), [100, 200, 300, 100, 200, 300]);
  assert.equal(collated.result.kind === "ok" && collated.result.sheets, 4);
});

void test("raster page-ranges and uncollated copies select and repeat pages", async () => {
  const raster = Buffer.concat([
    Buffer.from("RaS2", "latin1"),
    rasterPage(100),
    rasterPage(200),
    rasterPage(300),
  ]);
  const r = await run(convertPwg, raster, {
    copies: 2,
    collate: false,
    pages: [{ lower: 2, upper: 3 }],
  });
  assert.equal(r.result.kind === "ok" && r.result.pages, 4);
  assert.deepEqual(await ids(r.output), [200, 200, 300, 300]);
});

void test("page-ranges that select no page abort the job", async () => {
  const pages = [{ lower: 5, upper: 6 }];
  const raster = Buffer.concat([
    Buffer.from("RaS2", "latin1"),
    rasterPage(100),
  ]);
  const runs = await Promise.all(
    (
      [
        [convertPdf, await source([100, 200])],
        [convertPwg, raster],
        [convertJpeg, jpeg],
      ] as const
    ).map(([convert, input]) => run(convert, input, { pages })),
  );
  for (const r of runs) {
    assert.equal(
      r.result.kind === "error" && r.result.reason,
      "aborted-by-system",
    );
    assert.match(
      r.result.kind === "error" ? r.result.message : "",
      /page-ranges/,
    );
  }
});

void test("an encrypted PDF notes every setting that it could not apply", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([100, 300]);
  doc.addPage([200, 300]);
  doc.context.trailerInfo.Encrypt = doc.context.register(
    doc.context.obj({ Filter: "Standard" }),
  );
  const r = await run(convertPdf, Buffer.from(await doc.save()), {
    pages: [{ lower: 1, upper: 1 }],
    color: "monochrome",
  });
  const note = (r.result.kind === "ok" && r.result.note) || "";
  assert.match(note, /page-ranges/);
  assert.match(note, /print-color-mode/);
  assert.match(note, /print-scaling/);
  assert.doesNotMatch(note, /copies/);
  const a4 = await PDFDocument.create();
  a4.addPage([595, 842]);
  a4.context.trailerInfo.Encrypt = a4.context.register(
    a4.context.obj({ Filter: "Standard" }),
  );
  const kept = await run(convertPdf, Buffer.from(await a4.save()), {
    copies: 2,
  });
  const fits = (kept.result.kind === "ok" && kept.result.note) || "";
  assert.match(fits, /copies/);
  assert.doesNotMatch(fits, /print-scaling/);
});

const poppler = spawnSync("pdftoppm", ["-v"]).error === undefined;

/** Render page `n` at low resolution and return its largest per-pixel channel spread. */
async function spread(path: string, n: number): Promise<number> {
  const prefix = `${path}-${n}`;
  execFileSync("pdftoppm", [
    "-r",
    "18",
    "-f",
    `${n}`,
    "-l",
    `${n}`,
    "-singlefile",
    path,
    prefix,
  ]);
  const ppm = await readFile(`${prefix}.ppm`);
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.toString("latin1", 0, 32));
  assert.ok(m);
  let max = 0;
  for (let i = m[0].length; i + 2 < ppm.length; i += 3) {
    const [r, g, b] = [ppm[i]!, ppm[i + 1]!, ppm[i + 2]!];
    max = Math.max(max, Math.max(r, g, b) - Math.min(r, g, b));
  }
  return max;
}

/** Return the channel spread of every page; see `spread`. */
async function chroma(path: string): Promise<number[]> {
  const count = (await PDFDocument.load(await readFile(path))).getPageCount();
  return Promise.all(
    Array.from({ length: count }, (_, i) => spread(path, i + 1)),
  );
}

async function colorPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (const c of [rgb(1, 0, 0), rgb(0, 0.6, 0)]) {
    const page = doc.addPage([200, 200]);
    page.drawRectangle({ x: 20, y: 120, width: 160, height: 60, color: c });
    const ap = doc.context.register(
      doc.context.stream("0 0 1 rg 0 0 50 50 re f", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 50, 50],
      }),
    );
    const annot = doc.context.register(
      doc.context.obj({
        Type: "Annot",
        Subtype: "Square",
        Rect: [20, 20, 70, 70],
        F: 4,
        AP: { N: ap },
      }),
    );
    page.node.set(PDFName.of("Annots"), doc.context.obj([annot]));
  }
  return Buffer.from(await doc.save());
}

void test(
  "monochrome PDF pages and annotations render without color; overrides pick pages",
  { skip: !poppler },
  async () => {
    const pdf = await colorPdf();
    const color = await run(convertPdf, pdf);
    for (const c of await chroma(color.output))
      assert.ok(c > 100, `control ${c}`);
    const mono = await run(convertPdf, pdf, { color: "monochrome", copies: 2 });
    for (const c of await chroma(mono.output)) assert.ok(c <= 2, `mono ${c}`);
    const first = await run(convertPdf, pdf, {
      overrides: [{ pages: [{ lower: 1, upper: 1 }], color: "monochrome" }],
    });
    const [a, b] = await chroma(first.output);
    assert.ok(a! <= 2 && b! > 100, `${a} ${b}`);
  },
);

function rgbPage(width: number): Buffer {
  const h = Buffer.alloc(1796);
  for (const [off, v] of [
    [276, 72],
    [280, 72],
    [372, width],
    [376, 2],
    [384, 8],
    [388, 24],
    [392, width * 3],
    [396, 0],
    [400, 19],
    [420, 3],
  ] as const) {
    h.writeUInt32BE(v, off);
  }
  return Buffer.concat([h, Buffer.from([0x01, width - 1, 0xff, 0x00, 0x00])]);
}

void test(
  "monochrome raster pages become gray images",
  { skip: !poppler },
  async () => {
    const raster = Buffer.concat([
      Buffer.from("RaS2", "latin1"),
      rgbPage(100),
      rgbPage(100),
    ]);
    const color = await run(convertPwg, raster);
    for (const c of await chroma(color.output))
      assert.ok(c > 100, `control ${c}`);
    const mono = await run(convertPwg, raster, {
      overrides: [{ pages: [{ lower: 2, upper: 2 }], color: "monochrome" }],
    });
    const [a, b] = await chroma(mono.output);
    assert.ok(a! > 100 && b! <= 2, `${a} ${b}`);
  },
);

void test(
  "a monochrome JPEG page renders without color",
  { skip: !poppler },
  async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]).drawRectangle({
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      color: rgb(1, 0, 0),
    });
    const src = join(dir, "red.pdf");
    await writeFile(src, await doc.save());
    execFileSync("pdftoppm", [
      "-r",
      "36",
      "-jpeg",
      "-singlefile",
      src,
      join(dir, "red"),
    ]);
    const red = await readFile(join(dir, "red.jpg"));
    const color = await run(convertJpeg, red);
    for (const c of await chroma(color.output))
      assert.ok(c > 100, `control ${c}`);
    const mono = await run(convertJpeg, red, { color: "monochrome" });
    for (const c of await chroma(mono.output)) assert.ok(c <= 2, `mono ${c}`);
  },
);

/** Insert an Exif APP1 segment whose IFD0 holds only Orientation `turn`. */
function exif(image: Buffer, turn: number, order: "II" | "MM" = "MM"): Buffer {
  const le = order === "II";
  const tiff = Buffer.alloc(26);
  tiff.write(order, 0, "latin1");
  const u16 = (v: number, o: number) =>
    le ? tiff.writeUInt16LE(v, o) : tiff.writeUInt16BE(v, o);
  const u32 = (v: number, o: number) =>
    le ? tiff.writeUInt32LE(v, o) : tiff.writeUInt32BE(v, o);
  u16(42, 2);
  u32(8, 4);
  u16(1, 8);
  u16(0x0112, 10);
  u16(3, 12);
  u32(1, 14);
  u16(turn, 18);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1, 0);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([image.subarray(0, 2), head, body, image.subarray(2)]);
}

async function matrix(path: string): Promise<number[]> {
  const doc = await PDFDocument.load(await readFile(path));
  const stream = doc.context.lookup(doc.getPage(0).node.Contents());
  assert.ok(stream instanceof PDFRawStream);
  const ops = Buffer.from(stream.contents).toString("latin1");
  const m = /q (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) cm \/Im0 Do/.exec(ops);
  assert.ok(m, ops);
  return m.slice(1).map(Number);
}

/** Convert a JPEG on a portrait page and return the placement matrix of its first page. */
async function placed(input: Buffer): Promise<number[]> {
  const r = await run(convertJpeg, input, { scaling: "fit", orientation: 3 });
  assert.equal(r.result.kind, "ok");
  return matrix(r.output);
}

function near(actual: number[], expected: number[]) {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, i) =>
    assert.ok(
      Math.abs(v - expected[i]!) < 0.01,
      `${actual.join(" ")} != ${expected.join(" ")}`,
    ),
  );
}

void test("Exif orientation 6 turns a JPEG a quarter clockwise on the page", async () => {
  const [pw, ph] = [pt(mediaList[0]!.x), pt(mediaList[0]!.y)];
  const [w, h] = [ph / 2, ph];
  const x = (pw - w) / 2;
  const inputs = [exif(jpeg, 6, "II"), exif(jpeg, 6, "MM")];
  for (const m of await Promise.all(inputs.map(placed)))
    near(m, [0, -h, w, 0, x, h]);
});

void test("a malformed or out-of-range Exif orientation leaves a JPEG upright", async () => {
  const [pw, ph] = [pt(mediaList[0]!.x), pt(mediaList[0]!.y)];
  const [w, h] = [pw, pw / 2];
  const upright = [w, 0, 0, h, 0, (ph - h) / 2];
  const cut = exif(jpeg, 6);
  cut.writeUInt32BE(0xffff, 2 + 4 + 6 + 4);
  const inputs = [exif(jpeg, 9), exif(jpeg, 0), cut];
  for (const m of await Promise.all(inputs.map(placed))) near(m, upright);
});

/** Where displayed point (c, r) of an Exif-oriented image lies in the stored image, as CIPA DC-008 defines Orientation. */
const stored: Record<number, (c: number, r: number) => [number, number]> = {
  1: (c, r) => [c, r],
  2: (c, r) => [1 - c, r],
  3: (c, r) => [1 - c, 1 - r],
  4: (c, r) => [c, 1 - r],
  5: (c, r) => [r, c],
  6: (c, r) => [r, 1 - c],
  7: (c, r) => [1 - r, 1 - c],
  8: (c, r) => [1 - r, c],
};

/** Render page 1 and return its size and an RGB lookup. */
async function render(path: string) {
  const prefix = `${path}-r`;
  execFileSync("pdftoppm", ["-r", "36", "-singlefile", path, prefix]);
  const ppm = await readFile(`${prefix}.ppm`);
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.toString("latin1", 0, 32));
  assert.ok(m);
  const [w, h] = [Number(m[1]), Number(m[2])];
  const at = (x: number, y: number) => {
    const i = m[0].length + 3 * (y * w + x);
    return [ppm[i]!, ppm[i + 1]!, ppm[i + 2]!] as const;
  };
  return { w, h, at };
}

void test(
  "every Exif orientation shows the image as the camera saw it",
  { skip: !poppler },
  async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 100]);
    page.drawRectangle({
      x: 0,
      y: 0,
      width: 200,
      height: 100,
      color: rgb(0, 0, 1),
    });
    page.drawRectangle({
      x: 0,
      y: 75,
      width: 100,
      height: 25,
      color: rgb(1, 0, 0),
    });
    const src = join(dir, "marked.pdf");
    await writeFile(src, await doc.save());
    execFileSync("pdftoppm", [
      "-r",
      "36",
      "-jpeg",
      "-singlefile",
      src,
      join(dir, "marked"),
    ]);
    const marked = await readFile(join(dir, "marked.jpg"));
    const turns = [1, 2, 3, 4, 5, 6, 7, 8];
    const views = await Promise.all(
      turns.map(async (turn) =>
        render(
          (
            await run(convertJpeg, exif(marked, turn), {
              scaling: "fit",
              orientation: 3,
            })
          ).output,
        ),
      ),
    );
    for (const [i, img] of views.entries()) {
      const turn = turns[i]!;
      let [x0, y0, x1, y1] = [img.w, img.h, 0, 0];
      for (let y = 0; y < img.h; y++)
        for (let x = 0; x < img.w; x++)
          if (Math.min(...img.at(x, y)) < 200) {
            [x0, y0] = [Math.min(x0, x), Math.min(y0, y)];
            [x1, y1] = [Math.max(x1, x), Math.max(y1, y)];
          }
      assert.equal(x1 - x0 < y1 - y0, turn >= 5, `turn ${turn} aspect`);
      for (const c of [0.1, 0.4, 0.6, 0.9])
        for (const rr of [0.1, 0.4, 0.6, 0.9]) {
          const [u, v] = stored[turn]!(c, rr);
          const [red] = img.at(
            Math.round(x0 + c * (x1 - x0)),
            Math.round(y0 + rr * (y1 - y0)),
          );
          assert.equal(
            red > 128,
            u < 0.5 && v < 0.25,
            `turn ${turn} at ${c},${rr}`,
          );
        }
    }
  },
);

/** Set the frame size of the fixture JPEG to `w` × `h` pixels. */
function sized(w: number, h: number): Buffer {
  const b = Buffer.from(jpeg);
  b.writeUInt16BE(h, 7);
  b.writeUInt16BE(w, 9);
  return b;
}

/** Insert a JFIF APP0 segment with density unit `units` and densities `x`, `y`. */
function jfif(image: Buffer, units: number, x: number, y = x): Buffer {
  const seg = Buffer.alloc(18);
  seg.writeUInt16BE(0xffe0, 0);
  seg.writeUInt16BE(16, 2);
  seg.write("JFIF\0", 4, "latin1");
  seg.writeUInt16BE(0x0102, 9);
  seg[11] = units;
  seg.writeUInt16BE(x, 12);
  seg.writeUInt16BE(y, 14);
  return Buffer.concat([image.subarray(0, 2), seg, image.subarray(2)]);
}

/** Insert a big-endian Exif APP1 segment whose IFD0 holds X and Y resolution `dpi` in ResolutionUnit `unit`. */
function exifDpi(image: Buffer, dpi: number, unit = 2): Buffer {
  const tiff = Buffer.alloc(66);
  tiff.write("MM", 0, "latin1");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(3, 8);
  const entry = (i: number, tag: number, type: number, v: number) => {
    const e = 10 + i * 12;
    tiff.writeUInt16BE(tag, e);
    tiff.writeUInt16BE(type, e + 2);
    tiff.writeUInt32BE(1, e + 4);
    if (type === 3) tiff.writeUInt16BE(v, e + 8);
    else tiff.writeUInt32BE(v, e + 8);
  };
  entry(0, 0x011a, 5, 50);
  entry(1, 0x011b, 5, 58);
  entry(2, 0x0128, 3, unit);
  for (const o of [50, 58]) {
    tiff.writeUInt32BE(dpi * 10, o);
    tiff.writeUInt32BE(10, o + 4);
  }
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1, 0);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([image.subarray(0, 2), head, body, image.subarray(2)]);
}

/** Convert a JPEG with `opts` on a portrait page and return the placement matrix of its first page. */
async function scaled(input: Buffer, opts: Partial<JobSettings>) {
  const r = await run(convertJpeg, input, { orientation: 3, ...opts });
  assert.equal(r.result.kind, "ok");
  return matrix(r.output);
}

const [a4w, a4h] = [pt(mediaList[0]!.x), pt(mediaList[0]!.y)];

/** The matrix of an upright image of w × h points centered on the A4 page. */
function centered(w: number, h: number): number[] {
  return [w, 0, 0, h, (a4w - w) / 2, (a4h - h) / 2];
}

void test("a small JPEG prints at the size its JFIF or Exif resolution gives (print-scaling auto)", async () => {
  const small = sized(600, 300);
  const cases: [Buffer, number, number][] = [
    [jfif(small, 1, 300), 144, 72],
    [jfif(small, 2, 100), 600 * (72 / 254), 300 * (72 / 254)],
    [jfif(small, 1, 300, 150), 144, 144],
    [exifDpi(small, 150), 288, 144],
    [exifDpi(small, 150, 3), 600 * (72 / 381), 300 * (72 / 381)],
    [jfif(sized(300, 150), 0, 1), 300, 150],
    [sized(300, 150), 300, 150],
  ];
  const got = await Promise.all(
    cases.map(([input]) => scaled(input, { margin: 423 })),
  );
  got.forEach((m, i) => near(m, centered(cases[i]![1], cases[i]![2])));
});

void test("print-scaling fit, fill, none, auto-fit and fidelity follow PWG 5100.16", async () => {
  const small = jfif(sized(600, 300), 1, 300);
  const big = jfif(sized(720, 360), 1, 36);
  const fit = (a4w - 2 * pt(423)) / 144;
  const fill = a4h / 72;
  const wide = (a4w - 2 * pt(423)) / 1440;
  const cases: [Buffer, Partial<JobSettings>, number[]][] = [
    [small, { scaling: "fit", margin: 423 }, centered(144 * fit, 72 * fit)],
    [small, { scaling: "fill", margin: 423 }, centered(144 * fill, 72 * fill)],
    [big, { scaling: "none", margin: 423 }, centered(1440, 720)],
    [small, { scaling: "auto-fit", margin: 423 }, centered(144, 72)],
    [big, { scaling: "auto-fit", margin: 0 }, centered(a4w, a4w / 2)],
    [big, { scaling: "auto", margin: 423 }, centered(1440 * wide, 720 * wide)],
    [big, { scaling: "auto", margin: 0 }, centered(a4h * 2, a4h)],
    [
      small,
      { scaling: "auto", margin: 423, fidelity: true },
      centered(144 * fit, 72 * fit),
    ],
    [
      small,
      { scaling: "auto", margin: 0, fidelity: true },
      centered(144 * fill, 72 * fill),
    ],
  ];
  const got = await Promise.all(cases.map(([input, o]) => scaled(input, o)));
  got.forEach((m, i) => near(m, cases[i]![2]));
});

async function pageSize(path: string): Promise<[number, number]> {
  const doc = await PDFDocument.load(await readFile(path));
  const { width, height } = doc.getPage(0).getSize();
  return [Math.round(width), Math.round(height)];
}

void test("without orientation-requested a JPEG page turns to match the image shape", async () => {
  const [w, h] = [Math.round(a4w), Math.round(a4h)];
  const wide = sized(300, 150);
  const tall = sized(150, 300);
  const cases: [Buffer, Partial<JobSettings>, [number, number]][] = [
    [wide, {}, [h, w]],
    [tall, {}, [w, h]],
    [exif(wide, 6), {}, [w, h]],
    [exif(tall, 8), {}, [h, w]],
    [wide, { orientation: 3 }, [w, h]],
    [wide, { orientation: 7 }, [w, h]],
    [tall, { orientation: 4 }, [h, w]],
  ];
  const got = await Promise.all(
    cases.map(async ([input, o]) => {
      const r = await run(convertJpeg, input, o);
      assert.equal(r.result.kind, "ok");
      return pageSize(r.output);
    }),
  );
  got.forEach((s, i) => assert.deepEqual(s, cases[i]![2], `case ${i}`));
});

const rgbJpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0x01,
  0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0xff, 0xd9,
]);

/** A minimal ICC profile header of `size` octets for color space `cs`, filled with a pattern. */
function profile(cs: string, size = 300): Buffer {
  const p = Buffer.alloc(size);
  for (let i = 128; i < size; i++) p[i] = i % 251;
  p.writeUInt32BE(size, 0);
  p.write(cs, 16, "latin1");
  p.write("acsp", 36, "latin1");
  return p;
}

/** Insert APP2 ICC_PROFILE segments after SOI; each chunk is [sequence, count, data]. */
function icc(image: Buffer, chunks: [number, number, Buffer][]): Buffer {
  const segs = chunks.map(([n, count, data]) => {
    const head = Buffer.alloc(18);
    head.writeUInt16BE(0xffe2, 0);
    head.writeUInt16BE(16 + data.length, 2);
    head.write("ICC_PROFILE\0", 4, "latin1");
    head[16] = n;
    head[17] = count;
    return Buffer.concat([head, data]);
  });
  return Buffer.concat([image.subarray(0, 2), ...segs, image.subarray(2)]);
}

/** The image color space of page 1: a name, or the /N, /Alternate and data of an ICCBased stream. */
async function space(path: string) {
  const doc = await PDFDocument.load(await readFile(path));
  const res = doc.getPage(0).node.Resources();
  const xo = res?.lookup(PDFName.of("XObject"), PDFDict);
  const img = xo?.lookup(PDFName.of("Im0"));
  assert.ok(img instanceof PDFRawStream);
  const cs = img.dict.lookup(PDFName.of("ColorSpace"));
  if (cs instanceof PDFName) return cs.asString();
  assert.ok(cs instanceof PDFArray);
  assert.equal(cs.lookup(0, PDFName).asString(), "/ICCBased");
  const s = cs.lookup(1);
  assert.ok(s instanceof PDFRawStream);
  return {
    n: s.dict.lookup(PDFName.of("N"), PDFNumber).asNumber(),
    alt: s.dict.lookup(PDFName.of("Alternate"), PDFName).asString(),
    data: Buffer.from(s.contents),
  };
}

void test("an embedded ICC profile becomes the ICCBased color space of a JPEG", async () => {
  const g = profile("GRAY", 400);
  const c = profile("RGB ");
  const inputs = [
    icc(jpeg, [
      [2, 3, g.subarray(100, 250)],
      [1, 3, g.subarray(0, 100)],
      [3, 3, g.subarray(250)],
    ]),
    icc(rgbJpeg, [[1, 1, c]]),
  ];
  const got = await Promise.all(
    inputs.map(async (input) => {
      const r = await run(convertJpeg, input);
      assert.equal(r.result.kind, "ok");
      return space(r.output);
    }),
  );
  assert.deepEqual(got, [
    { n: 1, alt: "/DeviceGray", data: g },
    { n: 3, alt: "/DeviceRGB", data: c },
  ]);
});

void test("a broken ICC profile is ignored and the JPEG keeps its device color space", async () => {
  const g = profile("GRAY");
  const noSig = Buffer.from(g);
  noSig.write("xxxx", 36, "latin1");
  const long = Buffer.from(g);
  long.writeUInt32BE(g.length + 1, 0);
  const inputs = [
    icc(jpeg, [[1, 2, g.subarray(0, 150)]]),
    icc(jpeg, [
      [1, 2, g.subarray(0, 150)],
      [1, 2, g.subarray(150)],
    ]),
    icc(jpeg, [
      [1, 2, g.subarray(0, 150)],
      [2, 3, g.subarray(150)],
    ]),
    icc(jpeg, [[1, 1, profile("RGB ")]]),
    icc(jpeg, [[1, 1, noSig]]),
    icc(jpeg, [[1, 1, long]]),
    icc(jpeg, [[0, 0, g]]),
    icc(jpeg, [[1, 1, g.subarray(0, 100)]]),
  ];
  const got = await Promise.all(
    inputs.map(async (input) => {
      const r = await run(convertJpeg, input);
      assert.equal(r.result.kind, "ok");
      return space(r.output);
    }),
  );
  got.forEach((s, i) => assert.equal(s, "/DeviceGray", `case ${i}`));
});

/** The four numbers of the Rect of annotation `i` on page `n`. */
function rect(doc: PDFDocument, n: number, i: number): number[] {
  const a = doc.getPage(n).node.Annots()!.lookup(i, PDFDict);
  const r = a.lookup(PDFName.of("Rect"), PDFArray);
  return [0, 1, 2, 3].map((j) => r.lookup(j, PDFNumber).asNumber());
}

void test("PDF pages go onto the job media as print-scaling asks (PWG 5100.16 6.2.2)", async () => {
  const doc = await PDFDocument.create();
  const small = doc.addPage([100, 300]);
  small.node.set(
    PDFName.of("Annots"),
    doc.context.obj([
      doc.context.obj({
        Type: "Annot",
        Subtype: "Link",
        Rect: [10, 10, 20, 20],
      }),
    ]),
  );
  doc.addPage([612, 792]);
  doc.addPage([842, 595]);
  doc.addPage([400, 400]).setCropBox(50, 50, 100, 300);
  doc.addPage([300, 100]).setRotation(degrees(90));
  const r = await run(convertPdf, Buffer.from(await doc.save()), {
    margin: 423,
  });
  assert.equal(r.result.kind, "ok");
  const out = await PDFDocument.load(await readFile(r.output));
  const boxes = out.getPages().map((p) => {
    const b = p.getMediaBox();
    return [b.x, b.y, b.width, b.height];
  });
  near(
    boxes.flat(),
    [
      [0, 0, a4w, a4h],
      [0, 0, a4w, a4h],
      [0, 0, 842, 595],
      [0, 0, a4w, a4h],
      [0, 0, a4h, a4w],
    ].flat(),
  );
  const edge = pt(423);
  const fit = Math.min((a4w - 2 * edge) / 612, (a4h - 2 * edge) / 792);
  const [mx, my] = [(a4w - 100) / 2, (a4h - 300) / 2];
  const f = await frames(r.output);
  near(f[0]!, [1, mx, my, 0, 0, 100, 300]);
  near(f[1]!, [
    fit,
    (a4w - 612 * fit) / 2,
    (a4h - 792 * fit) / 2,
    0,
    0,
    612,
    792,
  ]);
  assert.equal(f[2], undefined);
  near(f[3]!, [1, mx - 50, my - 50, 50, 50, 100, 300]);
  near(f[4]!, [1, (a4h - 300) / 2, (a4w - 100) / 2, 0, 0, 300, 100]);
  assert.equal(out.getPage(3).node.get(PDFName.of("CropBox")), undefined);
  assert.equal(out.getPage(4).getRotation().angle, 90);
  near(rect(out, 0, 0), [10 + mx, 10 + my, 20 + mx, 20 + my]);
  const fill = await run(convertPdf, Buffer.from(await doc.save()), {
    scaling: "fill",
    pages: [{ lower: 1, upper: 1 }],
  });
  const k = Math.max(a4w / 100, a4h / 300);
  near((await frames(fill.output))[0]!, [
    k,
    (a4w - 100 * k) / 2,
    (a4h - 300 * k) / 2,
    0,
    0,
    100,
    300,
  ]);
});

void test("a PDF whose pages have the media size stays byte-identical unless fidelity asks to fit it", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  doc.addPage([842, 595]);
  doc.addPage([597, 843]);
  const pdf = Buffer.from(await doc.save());
  const scalings = ["auto", "auto-fit", "fill", "fit", "none"] as const;
  const runs = await Promise.all(
    scalings.map((scaling) => run(convertPdf, pdf, { scaling })),
  );
  const outs = await Promise.all(runs.map((r) => readFile(r.output)));
  for (const o of outs) assert.deepEqual(o, pdf);
  const strict = await run(convertPdf, pdf, { fidelity: true, margin: 423 });
  const k = (a4w - 2 * pt(423)) / 595;
  near((await frames(strict.output))[0]!.slice(0, 1), [k]);
});

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, crc]);
}

/**
 * Build an 8-bit PNG of w × h pixels that all have the samples of `pixel`; one to four samples give gray, gray and
 * alpha, RGB, or RGB and alpha.
 *
 * `ppm` adds a pHYs chunk in pixels per metre; `raw` replaces the filtered image data before compression.
 */
function png(
  w: number,
  h: number,
  {
    pixel = [255, 0, 0],
    ppm,
    raw,
  }: { pixel?: number[]; ppm?: number; raw?: Buffer } = {},
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = [0, 4, 2, 6][pixel.length - 1]!;
  const row = Buffer.from([
    0,
    ...Array.from({ length: w }, () => pixel).flat(),
  ]);
  const data = raw ?? Buffer.concat(Array.from({ length: h }, () => row));
  const phys = Buffer.alloc(9);
  phys.writeUInt32BE(ppm ?? 0, 0);
  phys.writeUInt32BE(ppm ?? 0, 4);
  phys[8] = 1;
  return Buffer.concat([
    pngSignature,
    chunk("IHDR", ihdr),
    ...(ppm ? [chunk("pHYs", phys)] : []),
    chunk("IDAT", deflateSync(data)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Return the matrix that draws the image on the first page of the PDF in `bytes`. */
async function drawn(bytes: Uint8Array): Promise<number[]> {
  const doc = await PDFDocument.load(bytes);
  const ctx = doc.context;
  const c = ctx.lookup(doc.getPage(0).node.Contents());
  const parts =
    c instanceof PDFArray ? c.asArray().map((r) => ctx.lookup(r)) : [c];
  const ops = parts
    .map((s) => {
      assert.ok(s instanceof PDFRawStream);
      return Buffer.from(decodePDFRawStream(s).decode()).toString("latin1");
    })
    .join("\n");
  const m = /(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) cm\s+\/\S+ Do/.exec(ops);
  assert.ok(m, ops);
  return m.slice(1).map(Number);
}

void test("a PNG prints at its pHYs size, as print-scaling asks, and repeats per copy", async () => {
  const dpi = 5669 * 0.0254;
  const cases: [Buffer, Partial<JobSettings>, number[]][] = [
    [png(300, 150), {}, centered(300, 150)],
    [
      png(300, 150, { ppm: 5669 }),
      {},
      centered((300 * 72) / dpi, (150 * 72) / dpi),
    ],
    [
      png(60, 30, { pixel: [9, 200] }),
      { scaling: "fit", margin: 423 },
      centered(a4w - 2 * pt(423), (a4w - 2 * pt(423)) / 2),
    ],
    [
      png(4000, 50, { pixel: [1, 2, 3, 4] }),
      { scaling: "fit" },
      centered(a4w, (50 * a4w) / 4000),
    ],
  ];
  await Promise.all(
    cases.map(async ([input, opts, want]) => {
      const r = await run(convertPng, input, {
        orientation: 3,
        copies: 2,
        ...opts,
      });
      assert.deepEqual(r.result, {
        kind: "ok",
        pages: 2,
        sheets: 2,
        format: "image/png",
      });
      const out = await readFile(r.output);
      assert.equal((await PDFDocument.load(out)).getPageCount(), 2);
      near(await drawn(out), want);
    }),
  );
});

void test("without orientation-requested a PNG page turns to match the image shape", async () => {
  const [w, h] = [Math.round(a4w), Math.round(a4h)];
  const cases: [Buffer, Partial<JobSettings>, [number, number]][] = [
    [png(300, 150), {}, [h, w]],
    [png(150, 300), {}, [w, h]],
    [png(300, 150), { orientation: 3 }, [w, h]],
    [png(150, 300), { orientation: 4 }, [h, w]],
  ];
  await Promise.all(
    cases.map(async ([input, opts, size]) => {
      const r = await run(convertPng, input, opts);
      assert.equal(r.result.kind, "ok");
      assert.deepEqual(await pageSize(r.output), size);
    }),
  );
});

void test(
  "a monochrome PNG page renders without color",
  { skip: !poppler },
  async () => {
    const red = png(40, 40);
    for (const c of await chroma((await run(convertPng, red)).output))
      assert.ok(c > 100, `control ${c}`);
    const mono = await run(convertPng, red, { color: "monochrome" });
    for (const c of await chroma(mono.output)) assert.ok(c <= 2, `mono ${c}`);
  },
);

void test("a malformed, oversized or inflating PNG is a format error and writes no file", async () => {
  const bad = png(4, 2);
  bad[12] = 0x58;
  const depth = png(4, 2);
  depth[24] = 3;
  const garbage = png(4, 2);
  garbage.write("xxxx", 49, "latin1");
  const kind = png(4, 2, { raw: Buffer.alloc(1 << 20) });
  kind[25] = 7;
  const cases: [Buffer, RegExp][] = [
    [Buffer.from("GIF89a"), /signature/],
    [png(4, 2).subarray(0, 40), /truncated/],
    [bad, /header chunk/],
    [depth, /bit depth or color type/],
    [kind, /bit depth or color type/],
    [png(0, 2), /dimensions/],
    [png(4097, 1, { raw: Buffer.alloc(8) }), /4096 × 4096 pixels/],
    [Buffer.concat([png(4, 2), Buffer.alloc(1 << 20)]), /larger than 1 MB/],
    [png(4, 2, { raw: Buffer.alloc(1 << 20) }), /larger than the image/],
    [garbage, /corrupt/],
  ];
  await Promise.all(
    cases.map(async ([input, message]) => {
      const r = await run(convertPng, input);
      assert.ok(r.result.kind === "error", message.source);
      assert.equal(r.result.reason, "document-format-error");
      assert.match(r.result.message, message);
      await assert.rejects(stat(r.output), { code: "ENOENT" });
    }),
  );
});

/** Convert `input` under the shipped limits; give "ok" or the error message. */
async function shipped(
  convert: (t: Task, data: Uint8Array) => Promise<Converted>,
  input: Buffer,
): Promise<string> {
  const r = await convert({ ...task({}, memory()), limits }, input);
  return r.kind === "ok" ? "ok" : r.message;
}

void test("the shipped limits: images up to 64 MB and 10000 × 10000 pixels, PDFs up to 1000 pages", async () => {
  const side = /larger than 10000 × 10000 pixels/;
  assert.equal(await shipped(convertJpeg, sized(10_000, 10_000)), "ok");
  assert.match(await shipped(convertJpeg, sized(10_001, 16)), side);
  assert.match(await shipped(convertJpeg, sized(16, 10_001)), side);
  assert.equal(await shipped(convertPng, png(10_000, 1)), "ok");
  assert.match(
    await shipped(convertPng, png(10_001, 1, { raw: Buffer.alloc(8) })),
    side,
  );
  assert.match(
    await shipped(convertPng, png(1, 10_001, { raw: Buffer.alloc(8) })),
    side,
  );
  const big = Buffer.alloc(64_000_001);
  jpeg.copy(big);
  assert.match(await shipped(convertJpeg, big), /JPEG is larger than 64 MB/);
  assert.equal(await shipped(convertJpeg, big.subarray(0, 64_000_000)), "ok");
  assert.equal(
    await shipped(convertPdf, await source(Array(1000).fill(100))),
    "ok",
  );
  assert.match(
    await shipped(convertPdf, await source(Array(1001).fill(100))),
    /more than 1000 pages/,
  );
});

void test("a conversion into memory gives the PDF bytes", async () => {
  const out = memory();
  const r = await convertPng(task({ copies: 3 }, out), png(30, 20));
  assert.equal(r.kind === "ok" && r.pages, 3);
  assert.equal((await PDFDocument.load(out.bytes())).getPageCount(), 3);
  const jpg = memory();
  await convertJpeg(task({}, jpg), jpeg);
  assert.equal((await PDFDocument.load(jpg.bytes())).getPageCount(), 1);
});
