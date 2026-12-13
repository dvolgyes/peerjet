import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, PDFName, PDFRawStream } from "pdf-lib";

import { mediaList } from "../ipp/printer.js";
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

async function run(
  convert: (t: Task) => Promise<Converted>,
  input: Buffer,
  copies: number,
  margin = 0,
) {
  seq += 1;
  const src = join(dir, `${seq}.in`);
  const output = join(dir, `${seq}.pdf`);
  await writeFile(src, input);
  const result = await convert({
    input: src,
    output,
    settings: { media: mediaList[0]!, landscape: false, copies, margin },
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

test("PDF copies repeat the document collated; one copy stays byte-identical", async () => {
  const pdf = await source([100, 200, 300]);
  const one = await run(convertPdf, pdf, 1);
  assert.deepEqual(await readFile(one.output), pdf);
  const three = await run(convertPdf, pdf, 3);
  assert.deepEqual(three.result, {
    kind: "ok",
    pages: 9,
    format: "application/pdf",
  });
  assert.deepEqual(
    await sizes(three.output),
    [100, 200, 300, 100, 200, 300, 100, 200, 300],
  );
});

test("PDF copies keep attributes inherited from an inner page tree node", async () => {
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
  const two = await run(convertPdf, Buffer.from(await doc.save()), 2);
  assert.deepEqual(await sizes(two.output), [100, 200, 100, 200]);
});

test("output beyond the page limit is a job error", async () => {
  const pdf = await source([100, 200, 300]);
  const r = await run(convertPdf, pdf, 7);
  assert.equal(r.result.kind === "error" && r.result.reason, "aborted-by-system");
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

test("raster copies repeat the pages collated and share the images", async () => {
  const raster = Buffer.concat([
    Buffer.from("RaS2", "latin1"),
    rasterPage(100),
    rasterPage(200),
  ]);
  const one = await run(convertPwg, raster, 1);
  const two = await run(convertPwg, raster, 2);
  assert.deepEqual(two.result, {
    kind: "ok",
    pages: 4,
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

test("a JPEG fits inside the job margins and repeats per copy", async () => {
  const pt = (hmm: number) => (hmm / 2540) * 72;
  const borderless = await run(convertJpeg, jpeg, 1, 0);
  const [w0] = await placement(borderless.output);
  assert.ok(Math.abs(w0! - pt(mediaList[0]!.x)) < 0.01);
  const bordered = await run(convertJpeg, jpeg, 2, 423);
  assert.equal(bordered.result.kind === "ok" && bordered.result.pages, 2);
  const [w, , x] = await placement(bordered.output);
  assert.ok(Math.abs(w! - pt(mediaList[0]!.x - 2 * 423)) < 0.01);
  assert.ok(Math.abs(x! - pt(423)) < 0.01);
});

test("an encrypted PDF is written once, unchanged, with a note about copies", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([100, 300]);
  doc.context.trailerInfo.Encrypt = doc.context.register(
    doc.context.obj({ Filter: "Standard" }),
  );
  const pdf = Buffer.from(await doc.save());
  const r = await run(convertPdf, pdf, 3);
  assert.equal(r.result.kind, "ok");
  assert.equal(r.result.kind === "ok" && r.result.pages, 1);
  assert.match(
    (r.result.kind === "ok" && r.result.note) || "",
    /encrypted/,
  );
  assert.deepEqual(await readFile(r.output), pdf);
});
