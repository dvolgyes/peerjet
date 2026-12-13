import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

await test("--name with a control character or over 127 octets is refused", () => {
  const bin = fileURLToPath(new URL("bin.js", import.meta.url));
  for (const name of ["bad\u0007name", "", "é".repeat(64)]) {
    const r = spawnSync(
      process.execPath,
      [bin, "--name", name, "--port", "0"],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.notEqual(r.status, 0, JSON.stringify(name));
    assert.match(r.stderr, /--name/);
  }
});

await test("--advertise without a wildcard --host is refused", () => {
  const bin = fileURLToPath(new URL("bin.js", import.meta.url));
  for (const host of [[], ["--host", "127.0.0.1"], ["--host", "::1"]]) {
    const r = spawnSync(
      process.execPath,
      [bin, "--port", "0", "--advertise", ...host],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(r.status, 1, host.join(" "));
    assert.match(r.stderr, /--advertise .*--host 0\.0\.0\.0/);
  }
});
