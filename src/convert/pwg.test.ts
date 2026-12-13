import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";

import { mediaList } from "../ipp/printer.js";
import { defaults } from "../ipp/template.js";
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

async function run(name: string, raster: Buffer) {
  const input = join(dir, `${name}.pwg`);
  const output = join(dir, `${name}.pdf`);
  await writeFile(input, raster);
  const result = await convertPwg({
    input,
    output,
    settings: { ...defaults, media: mediaList[0]! },
    signal: new AbortController().signal,
    limits: { maxPages: 10, maxPageBytes: 1 << 20, maxOutputPages: 20 },
  });
  return { result, output };
}

const sync = Buffer.from("RaS2", "latin1");

void test("two gray pages become a two-page PDF sized from pixels and resolution", async () => {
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
  assert.deepEqual(doc.getPage(0).getSize(), { width: 144, height: 4 });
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
