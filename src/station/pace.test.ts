import assert from "node:assert/strict";
import { test } from "node:test";
import { Pace } from "./pace.js";

void test("a pace takes its count of files in one minute and refuses the next", () => {
  const p = new Pace(3);
  assert.deepEqual(
    [0, 10, 20, 30].map((t) => p.take(t)),
    [true, true, true, false],
  );
});

void test("a file is counted for one minute after it was taken", () => {
  const p = new Pace(2);
  assert.ok(p.take(0));
  assert.ok(p.take(30_000));
  assert.ok(!p.take(59_999));
  assert.ok(p.take(60_000));
  assert.ok(!p.take(60_001));
  assert.ok(p.take(90_000));
});

void test("a refused file does not count", () => {
  const p = new Pace(1);
  assert.ok(p.take(0));
  assert.ok(!p.take(1000));
  assert.ok(!p.take(2000));
  assert.ok(p.take(60_000));
});
