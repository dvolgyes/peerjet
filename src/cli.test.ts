import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

await test("--version prints the version of package.json", () => {
  const meta: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.ok(
    typeof meta === "object" &&
      meta !== null &&
      "version" in meta &&
      typeof meta.version === "string",
  );
  const bin = fileURLToPath(new URL("bin.js", import.meta.url));
  const out = execFileSync(process.execPath, [bin, "--version"], {
    encoding: "utf8",
  });
  assert.equal(out, `${meta.version}\n`);
});
