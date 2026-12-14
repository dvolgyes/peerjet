import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";

import {
  add,
  decisions,
  digest,
  hour,
  type Mark,
  parse,
  printed,
} from "./past.js";

const ta = "AAAAAAAAAAAAAAAAAAAAAA";
const tb = "BBBBBBBBBBBBBBBBBBBBBB";
const h1 = "a".repeat(64);
const h2 = "b".repeat(64);
const now = 1_800_000_000_000;

void test("the hash of a file is its SHA-256 in hex", async () => {
  const data = new Uint8Array(randomBytes(100_000));
  assert.equal(
    await digest(data),
    createHash("sha256").update(data).digest("hex"),
  );
});

void test("a print start and the decision of the same file make one mark, timed by the first", () => {
  let marks = add([], { token: ta, file: 1, hash: h1 }, now);
  marks = add(marks, { token: ta, file: 1, outcome: "printed" }, now + 5000);
  marks = add(
    marks,
    { token: ta, file: 2, outcome: "declined", reason: "No" },
    now + 6000,
  );
  assert.deepEqual(marks, [
    { token: ta, file: 1, at: now, hash: h1, outcome: "printed" },
    { token: ta, file: 2, at: now + 6000, outcome: "declined", reason: "No" },
  ]);
  assert.deepEqual(decisions(marks), [
    { token: ta, file: 1, outcome: "printed" },
    { token: ta, file: 2, outcome: "declined", reason: "No" },
  ]);
});

void test("a print start is found by its hash for one hour, from any sender", () => {
  const marks = add(
    add([], { token: ta, file: 1, hash: h1 }, now),
    { token: tb, file: 7, hash: h1 },
    now + 1000,
  );
  assert.equal(printed(marks, h1, now + 2000), now);
  assert.equal(printed(marks, h1, now + hour - 1), now);
  assert.equal(printed(marks, h1, now + hour), now + 1000);
  assert.equal(printed(marks, h1, now + hour + 1000), undefined);
  assert.equal(printed(marks, h2, now + 2000), undefined);
});

void test("marks older than an hour leave at the next change and when they are read", () => {
  const old = add(
    [],
    { token: ta, file: 1, hash: h1, outcome: "printed" },
    now,
  );
  const marks = add(old, { token: tb, file: 1, outcome: "failed" }, now + hour);
  assert.deepEqual(marks, [
    { token: tb, file: 1, at: now + hour, outcome: "failed" },
  ]);
  assert.deepEqual(parse(JSON.stringify(old), now + hour), []);
  assert.deepEqual(parse(JSON.stringify(old), now + hour - 1), old);
});

void test("stored text that is not a list of valid marks gives no marks, and each bad mark is left out", () => {
  const good: Mark = { token: ta, file: 1, at: now, hash: h1 };
  for (const text of [null, "", "{", "{}", "null", '"x"'])
    assert.deepEqual(parse(text, now), []);
  const bad = [
    { ...good, token: "short" },
    { ...good, file: -1 },
    { ...good, file: 1.5 },
    { ...good, at: now + 1 },
    { ...good, at: "1" },
    { ...good, hash: "A".repeat(64) },
    { ...good, hash: "a".repeat(63) },
    { ...good, outcome: "lost" },
    { ...good, outcome: "declined", reason: "x".repeat(201) },
    { ...good, reason: "no outcome" },
    7,
    null,
  ];
  assert.deepEqual(
    parse(JSON.stringify([...bad, good, { ...good, extra: 1 }]), now),
    [good, good],
  );
});

void test("only the newest marks stay when there are too many", () => {
  let marks: Mark[] = [];
  for (let file = 0; file < 1005; file += 1)
    marks = add(marks, { token: ta, file, hash: h1 }, now + file);
  assert.equal(marks.length, 1000);
  assert.equal(marks[0]?.file, 5);
  assert.equal(
    parse(JSON.stringify([...marks, ...marks]), now + 2000).length,
    1000,
  );
});
