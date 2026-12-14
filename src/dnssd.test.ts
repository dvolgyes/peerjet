import assert from "node:assert/strict";
import { test } from "node:test";

import { instance, paperMax, txt } from "./dnssd.js";
import { mediaList } from "./ipp/printer.js";

const cfg = {
  name: "Office",
  uri: "ipp://box.local:8631/ipp/print",
  formats: ["application/pdf", "image/jpeg"],
  defaultMedia: mediaList[0]!,
  maxBytes: 256_000_000,
};

await test("the TXT record has the PWG 5100.14 keys in priority order and leaves out default values", () => {
  const t = txt(cfg, "0f1e2d3c-4b5a-5968-a776-8594a3b2c1d0");
  assert.deepEqual(Object.entries(t), [
    ["rp", "ipp/print"],
    ["txtvers", "1"],
    ["ty", "PeerJet Virtual PDF Printer"],
    ["UUID", "0f1e2d3c-4b5a-5968-a776-8594a3b2c1d0"],
    ["Color", "T"],
    ["Duplex", "T"],
    ["Copies", "T"],
    ["Collate", "T"],
    ["PaperCustom", "F"],
    ["pdl", "application/pdf,image/jpeg"],
  ]);
  for (const [k, v] of Object.entries(t))
    assert.ok(Buffer.byteLength(`${k}=${v}`) <= 255, k);
});

await test("the service instance name is one DNS label of at most 63 octets without dots", () => {
  assert.equal(instance("Office"), "Office");
  assert.equal(instance("a.b.c"), "a-b-c");
  const long = instance("é".repeat(40));
  assert.equal(long, "é".repeat(31));
  assert.ok(Buffer.byteLength(long) <= 63);
});

/** A media size whose long edge is `y` hundredths of millimetres. */
function size(y: number) {
  return { key: String(y), x: 10_000, y };
}

await test("PaperMax names the PWG 5100.14 class of the longest supported media", () => {
  const cases: [number[], string][] = [
    [[27_940], "<legal-A4"],
    [[27_940, 29_700], "legal-A4"],
    [[35_560], "legal-A4"],
    [[42_000], "isoC-A2"],
    [[43_180], "isoC-A2"],
    [[59_400], "isoC-A2"],
    [[84_100], ">isoC-A2"],
  ];
  assert.deepEqual(
    cases.map(([ys]) => paperMax(ys.map(size))),
    cases.map(([, want]) => want),
  );
});
