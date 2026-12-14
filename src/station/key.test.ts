import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { load, make } from "./key.js";

async function folder(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "peerjet-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

void test("a new key file is private to its owner and loads as the same station key", async (t) => {
  const file = join(await folder(t), "station.key");
  const made = await make(file);
  assert.ok(made.ok);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const loaded = await load(file);
  assert.ok(loaded.ok);
  assert.equal(loaded.value.userId, made.value.userId);
});

void test("a new key never replaces an existing file", async (t) => {
  const file = join(await folder(t), "station.key");
  await writeFile(file, "keep me");
  const made = await make(file);
  assert.ok(!made.ok);
  assert.match(made.error, /exists/);
});

void test("a key file that other users can read is refused", async (t) => {
  const file = join(await folder(t), "station.key");
  assert.ok((await make(file)).ok);
  await chmod(file, 0o640);
  const loaded = await load(file);
  assert.ok(!loaded.ok);
  assert.match(loaded.error, /chmod 600/);
});

void test("a file that holds no key and a missing file are errors", async (t) => {
  const dir = await folder(t);
  const file = join(dir, "station.key");
  await writeFile(file, "not a key", { mode: 0o600 });
  const broken = await load(file);
  assert.ok(!broken.ok);
  assert.match(broken.error, /not a station key/);
  const missing = await load(join(dir, "none.key"));
  assert.ok(!missing.ok);
  assert.match(missing.error, /--new-key/);
});
