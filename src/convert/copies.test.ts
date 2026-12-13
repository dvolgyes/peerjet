import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, PDFName, PDFRawStream, rgb } from "pdf-lib";

import { mediaList } from "../ipp/printer.js";
import { defaults, type JobSettings } from "../ipp/template.js";
import { convertJpeg } from "./jpeg.js";
import { convertPdf } from "./pdf.js";
import { convertPwg } from "./pwg.js";
import type { Converted, Task } from "./types.js";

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

async function run(
  convert: (t: Task) => Promise<Converted>,
  input: Buffer,
  opts: Partial<JobSettings> = {},
) {
  seq += 1;
  const src = join(dir, `${seq}.in`);
  const output = join(dir, `${seq}.pdf`);
  await writeFile(src, input);
  const result = await convert({
    input: src,
    output,
    settings: { ...defaults, media: mediaList[0]!, ...opts },
    signal: new AbortController().signal,
    limits: { maxPages: 10, maxPageBytes: 1 << 20, maxOutputPages: 20 },
  });
  return { result, output };
}

async function sizes(path: string): Promise<number[]> {
  const doc = await PDFDocument.load(await readFile(path));
  return doc.getPages().map((p) => p.getWidth());
}

async function source(widths: number[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (const w of widths) doc.addPage([w, 300]);
  return Buffer.from(await doc.save());
}

void test("PDF copies repeat the document collated; one copy stays byte-identical", async () => {
  const pdf = await source([100, 200, 300]);
  const one = await run(convertPdf, pdf);
  assert.deepEqual(await readFile(one.output), pdf);
  const three = await run(convertPdf, pdf, { copies: 3 });
  assert.deepEqual(three.result, {
    kind: "ok",
    pages: 9,
    sheets: 9,
    format: "application/pdf",
  });
  assert.deepEqual(
    await sizes(three.output),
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
  assert.deepEqual(await sizes(two.output), [100, 200, 100, 200]);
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
  assert.deepEqual(await sizes(two.output), [100, 200, 100, 200]);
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
  const borderless = await run(convertJpeg, jpeg);
  const [w0] = await placement(borderless.output);
  assert.ok(Math.abs(w0! - pt(mediaList[0]!.x)) < 0.01);
  const bordered = await run(convertJpeg, jpeg, { copies: 2, margin: 423 });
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
  for (const w of [100, 200, 300, 400]) doc.addPage([w, 300]);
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
  assert.deepEqual(await sizes(r.output), [100, 300, 400, 100, 300, 400]);
  assert.ok(!(await readFile(r.output)).includes("EXCLUDED-TEXT"));
});

void test("uncollated copies repeat each sheet; a two-sided sheet holds two pages", async () => {
  const pdf = await source([100, 200, 300]);
  const one = await run(convertPdf, pdf, { copies: 2, collate: false });
  assert.deepEqual(await sizes(one.output), [100, 100, 200, 200, 300, 300]);
  assert.equal(one.result.kind === "ok" && one.result.sheets, 6);
  const two = await run(convertPdf, pdf, {
    copies: 2,
    collate: false,
    sides: "two-sided-long-edge",
  });
  assert.deepEqual(await sizes(two.output), [100, 200, 100, 200, 300, 300]);
  assert.equal(two.result.kind === "ok" && two.result.sheets, 4);
  const collated = await run(convertPdf, pdf, {
    copies: 2,
    sides: "two-sided-short-edge",
  });
  assert.deepEqual(
    await sizes(collated.output),
    [100, 200, 300, 100, 200, 300],
  );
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
  assert.deepEqual(await sizes(r.output), [200, 200, 300, 300]);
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
  assert.doesNotMatch(note, /copies/);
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

/** Convert a JPEG and return the placement matrix of its first page. */
async function placed(input: Buffer): Promise<number[]> {
  const r = await run(convertJpeg, input);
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
        render((await run(convertJpeg, exif(marked, turn))).output),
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
