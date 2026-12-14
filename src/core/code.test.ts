/* oxlint-disable no-await-in-loop */
import assert from "node:assert/strict";
import { createHash, pbkdf2Sync } from "node:crypto";
import { test } from "node:test";
import { fromBytes, fromPhrase } from "peer-file-send/core/id.js";
import { read } from "peer-file-send/core/phrase.js";
import { words as list } from "peer-file-send/core/words.js";
import { address, formOf, matches, room } from "./code.js";

const users = ["Tq8m3ZpL0aXv7KcN2bWd9e", "0000000000000000000000"];

function digest(user: string): Buffer {
  return createHash("sha256")
    .update(`peerjet station code v1:${user}`)
    .digest();
}

void test("a station code is the first 128 bits of the tagged SHA-256 of the user ID", async () => {
  for (const user of users) {
    const want = await fromBytes(digest(user).subarray(0, 16));
    assert.deepEqual(await address(user, 128), { kind: "code", id: want });
    assert.equal(await room({ kind: "code", id: want }), want);
  }
});

void test("a 64-bit code is no station code, even when it is the start of the digest", async () => {
  const [user = ""] = users;
  const short = {
    kind: "code",
    id: await fromBytes(digest(user).subarray(0, 8)),
  } as const;
  assert.equal(formOf(short), undefined);
  assert.equal(await matches(short, user), false);
});

void test("the station words are the first 10 base-1662 digits of a PBKDF2 key of the user ID, and the room is their phrase ID", async () => {
  for (const user of users) {
    const key = pbkdf2Sync(
      user,
      "peerjet station words v1",
      600_000,
      32,
      "sha256",
    );
    let n = BigInt(`0x${key.toString("hex")}`);
    const want: string[] = [];
    for (let i = 0; i < 10; i++) {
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
  for (const form of [128, "words"] as const) {
    const own = await address(one, form);
    assert.equal(await matches(own, one), true);
    assert.equal(await matches(own, two), false);
  }
  const all = await address(one, "words");
  assert.ok(all.kind === "words");
  assert.equal(
    await matches({ kind: "words", words: all.words.slice(0, 9) }, one),
    false,
  );
});
