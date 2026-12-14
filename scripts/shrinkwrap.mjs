/**
 * Writes npm-shrinkwrap.json from package-lock.json, cut to the runtime tree: npm installs every entry of a published
 * shrinkwrap, the dev entries too. Only the release runs it, just before `npm pack`: npm prefers a shrinkwrap to the
 * lock file, so the file must not stay in a working copy.
 *
 * Usage: node scripts/shrinkwrap.mjs [DIR]
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.argv[2] ?? fileURLToPath(new URL("../", import.meta.url));
const lock = JSON.parse(await readFile(join(dir, "package-lock.json"), "utf8"));
const packages = Object.fromEntries(
  Object.entries(lock.packages).filter(([, entry]) => !entry.dev),
);
const { devDependencies: _, ...root } = packages[""];
await writeFile(
  join(dir, "npm-shrinkwrap.json"),
  `${JSON.stringify({ ...lock, packages: { ...packages, "": root } }, null, 2)}\n`,
);
