/* oxlint-disable no-await-in-loop */
import assert from "node:assert/strict";
import { test } from "node:test";
import { address } from "../core/code.js";
import { read, value } from "./fragment.js";

const user = "Tq8m3ZpL0aXv7KcN2bWd9e";

void test("no fragment is the home view", async () => {
  assert.deepEqual(await read(""), { kind: "home" });
  assert.deepEqual(await read("#"), { kind: "home" });
});

void test("a code or 8 words are a sender link, and station= marks a kept station", async () => {
  for (const form of [64, 128, "words"] as const) {
    const at = await address(user, form);
    assert.deepEqual(await read(`#${value(at)}`), { kind: "sender", at });
    assert.deepEqual(await read(`#station=${value(at)}`), {
      kind: "station",
      at,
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

void test("a code with a typing error, a phrase that is not 8 words and an empty kept value are errors", async () => {
  const at = await address(user, 64);
  assert.ok(at.kind === "code");
  const typo = `${at.id.slice(0, -1)}${at.id.endsWith("0") ? "1" : "0"}`;
  assert.equal((await read(`#${typo}`)).kind, "error");
  const words = await address(user, "words");
  assert.ok(words.kind === "words");
  const seven = await read(`#${words.words.slice(0, 7).join("-")}`);
  assert.deepEqual(seven, {
    kind: "error",
    error: "A station phrase has 8 words, not 7.",
  });
  assert.equal((await read("#station=")).kind, "error");
  assert.equal((await read("#<script>")).kind, "error");
});
