import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, PDFRawStream } from "pdf-lib";

import { mediaList } from "../ipp/printer.js";
import { defaults, type JobSettings } from "../ipp/template.js";
import { file } from "./file.js";
import { convertPwg } from "./pwg.js";

let dir = "";
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "peerjet-pwg-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function header(width: number, height: number, dpi = 72): Buffer {
  const h = Buffer.alloc(1796);
  for (const [off, v] of [
    [276, dpi],
    [280, dpi],
    [372, width],
    [376, height],
    [384, 8],
    [388, 8],
    [392, width],
    [396, 0],
    [400, 18],
    [420, 1],
  ] as const) {
    h.writeUInt32BE(v, off);
  }
  return h;
}

async function run(
  name: string,
  raster: Buffer,
  opts: Partial<JobSettings> = {},
) {
  const input = join(dir, `${name}.pwg`);
  const output = join(dir, `${name}.pdf`);
  await writeFile(input, raster);
  const result = await convertPwg(
    {
      output: file(output),
      settings: { ...defaults, media: mediaList[0]!, ...opts },
      signal: new AbortController().signal,
      limits: {
        maxPages: 10,
        maxPageBytes: 1 << 20,
        maxOutputPages: 20,
        maxImageBytes: 1 << 20,
        maxImageSide: 1000,
      },
    },
    input,
  );
  return { result, output };
}

const sync = Buffer.from("RaS2", "latin1");

const a4w = (mediaList[0]!.x / 2540) * 72;
const a4h = (mediaList[0]!.y / 2540) * 72;

void test("two gray pages become a two-page PDF on the job media", async () => {
  const first = Buffer.concat([header(144, 4), Buffer.from([0x03, 0x80])]);
  const second = Buffer.concat([
    header(144, 4),
    Buffer.from([0x01, 0x80, 0x01, 0x7f, 0x00, 0x0f, 0x00]),
  ]);
  const { result, output } = await run(
    "ok",
    Buffer.concat([sync, first, second]),
  );
  assert.deepEqual(result, {
    kind: "ok",
    pages: 2,
    sheets: 2,
    format: "image/pwg-raster",
  });
  const doc = await PDFDocument.load(await readFile(output));
  assert.equal(doc.getPageCount(), 2);
  const { width, height } = doc.getPage(0).getSize();
  assert.ok(Math.abs(width - a4h) < 0.01 && Math.abs(height - a4w) < 0.01);
});

void test("malformed raster is a document-format error", async () => {
  const cases: [string, Buffer][] = [
    ["nosync", Buffer.from("RaS3")],
    ["empty", sync],
    [
      "truncated",
      Buffer.concat([sync, header(4, 4), Buffer.from([0x00, 0x01])]),
    ],
    [
      "overrun",
      Buffer.concat([sync, header(4, 1), Buffer.from([0x00, 0x08, 0xff])]),
    ],
    ["huge", Buffer.concat([sync, header(60000, 60000)])],
  ];
  const runs = await Promise.all(
    cases.map(async ([name, raster]) => (await run(name, raster)).result),
  );
  for (const [i, result] of runs.entries()) {
    const name = cases[i]![0];
    assert.equal(result.kind, "error", name);
    assert.equal(
      result.kind === "error" && result.reason,
      "document-format-error",
      name,
    );
  }
});

/** Return the image matrix of page `n`. */
async function matrix(path: string, n: number): Promise<number[]> {
  const doc = await PDFDocument.load(await readFile(path));
  const stream = doc.context.lookup(doc.getPage(n).node.Contents());
  assert.ok(stream instanceof PDFRawStream);
  const ops = Buffer.from(stream.contents).toString("latin1");
  const m = /q (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) cm \/Im0 Do/.exec(ops);
  assert.ok(m, ops);
  return m.slice(1).map(Number);
}

void test("a raster page of the media size keeps its size; print-scaling places other pages on the media", async () => {
  const fitted = Buffer.concat([header(83, 117, 10), Buffer.from([116, 0x80])]);
  const small = Buffer.concat([header(144, 4), Buffer.from([0x03, 0x80])]);
  const { output } = await run("placed", Buffer.concat([sync, fitted, small]), {
    margin: 423,
  });
  const doc = await PDFDocument.load(await readFile(output));
  const sizes = doc.getPages().map((p) => [p.getWidth(), p.getHeight()]);
  near(sizes.flat(), [83 * 7.2, 117 * 7.2, a4h, a4w]);
  near(await matrix(output, 0), [83 * 7.2, 0, 0, 117 * 7.2, 0, 0]);
  near(await matrix(output, 1), [144, 0, 0, 4, (a4h - 144) / 2, (a4w - 4) / 2]);
});

function near(actual: number[], expected: number[]) {
  actual.forEach((v, i) =>
    assert.ok(
      Math.abs(v - expected[i]!) < 0.01,
      `${actual.join()} != ${expected.join()}`,
    ),
  );
}
