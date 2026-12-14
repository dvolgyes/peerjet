import assert from "node:assert/strict";
import { test } from "node:test";

import { control, limits, token } from "./protocol.js";

const tok = "AAAAAAAAAAAAAAAAAAAAAA";

void test("valid messages pass with only their known fields", () => {
  const cases: [unknown, unknown][] = [
    [
      { type: "hello", version: 1, role: "station", name: "Desk", extra: 1 },
      { type: "hello", version: 1, role: "station", name: "Desk" },
    ],
    [
      { type: "hello", version: 1, role: "sender", token: tok },
      { type: "hello", version: 1, role: "sender", token: tok },
    ],
    [
      { type: "offer", file: 3, name: "a.pdf", bytes: 10, kind: "pdf", x: 1 },
      { type: "offer", file: 3, name: "a.pdf", bytes: 10, kind: "pdf" },
    ],
    [
      { type: "offer", file: 3, name: "a", bytes: 1, kind: "png", note: "A4" },
      { type: "offer", file: 3, name: "a", bytes: 1, kind: "png", note: "A4" },
    ],
    [
      { type: "accept", file: 0 },
      { type: "accept", file: 0 },
    ],
    [
      { type: "refuse", file: 1, reason: "Too large" },
      { type: "refuse", file: 1, reason: "Too large" },
    ],
    [
      { type: "held", file: 2 },
      { type: "held", file: 2 },
    ],
    [
      { type: "cancel", file: 2 },
      { type: "cancel", file: 2 },
    ],
    [
      { type: "result", file: 2, outcome: "printed" },
      { type: "result", file: 2, outcome: "printed" },
    ],
    [
      { type: "result", file: 2, outcome: "failed", reason: "No paper" },
      { type: "result", file: 2, outcome: "failed", reason: "No paper" },
    ],
    [{ type: "busy" }, { type: "busy" }],
  ];
  for (const [input, output] of cases) {
    assert.deepEqual(control(input), output);
  }
});

void test("invalid messages are refused", () => {
  const inherited: unknown = Object.create({ type: "busy" });
  const long = "x".repeat(limits.name + 1);
  const cases: unknown[] = [
    null,
    "hello",
    [{ type: "busy" }],
    inherited,
    { type: "unknown" },
    { type: "hello", version: -1, role: "station" },
    { type: "hello", version: 1, role: "printer" },
    { type: "hello", version: 1, role: "sender" },
    { type: "hello", version: 1, role: "sender", token: "short" },
    { type: "hello", version: 1, role: "station", token: tok },
    { type: "hello", version: 1, role: "station", name: 5 },
    {
      type: "hello",
      version: 1,
      role: "station",
      name: "x".repeat(limits.label + 1),
    },
    { type: "offer", file: 1.5, name: "a", bytes: 1, kind: "pdf" },
    { type: "offer", file: 1, name: long, bytes: 1, kind: "pdf" },
    { type: "offer", file: 1, name: "a", bytes: -1, kind: "pdf" },
    { type: "offer", file: 1, name: "a", bytes: 1, kind: "pwg" },
    { type: "offer", file: 1, name: "a", bytes: 1 },
    { type: "offer", file: 1, name: "a", bytes: 1, kind: "pdf", note: 7 },
    {
      type: "offer",
      file: 1,
      name: "a",
      bytes: 1,
      kind: "pdf",
      note: "x".repeat(limits.note + 1),
    },
    { type: "accept" },
    { type: "accept", file: "1" },
    { type: "refuse", file: 1 },
    { type: "refuse", file: 1, reason: "x".repeat(limits.reason + 1) },
    { type: "result", file: 1, outcome: "lost" },
    { type: "result", file: 1, outcome: "failed", reason: 3 },
  ];
  for (const input of cases) {
    assert.equal(control(input), undefined, JSON.stringify(input));
  }
});

void test("a new token is 128 random bits that the validator accepts", () => {
  const a = token();
  const b = token();
  assert.notEqual(a, b);
  assert.deepEqual(
    control({ type: "hello", version: 1, role: "sender", token: a }),
    {
      type: "hello",
      version: 1,
      role: "sender",
      token: a,
    },
  );
});
