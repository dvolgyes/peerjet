import assert from "node:assert/strict";
import { test } from "node:test";

import type { Control, Kind } from "./protocol.js";
import { defaults, type Limits, Station } from "./queue.js";

const ta = "AAAAAAAAAAAAAAAAAAAAAA";
const tb = "BBBBBBBBBBBBBBBBBBBBBB";
const tc = "CCCCCCCCCCCCCCCCCCCCCC";

function station(limits: Partial<Limits> = {}): Station {
  return new Station({ ...defaults, ...limits });
}

function hello(token: string, name?: string): Control {
  return {
    type: "hello",
    version: 1,
    role: "sender",
    token,
    ...(name === undefined ? {} : { name }),
  };
}

function offer(file: number, bytes = 10, kind: Kind = "pdf"): Control {
  return { type: "offer", file, name: `f${file}.pdf`, bytes, kind };
}

function reply(to: string, message: Control) {
  return [{ to, message }];
}

void test("an accepted file waits for the operator, and the result goes to its sender", () => {
  const s = station();
  assert.deepEqual(s.receive("p1", hello(ta, "Ann")), []);
  assert.deepEqual(
    s.receive("p1", offer(1)),
    reply("p1", { type: "accept", file: 1 }),
  );
  assert.deepEqual(s.waiting(), []);
  s.arrived("p1", 1);
  assert.deepEqual(s.waiting(), [
    {
      token: ta,
      file: 1,
      name: "f1.pdf",
      bytes: 10,
      kind: "pdf",
      sender: "Ann",
    },
  ]);
  assert.deepEqual(
    s.decide(ta, 1, "printed"),
    reply("p1", { type: "result", file: 1, outcome: "printed" }),
  );
  assert.deepEqual(s.waiting(), []);
});

void test("the note of an offer reaches the operator with its file", () => {
  const s = station();
  s.receive("p1", hello(ta));
  s.receive("p1", {
    type: "offer",
    file: 1,
    name: "f1.pdf",
    bytes: 10,
    kind: "pdf",
    note: "Two copies, please",
  });
  assert.equal(s.arrived("p1", 1)?.note, "Two copies, please");
});

void test("a file gets one result: a second decision does nothing", () => {
  const s = station();
  s.receive("p1", hello(ta));
  s.receive("p1", offer(1));
  s.arrived("p1", 1);
  s.decide(ta, 1, "declined", "Wrong file");
  assert.deepEqual(s.decide(ta, 1, "printed"), []);
  assert.deepEqual(
    s.receive("p1", offer(1)),
    reply("p1", {
      type: "result",
      file: 1,
      outcome: "declined",
      reason: "Wrong file",
    }),
  );
});

void test("a sender over the sender limit gets busy, a known token does not", () => {
  const s = station({ senders: 2 });
  s.receive("p1", hello(ta));
  s.receive("p2", hello(tb));
  assert.deepEqual(s.receive("p3", hello(tc)), reply("p3", { type: "busy" }));
  assert.deepEqual(s.receive("p3", offer(1)), []);
  assert.deepEqual(s.receive("p4", hello(ta)), []);
  assert.deepEqual(
    s.receive("p4", offer(1)),
    reply("p4", { type: "accept", file: 1 }),
  );
  s.leave("p2");
  assert.deepEqual(s.receive("p3", hello(tc)), []);
});

void test("offers above each limit are refused with a reason", () => {
  const s = station({
    bytes: { pdf: 100, jpeg: 100, png: 100 },
    files: 2,
    held: 150,
    records: 3,
  });
  s.receive("p1", hello(ta));
  s.receive("p2", hello(tb));
  const refused = (to: string, message: Control) => {
    const sends = s.receive(to, message);
    assert.equal(sends.length, 1);
    assert.equal(sends[0]?.message.type, "refuse", JSON.stringify(message));
  };
  refused("p1", offer(1, 101));
  assert.deepEqual(
    s.receive("p1", offer(2, 100)),
    reply("p1", { type: "accept", file: 2 }),
  );
  refused("p1", offer(3, 10));
  s.arrived("p1", 2);
  refused("p2", offer(1, 60));
  s.receive("p1", offer(3, 10));
  s.arrived("p1", 3);
  refused("p1", offer(4, 10));
  s.decide(ta, 2, "printed");
  s.decide(ta, 3, "printed");
  s.receive("p1", offer(5, 1));
  s.decide(ta, 5, "failed", "Damaged");
  refused("p1", offer(6, 1));
});

void test("by default a PDF may have 256 MB and an image 64 MB, and the refusal names the limit", () => {
  const s = station();
  s.receive("p1", hello(ta));
  const answer = (file: number, bytes: number, kind: Kind) =>
    s.receive("p1", offer(file, bytes, kind))[0]?.message;
  assert.deepEqual(answer(1, 256_000_001, "pdf"), {
    type: "refuse",
    file: 1,
    reason: "The PDF is larger than 256 MB",
  });
  assert.deepEqual(answer(2, 64_000_001, "png"), {
    type: "refuse",
    file: 2,
    reason: "The PNG is larger than 64 MB",
  });
  assert.deepEqual(answer(3, 64_000_001, "jpeg"), {
    type: "refuse",
    file: 3,
    reason: "The JPEG is larger than 64 MB",
  });
  assert.deepEqual(answer(4, 256_000_000, "pdf"), { type: "accept", file: 4 });
  s.arrived("p1", 4);
  assert.deepEqual(answer(5, 64_000_000, "png"), { type: "accept", file: 5 });
});

void test("a refused offer leaves no record, so the same file can be offered later", () => {
  const s = station({ held: 100 });
  s.receive("p1", hello(ta));
  s.receive("p2", hello(tb));
  s.receive("p1", offer(1, 100));
  assert.equal(s.receive("p2", offer(1, 50))[0]?.message.type, "refuse");
  s.arrived("p1", 1);
  s.decide(ta, 1, "printed");
  assert.deepEqual(
    s.receive("p2", offer(1, 50)),
    reply("p2", { type: "accept", file: 1 }),
  );
});

void test("cancel ends a file with a declined result and frees its bytes", () => {
  const s = station({ held: 100 });
  s.receive("p1", hello(ta));
  s.receive("p1", offer(1, 100));
  const cancelled = {
    type: "result",
    file: 1,
    outcome: "declined",
    reason: "Cancelled by the sender",
  } as const;
  assert.deepEqual(
    s.receive("p1", { type: "cancel", file: 1 }),
    reply("p1", cancelled),
  );
  assert.deepEqual(
    s.receive("p1", { type: "cancel", file: 1 }),
    reply("p1", cancelled),
  );
  assert.deepEqual(
    s.receive("p1", { type: "cancel", file: 9 }),
    reply("p1", { ...cancelled, file: 9 }),
  );
  s.receive("p1", offer(2, 100));
  s.arrived("p1", 2);
  s.receive("p1", { type: "cancel", file: 2 });
  assert.deepEqual(s.waiting(), []);
  assert.deepEqual(s.decide(ta, 2, "printed"), []);
  assert.deepEqual(
    s.receive("p1", offer(3, 100)),
    reply("p1", { type: "accept", file: 3 }),
  );
});

void test("after a reconnect the station answers from its record and never accepts a file twice", () => {
  const s = station();
  s.receive("p1", hello(ta));
  s.receive("p1", offer(1));
  s.arrived("p1", 1);
  s.receive("p1", offer(2));
  s.arrived("p1", 2);
  s.leave("p1");
  assert.deepEqual(s.decide(ta, 1, "printed"), []);
  s.receive("p2", hello(ta));
  assert.deepEqual(
    s.receive("p2", offer(1)),
    reply("p2", { type: "result", file: 1, outcome: "printed" }),
  );
  assert.deepEqual(
    s.receive("p2", offer(2)),
    reply("p2", { type: "held", file: 2 }),
  );
  assert.deepEqual(
    s.decide(ta, 2, "printed"),
    reply("p2", { type: "result", file: 2, outcome: "printed" }),
  );
});

void test("a transfer that a disconnect breaks starts again from zero", () => {
  const s = station({ held: 100 });
  s.receive("p1", hello(ta));
  s.receive("p1", offer(1, 100));
  assert.deepEqual(s.receive("p1", offer(1, 100)), []);
  s.leave("p1");
  s.arrived("p1", 1);
  assert.deepEqual(s.waiting(), []);
  s.receive("p2", hello(ta));
  assert.deepEqual(
    s.receive("p2", offer(1, 100)),
    reply("p2", { type: "accept", file: 1 }),
  );
});

void test("a new connection with the same token takes over and restarts the transfer", () => {
  const s = station({ held: 100 });
  s.receive("p1", hello(ta));
  s.receive("p1", offer(1, 100));
  s.receive("p2", hello(ta));
  s.arrived("p1", 1);
  assert.deepEqual(s.waiting(), []);
  assert.deepEqual(s.receive("p1", offer(2, 1)), []);
  assert.deepEqual(
    s.receive("p2", offer(1, 100)),
    reply("p2", { type: "accept", file: 1 }),
  );
  s.leave("p1");
  s.arrived("p2", 1);
  assert.equal(s.waiting().length, 1);
});

void test("messages that a station does not take are ignored", () => {
  const s = station();
  assert.deepEqual(s.receive("p1", offer(1)), []);
  assert.deepEqual(
    s.receive("p1", { type: "hello", version: 1, role: "station" }),
    [],
  );
  assert.deepEqual(
    s.receive("p1", { type: "hello", version: 2, role: "sender", token: ta }),
    [],
  );
  assert.deepEqual(s.receive("p1", offer(1)), []);
  s.receive("p1", hello(ta));
  s.receive("p1", hello(tb));
  s.receive("p1", offer(1));
  s.arrived("p1", 1);
  assert.equal(s.waiting()[0]?.token, ta);
  const others: Control[] = [
    { type: "accept", file: 1 },
    { type: "held", file: 1 },
    { type: "refuse", file: 1, reason: "x" },
    { type: "result", file: 1, outcome: "printed" },
    { type: "busy" },
  ];
  for (const message of others) {
    assert.deepEqual(s.receive("p1", message), []);
  }
  assert.equal(s.waiting().length, 1);
});

void test("arrival gives the held item once, and only for a file in transfer", () => {
  const s = station();
  s.receive("p1", hello(ta, "Ann"));
  s.receive("p1", offer(1));
  const item = s.arrived("p1", 1);
  assert.deepEqual(item, s.waiting()[0]);
  assert.equal(item?.file, 1);
  assert.equal(s.arrived("p1", 1), undefined);
  assert.equal(s.arrived("p1", 2), undefined);
  assert.equal(s.arrived("p9", 1), undefined);
});

void test("a broken transfer ends its file as failed and frees its bytes; a held file is not touched", () => {
  const s = station({ held: 100 });
  s.receive("p1", hello(ta));
  s.receive("p1", offer(1, 100));
  const failed = {
    type: "result",
    file: 1,
    outcome: "failed",
    reason: "broken",
  } as const;
  assert.deepEqual(s.failed("p1", 1, "broken"), reply("p1", failed));
  assert.deepEqual(s.failed("p1", 1, "broken"), []);
  assert.deepEqual(s.receive("p1", offer(1, 100)), reply("p1", failed));
  s.receive("p1", offer(2, 100));
  s.arrived("p1", 2);
  assert.deepEqual(s.failed("p1", 2, "late"), []);
  assert.deepEqual(
    s.receive("p1", offer(2, 100)),
    reply("p1", { type: "held", file: 2 }),
  );
  assert.deepEqual(s.failed("p9", 2, "unknown"), []);
});

void test("a station that starts from stored decisions answers their files from them and takes the others", () => {
  const s = new Station(defaults, [
    { token: ta, file: 1, outcome: "printed" },
    { token: ta, file: 2, outcome: "declined", reason: "No paper" },
  ]);
  s.receive("p1", hello(ta));
  assert.deepEqual(
    s.receive("p1", offer(1)),
    reply("p1", { type: "result", file: 1, outcome: "printed" }),
  );
  assert.deepEqual(
    s.receive("p1", { type: "cancel", file: 2 }),
    reply("p1", {
      type: "result",
      file: 2,
      outcome: "declined",
      reason: "No paper",
    }),
  );
  assert.deepEqual(
    s.receive("p1", offer(3)),
    reply("p1", { type: "accept", file: 3 }),
  );
  s.receive("p2", hello(tb));
  assert.deepEqual(
    s.receive("p2", offer(1)),
    reply("p2", { type: "accept", file: 1 }),
  );
});
