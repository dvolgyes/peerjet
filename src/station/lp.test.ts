import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fallback, print, printers } from "./lp.js";

/** A folder with fake `lp` and `lpstat` commands, and the environment that finds them first. */
async function cups(t: TestContext, list = "desk\noffice\n", main = "office") {
  const dir = await mkdtemp(join(tmpdir(), "peerjet-lp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = async (name: string, body: string) => {
    await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(dir, name), 0o755);
  };
  await script(
    "lpstat",
    `case "$1" in
  -e) printf '${list}' ;;
  -d) ${main === "" ? `echo "no system default destination"` : `echo "system default destination: ${main}"`} ;;
esac`,
  );
  await script(
    "lp",
    `printf '%s\\n' "$@" > "${dir}/args"
[ "$2" = "jammed" ] && { echo "lp: The printer is jammed" >&2; exit 1; }
for last; do :; done
cp "$last" "${dir}/job"
echo "request id is $2-1 (1 file(s))"`,
  );
  return { dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } };
}

void test("the printers are the CUPS destinations, and the default is the system default", async (t) => {
  const { env } = await cups(t);
  assert.deepEqual(await printers(env), {
    ok: true,
    value: ["desk", "office"],
  });
  assert.equal(await fallback(env), "office");
});

void test("no system default printer gives no fallback", async (t) => {
  const { env } = await cups(t, "desk\n", "");
  assert.equal(await fallback(env), undefined);
});

void test("a print runs lp with the printer, the title and the file after --", async (t) => {
  const { dir, env } = await cups(t);
  const file = join(dir, "doc.pdf");
  await writeFile(file, "%PDF-1.7 test");
  const done = await print({ printer: "desk", file, title: "-o evil" }, env);
  assert.deepEqual(done, { ok: true, value: undefined });
  assert.deepEqual((await readFile(join(dir, "args"), "utf8")).split("\n"), [
    "-d",
    "desk",
    "-t",
    "-o evil",
    "--",
    file,
    "",
  ]);
  assert.equal(await readFile(join(dir, "job"), "utf8"), "%PDF-1.7 test");
});

void test("a refused print reports what lp said", async (t) => {
  const { dir, env } = await cups(t);
  const file = join(dir, "doc.pdf");
  await writeFile(file, "%PDF-1.7");
  const done = await print({ printer: "jammed", file, title: "x" }, env);
  assert.deepEqual(done, { ok: false, error: "lp: The printer is jammed" });
});

void test("a missing lp command is an error that names CUPS", async () => {
  const env = { ...process.env, PATH: "/nonexistent" };
  const listed = await printers(env);
  assert.ok(!listed.ok);
  assert.match(listed.error, /CUPS/);
});
