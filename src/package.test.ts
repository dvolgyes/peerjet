import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

function record(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object");
  return Object.fromEntries(Object.entries(value));
}

function list(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return Array.from(value);
}

async function json(path: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  return record(value);
}

function strings(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record(value)).map(([key, item]) => {
      assert.equal(typeof item, "string", key);
      return [key, String(item)];
    }),
  );
}

void test("the release packs a shrinkwrap of the runtime tree, with every entry from the registry", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "peerjet-pack-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await Promise.all(
    ["LICENSE", "README.md", "package.json", "package-lock.json"].map((name) =>
      copyFile(join(root, name), join(dir, name)),
    ),
  );
  await run(process.execPath, [join(root, "scripts/shrinkwrap.mjs"), dir]);
  const { stdout } = await run(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts"],
    { cwd: dir },
  );
  const [packed] = list(JSON.parse(stdout));
  assert.ok(
    list(record(packed).files).some(
      (f) => record(f).path === "npm-shrinkwrap.json",
    ),
  );
  const manifest = await json(join(dir, "package.json"));
  const packages = record(
    (await json(join(dir, "npm-shrinkwrap.json"))).packages,
  );
  const top = record(packages[""]);
  assert.equal(top.version, manifest.version);
  assert.equal(top.devDependencies, undefined);
  const entries = Object.entries(packages)
    .filter(([path]) => path)
    .map(([path, entry]) => ({ path, entry: record(entry) }));
  assert.deepEqual(
    entries.filter((e) => e.entry.dev).map((e) => e.path),
    [],
    "npm installs the dev entries of a shipped shrinkwrap",
  );
  assert.deepEqual(
    entries
      .filter(
        (e) =>
          !String(e.entry.integrity).startsWith("sha512-") ||
          !String(e.entry.resolved).startsWith("https://registry.npmjs.org/"),
      )
      .map((e) => e.path),
    [],
  );
  assert.deepEqual(
    Object.keys(strings(manifest.dependencies)).filter(
      (name) => !packages[`node_modules/${name}`],
    ),
    [],
  );
});

void test("the package names each direct dependency at one exact version", async () => {
  const manifest = await json(join(root, "package.json"));
  assert.deepEqual(
    Object.entries(strings(manifest.dependencies)).filter(
      ([, range]) => !/^\d+\.\d+\.\d+$/.test(range),
    ),
    [],
  );
});
