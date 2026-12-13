import assert from "node:assert/strict";
import { test } from "node:test";

import { attr } from "./attrs.js";
import { decode, encode, type Message } from "./codec.js";
import { Group, Op, Tag } from "./constants.js";

function sample(): Message {
  return {
    major: 2,
    minor: 0,
    code: Op.printJob,
    id: 42,
    groups: [
      {
        tag: Group.operation,
        attrs: [
          attr.charset("attributes-charset", "utf-8"),
          attr.language("attributes-natural-language", "en"),
          attr.uri("printer-uri", "ipp://localhost/ipp/print"),
          attr.keyword("requested-attributes", "all", "media-col-database"),
          attr.name("job-name", "\u0003 tricky \u0003"),
        ],
      },
      {
        tag: Group.job,
        attrs: [
          attr.collection("media-col", [
            attr.collection("media-size", [
              attr.integer("x-dimension", 21000),
              attr.integer("y-dimension", 29700),
            ]),
            attr.keyword("media-source", "main"),
          ]),
          attr.resolution("printer-resolution", { x: 300, y: 300, units: 3 }),
          attr.range("copies-supported", { lower: 1, upper: 1 }),
          attr.boolean("ipp-attribute-fidelity", true),
          attr.date(
            "date-time-at-creation",
            new Date(Date.UTC(2026, 11, 13, 1, 2, 3)),
          ),
          {
            name: "job-name-lang",
            values: [
              { tag: Tag.nameWithLanguage, data: { lang: "en", text: "x" } },
            ],
          },
          attr.outOfBand("printer-geo-location", Tag.unknown),
        ],
      },
    ],
  };
}

await test("encode/decode round-trips groups, repeated values and nested collections", () => {
  const msg = sample();
  const payload = Buffer.from("%PDF-1.4 \u0003\u0003 data");
  const buf = Buffer.concat([encode(msg), payload]);
  const out = decode(buf);
  assert.equal(out.kind, "ok");
  if (out.kind !== "ok") return;
  assert.deepEqual(out.msg, msg);
  assert.deepEqual(buf.subarray(out.offset), payload);
});

await test("every proper prefix of a message decodes as incomplete", () => {
  const buf = encode(sample());
  for (let n = 0; n < buf.length; n++) {
    assert.equal(decode(buf.subarray(0, n)).kind, "more", `prefix ${n}`);
  }
});

await test("malformed values are rejected with a reason", () => {
  const bad = Buffer.concat([
    Buffer.from([2, 0, 0, 2, 0, 0, 0, 1, Group.operation]),
    Buffer.from([Tag.integer, 0, 1, 0x61, 0, 2, 0, 1]),
    Buffer.from([Group.end]),
  ]);
  const out = decode(bad);
  assert.equal(out.kind, "error");
});

await test("an attribute before any group is rejected", () => {
  const bad = Buffer.from([
    2,
    0,
    0,
    2,
    0,
    0,
    0,
    1,
    Tag.keyword,
    0,
    1,
    0x61,
    0,
    1,
    0x62,
    Group.end,
  ]);
  assert.equal(decode(bad).kind, "error");
});

await test("collections nested beyond the depth limit are rejected", () => {
  let inner: ReturnType<typeof attr.collection> = attr.collection("c", [
    attr.integer("x", 1),
  ]);
  for (let i = 0; i < 10; i++) inner = attr.collection("c", [inner]);
  const msg: Message = {
    major: 2,
    minor: 0,
    code: 0,
    id: 1,
    groups: [{ tag: Group.job, attrs: [inner] }],
  };
  assert.equal(decode(encode(msg)).kind, "error");
});
