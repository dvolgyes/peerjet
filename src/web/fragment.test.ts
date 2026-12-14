/* oxlint-disable no-await-in-loop */
import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "peer-file-send/core/id.js";
import { address, value } from "../core/code.js";
import { kept, read } from "./fragment.js";

const user = "Tq8m3ZpL0aXv7KcN2bWd9e";

void test("no fragment is the home view", async () => {
  assert.deepEqual(await read(""), { kind: "home" });
  assert.deepEqual(await read("#"), { kind: "home" });
});

void test("a code or 10 words are a sender link", async () => {
  for (const form of [128, "words"] as const) {
    const at = await address(user, form);
    assert.deepEqual(await read(`#${value(at)}`), { kind: "sender", at });
  }
});

void test("an old kept station link is an error, because only the CLI keeps a station code", async () => {
  for (const form of [128, "words"] as const) {
    const at = await address(user, form);
    assert.deepEqual(await read(`#station=${value(at)}`), {
      kind: "error",
      error: kept,
    });
  }
});

void test("words are joined by hyphens, and a code keeps its own form", async () => {
  const words = await address(user, "words");
  assert.equal(value(words), words.kind === "words" && words.words.join("-"));
  const code = await address(user, 128);
  assert.equal(value(code), code.kind === "code" && code.id);
});

void test("a grouped or lower case code reads as the same address", async () => {
  const at = await address(user, 128);
  assert.ok(at.kind === "code");
  const grouped = at.id.toLowerCase().replace(/(.{4})/g, "$1-");
  assert.deepEqual(await read(`#${grouped}`), { kind: "sender", at });
});

void test("a code with a typing error and a phrase that is not 10 words are errors", async () => {
  const at = await address(user, 128);
  assert.ok(at.kind === "code");
  const typo = `${at.id.slice(0, -1)}${at.id.endsWith("0") ? "1" : "0"}`;
  assert.equal((await read(`#${typo}`)).kind, "error");
  const words = await address(user, "words");
  assert.ok(words.kind === "words");
  const nine = await read(`#${words.words.slice(0, 9).join("-")}`);
  assert.deepEqual(nine, {
    kind: "error",
    error: "A station phrase has 10 words, not 9.",
  });
  assert.equal((await read("#<script>")).kind, "error");
});

void test("a 64-bit code is refused, because a station code has 128 bits", async () => {
  const id = await create(64);
  assert.deepEqual(await read(`#${id}`), {
    kind: "error",
    error: "A station code has 128 bits, not 64.",
  });
});
