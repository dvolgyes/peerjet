import assert from "node:assert/strict";
import { test } from "node:test";

import { instance, txt } from "./dnssd.js";
import { mediaList } from "./ipp/printer.js";

const cfg = {
  name: "Office",
  uri: "ipp://box.local:8631/ipp/print",
  formats: ["application/pdf", "image/jpeg"],
  defaultMedia: mediaList[0]!,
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
