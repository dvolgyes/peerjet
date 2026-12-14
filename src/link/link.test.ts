import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { code, peer, relays, state, until, wait } from "./peers.fixture.js";
import { impostor } from "./station.js";

const big = 100_000_000;

void test("three senders in parallel: every file arrives byte-equal and once, even after a reconnect, and every result reaches its sender", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "8");
  desk.send("open");
  const clients = await Promise.all(
    [0, 1, 2].map(() => peer(t, net, "sender", code(desk))),
  );
  for (const [i, c] of clients.entries())
    for (const size of [300_000 + i, 1000 + i])
      c.send(`add ${i}-${size}.pdf ${size}`);
  await until(() => clients.every((c) => c.all("added").length === 2), "added");
  const sent = new Map(
    clients.flatMap((c) => {
      const [[token = ""] = []] = c.all("token");
      return c.all("added").map(([file, h]) => [`${token}/${file}`, h]);
    }),
  );
  await until(() => desk.all("held").length === 6, "held files");
  for (const [token, file, h] of desk.all("held"))
    assert.equal(h, sent.get(`${token}/${file}`));
  for (const [token, file] of desk.all("held"))
    desk.send(
      `decide ${token} ${file} ${file === "1" ? "printed" : "declined"}`,
    );
  await until(
    () =>
      clients.every(
        (c) => state(c, "1") === "printed" && state(c, "2") === "declined",
      ),
    "results",
  );
  for (const c of clients) {
    assert.ok(c.all("station").length > 0);
    assert.ok(c.all("station").every(([name]) => name === "Desk"));
  }
  assert.equal(desk.all("held").length, 6);
  assert.deepEqual(desk.all("warn"), []);
});

void test("after the station restarts with the same key, its sender sends the held files again, one at a time", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "8");
  desk.send("open");
  const c = await peer(t, net, "sender", code(desk));
  c.send("add a.pdf 1000");
  c.send("add b.pdf 1000");
  await until(() => desk.all("held").length === 2, "the first two files");
  await until(() => state(c, "2") === "held", "the second file held");
  desk.send("close");
  await until(() => desk.all("closed").length === 1, "the station closed");
  desk.send("open");
  await until(() => c.all("station").length === 2, "the second greeting");
  c.send("add c.pdf 1000");
  await until(() => desk.all("held").length === 5, "every file again");
  await until(() => state(c, "3") === "held", "the third file held");
  const held = desk.all("held").map(([, file, hash]) => `${file} ${hash}`);
  assert.deepEqual(held.slice(2, 4), held.slice(0, 2));
  assert.equal(held[4]?.split(" ")[0], "3");
  assert.deepEqual(
    c.all("state").filter(([, s]) => s === "refused" || s === "failed"),
    [],
  );
});

void test("a file cancelled while the station restarts ends declined", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "8");
  desk.send("open");
  const c = await peer(t, net, "sender", code(desk));
  c.send("add a.pdf 1000");
  await until(() => state(c, "1") === "held", "the file held");
  desk.send("close");
  await until(() => desk.all("closed").length === 1, "the station closed");
  c.send("cancel 1");
  desk.send("open");
  await until(() => state(c, "1") === "declined", "the file declined");
});

void test("a station that restarts with a stored decision answers its sender from it and does not take the file again", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "8");
  desk.send("open");
  const c = await peer(t, net, "sender", code(desk));
  c.send("add a.pdf 1000");
  await until(() => state(c, "1") === "held", "the file held");
  const [token = ""] = desk.all("held")[0] ?? [];
  desk.send("close");
  await until(() => desk.all("closed").length === 1, "the station closed");
  desk.send(`open ${token} 1 printed`);
  await until(() => state(c, "1") === "printed", "the stored result");
  assert.equal(desk.all("held").length, 1);
});

void test("a sender that dies during a transfer frees its place, and the next sender's file arrives", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "1");
  desk.send("open");
  const gone = await peer(t, net, "sender", code(desk));
  gone.send(`add big.pdf ${big}`);
  await until(() => state(gone, "1") === "sending", "the transfer started");
  gone.kill();
  const deadline = Date.now() + wait;
  let busy = 0;
  for (;;) {
    assert.ok(Date.now() < deadline, "the station kept the dead sender");
    // oxlint-disable-next-line no-await-in-loop
    const c = await peer(t, net, "sender", code(desk));
    c.send("add a.pdf 1000");
    // oxlint-disable-next-line no-await-in-loop
    await until(
      () => state(c, "1") === "held" || c.all("busy").length > 0,
      "an answer",
    );
    if (state(c, "1") === "held") break;
    busy += 1;
    // oxlint-disable-next-line no-await-in-loop
    await sleep(1000);
  }
  assert.equal(desk.all("held").length, 1);
  t.diagnostic(`busy answers before the station freed the place: ${busy}`);
  assert.deepEqual(desk.all("warn"), []);
});

void test("a station that dies during a transfer leaves its sender's file queued for the next station", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "8");
  desk.send("open");
  const c = await peer(t, net, "sender", code(desk));
  c.send(`add big.pdf ${big}`);
  await until(() => state(c, "1") === "sending", "the transfer started");
  desk.kill();
  await until(() => state(c, "1") === "queued", "the file queued again");
  assert.deepEqual(c.all("problem"), []);
});

void test("a file that is not its declared kind or over its size limit is not held, and both sides see why", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "8");
  desk.send("open");
  const c = await peer(t, net, "sender", code(desk));
  c.send("forge forged.pdf 1000");
  c.send("add big.png 64000001 png");
  c.send("add real.pdf 1000");
  await until(() => desk.all("held").length === 1, "the real file");
  await until(() => state(c, "1") === "failed", "the forged file's result");
  await until(() => state(c, "2") === "refused", "the big file's result");
  assert.deepEqual(
    desk.all("blocked").map(([name, ...reason]) => [name, reason.join(" ")]),
    [
      ["forged.pdf", "The file is not a PDF file"],
      ["big.png", "The PNG is larger than 64 MB"],
    ],
  );
  assert.deepEqual(
    desk.all("held").map(([, file]) => file),
    ["3"],
  );
});

void test("a sender over the sender limit gets busy and sends nothing", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "2");
  desk.send("open");
  const first = await peer(t, net, "sender", code(desk));
  await until(() => first.all("station").length === 1, "first greeting");
  const second = await peer(t, net, "sender", code(desk));
  await until(() => second.all("station").length === 1, "second greeting");
  first.send("add a.pdf 100");
  await until(() => desk.all("held").length === 1, "first file");
  const third = await peer(t, net, "sender", code(desk));
  await until(() => third.all("busy").length > 0, "busy");
  third.send("add c.pdf 100");
  await until(() => third.all("added").length === 1, "third file added");
  await sleep(500);
  assert.equal(desk.all("held").length, 1);
  assert.equal(state(third, "1"), "queued");
});

void test("a peer that claims the station role without the key gets no hello and no file, and the station warns", async (t) => {
  const net = await relays(t);
  const desk = await peer(t, net, "station", "8");
  const fake = await peer(t, net, "fake", code(desk));
  const c = await peer(t, net, "sender", code(desk));
  await until(() => fake.all("join").length === 1, "sender meets the impostor");
  const [[from = ""] = []] = fake.all("join");
  c.send("add a.pdf 1000");
  await until(() => c.all("added").length === 1, "file added");
  await sleep(1000);
  assert.deepEqual(c.all("station"), []);
  assert.equal(state(c, "1"), "queued");
  desk.send("open");
  await until(() => desk.all("held").length === 1, "file at the real station");
  await until(
    () => desk.all("warn").some((words) => words.join(" ") === impostor),
    "warning",
  );
  assert.ok(fake.all("join").length >= 2);
  assert.deepEqual(
    fake.all("message").filter(([p]) => p === from),
    [],
  );
  assert.deepEqual(c.all("problem"), []);
});
