import assert from "node:assert/strict";
import { test } from "node:test";
import { kindOf } from "./kind.js";

const bytes = (...values: number[]) => new Uint8Array(values);
const ascii = (text: string) => new TextEncoder().encode(text);

void test("the leading bytes give the kind, whatever the name says", () => {
  assert.equal(kindOf(ascii("%PDF-1.7\n")), "pdf");
  assert.equal(kindOf(bytes(0xff, 0xd8, 0xff, 0xe0)), "jpeg");
  assert.equal(
    kindOf(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0)),
    "png",
  );
});

void test("a PDF header after leading junk within 1024 bytes still counts", () => {
  const head = new Uint8Array(1100);
  head.set(ascii("%PDF-1.4"), 1000);
  assert.equal(kindOf(head), "pdf");
  const late = new Uint8Array(1100);
  late.set(ascii("%PDF-1.4"), 1020);
  assert.equal(kindOf(late), undefined);
});

void test("other or short data has no kind", () => {
  assert.equal(kindOf(bytes()), undefined);
  assert.equal(kindOf(bytes(0xff, 0xd8)), undefined);
  assert.equal(kindOf(bytes(0x89, 0x50, 0x4e, 0x47)), undefined);
  assert.equal(kindOf(ascii("GIF89a")), undefined);
});
