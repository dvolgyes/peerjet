import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PDFDocument } from "pdf-lib";
import type { Relays } from "peer-file-send/p2p/config.js";
import { peer, relays, state, until } from "../link/peers.fixture.js";

const bin = fileURLToPath(new URL("../bin.js", import.meta.url));

interface Desk {
  readonly child: ChildProcess;
  readonly code: string;
  readonly link: string;
  readonly log: () => string;
  readonly exited: Promise<number | null>;
}

function ended(child: ChildProcess): Promise<number | null> {
  return new Promise((done) => child.once("exit", done));
}

/** A folder with fake CUPS commands: `lp` copies each job into `jobs/` after `delay` seconds. */
async function cups(t: TestContext, delay = 0) {
  const dir = await mkdtemp(join(tmpdir(), "peerjet-station-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "jobs"));
  const script = async (name: string, body: string) => {
    await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(dir, name), 0o755);
  };
  await script(
    "lpstat",
    `case "$1" in
  -e) echo desk ;;
  -d) echo "system default destination: desk" ;;
esac`,
  );
  await script(
    "lp",
    `n=$(ls "${dir}/jobs" | wc -l)
touch "${dir}/started"
sleep ${delay}
for last; do :; done
cp "$last" "${dir}/jobs/$n.pdf"
printf '%s\\n' "$@" > "${dir}/jobs/$n.args"`,
  );
  return { dir, env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } };
}

function flags(net: Relays): string[] {
  return [
    "--stun",
    "none",
    ...Object.entries(net).flatMap(([kind, urls]) =>
      urls.flatMap((url: string) => ["--relay", `${kind}=${url}`]),
    ),
  ];
}

async function desk(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  net: Relays,
  args: readonly string[] = [],
): Promise<Desk> {
  const child = spawn(
    process.execPath,
    [bin, "station", "--form", "code", ...flags(net), ...args],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = ended(child);
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  const link = await Promise.race([
    new Promise<string>((done) =>
      createInterface({ input: child.stdout }).once("line", done),
    ),
    exited.then((c) => {
      throw new Error(`the station exited with ${c} before its link:\n${err}`);
    }),
  ]);
  const code = new URL(link).hash.slice(1);
  await until(() => err.includes("Listening"), "the station listening");
  return { child, code, link, log: () => err, exited };
}

async function document(dir: string): Promise<string> {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  doc.addPage([595, 842]);
  const file = join(dir, "doc.pdf");
  await writeFile(file, await doc.save());
  return file;
}

function added(c: { all: (v: string) => string[][] }, n: number): string[] {
  return c
    .all("added")
    .map(([file = ""]) => file)
    .slice(0, n);
}

void test("the CLI station prints a sent PDF through lp without a question, and refuses a forged one", async (t) => {
  const net = await relays(t);
  const { dir, env } = await cups(t);
  const d = await desk(t, env, net, ["--name", "Desk"]);
  assert.match(d.link, /\/peerjet\/send\/#[0-9A-Z]+$/);
  const c = await peer(t, net, "sender", d.code);
  c.send(`file doc.pdf pdf ${await document(dir)}`);
  await until(() => c.all("added").length === 1, "the PDF added");
  c.send("forge bad.pdf 2000");
  await until(() => c.all("added").length === 2, "both files added");
  const [good = "", bad = ""] = added(c, 2);
  await until(
    () => state(c, good) === "printed" && state(c, bad) === "failed",
    "both results",
  );
  assert.deepEqual(await readdir(join(dir, "jobs")), ["0.args", "0.pdf"]);
  const job = await PDFDocument.load(await readFile(join(dir, "jobs/0.pdf")));
  assert.equal(job.getPageCount(), 2);
  const args = (await readFile(join(dir, "jobs/0.args"), "utf8")).split("\n");
  assert.deepEqual(args.slice(0, 5), ["-d", "desk", "-t", "doc.pdf", "--"]);
  assert.ok(c.all("station").some(([name]) => name === "Desk"));
  assert.match(d.log(), /printed doc\.pdf/);
});

void test("files over the per-minute limit are declined and their sender sees why", async (t) => {
  const net = await relays(t);
  const { dir, env } = await cups(t);
  const d = await desk(t, env, net, ["--per-minute", "1"]);
  const c = await peer(t, net, "sender", d.code);
  const file = await document(dir);
  c.send(`file a.pdf pdf ${file}`);
  c.send(`file b.pdf pdf ${file}`);
  await until(() => c.all("added").length === 2, "both files added");
  const files = added(c, 2);
  await until(
    () =>
      files.every((f) => ["printed", "declined"].includes(state(c, f) ?? "")),
    "both results",
  );
  const outcomes = files
    .map((f) => state(c, f) ?? "")
    .toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(outcomes, ["declined", "printed"]);
  const declined = c
    .all("state")
    .find(([, s]) => s === "declined")
    ?.slice(2)
    .join(" ");
  assert.match(declined ?? "", /1 file per minute/);
  assert.equal((await readdir(join(dir, "jobs"))).length, 2);
});

void test("Ctrl+C lets the print that runs finish, tells its sender, and exits with 0", async (t) => {
  const net = await relays(t);
  const { dir, env } = await cups(t, 2);
  const d = await desk(t, env, net);
  const c = await peer(t, net, "sender", d.code);
  c.send(`file doc.pdf pdf ${await document(dir)}`);
  await until(() => c.all("added").length === 1, "the file added");
  const started = join(dir, "started");
  for (let i = 0; i < 2000; i++) {
    // oxlint-disable-next-line no-await-in-loop
    const there = await access(started).then(
      () => true,
      () => false,
    );
    if (there) break;
    // oxlint-disable-next-line no-await-in-loop
    await sleep(20);
  }
  d.child.kill("SIGINT");
  assert.equal(await d.exited, 0);
  const [file = ""] = added(c, 1);
  await until(() => state(c, file) === "printed", "the result");
  assert.deepEqual((await readdir(join(dir, "jobs"))).toSorted(), [
    "0.args",
    "0.pdf",
  ]);
  assert.match(d.log(), /stopped/);
});

void test("SIGTERM stops the station, and the same key file opens it again with the same code", async (t) => {
  const net = await relays(t);
  const { dir, env } = await cups(t);
  const key = join(dir, "station.key");
  const first = await desk(t, env, net, ["--new-key", key]);
  first.child.kill("SIGTERM");
  assert.equal(await first.exited, 0);
  const again = await desk(t, env, net, ["--key", key]);
  assert.equal(again.code, first.code);
  again.child.kill("SIGINT");
  assert.equal(await again.exited, 0);
});

void test("a printer that CUPS does not list is refused before the station opens", async (t) => {
  const { env } = await cups(t);
  const child = spawn(
    process.execPath,
    [bin, "station", "--printer", "nowhere"],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  const code = await ended(child);
  assert.notEqual(code, 0);
  assert.match(err, /nowhere.*desk/s);
});

void test("--list-printers writes the CUPS printers to stdout", async (t) => {
  const { env } = await cups(t);
  const child = spawn(process.execPath, [bin, "station", "--list-printers"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  const code = await ended(child);
  assert.equal(code, 0);
  assert.equal(out, "desk\n");
});
