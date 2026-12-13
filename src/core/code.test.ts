/* oxlint-disable no-await-in-loop */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fromBytes, fromPhrase } from "peer-file-send/core/id.js";
import { read } from "peer-file-send/core/phrase.js";
import { words as list } from "peer-file-send/core/words.js";
import { address, matches, room } from "./code.js";

const users = ["Tq8m3ZpL0aXv7KcN2bWd9e", "0000000000000000000000"];

function digest(user: string): Buffer {
  return createHash("sha256")
    .update(`peerjet station code v1:${user}`)
    .digest();
}

void test("a station code is the first 64 or 128 bits of the tagged SHA-256 of the user ID", async () => {
  for (const user of users)
    for (const bits of [64, 128] as const) {
      const want = await fromBytes(digest(user).subarray(0, bits / 8));
      assert.deepEqual(await address(user, bits), { kind: "code", id: want });
      assert.equal(await room({ kind: "code", id: want }), want);
    }
});

void test("the station words are the first 8 base-1662 digits of the digest, and the room is their phrase ID", async () => {
  for (const user of users) {
    let n = digest(user).readBigUInt64BE(0) << 64n;
    n |= digest(user).readBigUInt64BE(8);
    const want: string[] = [];
    for (let i = 0; i < 8; i++) {
      want.push(list[Number(n % 1662n)] ?? "");
      n /= 1662n;
    }
    const got = await address(user, "words");
    assert.deepEqual(got, { kind: "words", words: want });
    const phrase = want.join(" ");
    assert.deepEqual(read(phrase), { ok: true, words: want });
    const id = await fromPhrase(phrase);
    assert.ok(id.ok);
    assert.equal(await room(got), id.id);
  }
});

void test("an address matches only the user ID that gives it", async () => {
  const [one = "", two = ""] = users;
  for (const form of [64, 128, "words"] as const) {
    const own = await address(one, form);
    assert.equal(await matches(own, one), true);
    assert.equal(await matches(own, two), false);
  }
  const six = await address(one, "words");
  assert.ok(six.kind === "words");
  assert.equal(
    await matches({ kind: "words", words: six.words.slice(0, 6) }, one),
    false,
  );
});
