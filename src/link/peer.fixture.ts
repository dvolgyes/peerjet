/**
 * One session peer in its own process, for the e2e tests.
 *
 * Several WebRTC peers in one Node process stall each other's connection
 * setup under load (PLAN.md, increment 05), so each peer of a test runs here.
 * Arguments: the role (`station`, `sender` or `fake`), the relays as JSON,
 * and for `sender` and `fake` the station code; `station` also takes its
 * sender limit. A sender's `add NAME SIZE [KIND]` sends random bytes after
 * the header of KIND (`pdf` by default); `forge NAME SIZE` declares random
 * bytes a PDF, `file NAME KIND PATH` sends the file at PATH, and `cancel FILE` withdraws a file. A station takes `open
 * [TOKEN FILE OUTCOME]` (with a decision that its page stored), `close` (it
 * can open again with the same key) and `decide TOKEN FILE OUTCOME`. Commands arrive as lines on stdin; events leave as lines on
 * stdout that start with `@ `. The end of stdin makes the peer leave.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Relays } from "peer-file-send/p2p/config.js";
import { backends } from "peer-file-send/cli/backend.js";
import { createIdentity, join } from "peer-file-send/p2p/room.js";
import { address, type Address, room } from "../core/code.js";
import {
  type Control,
  type Kind,
  kinds,
  type Outcome,
  version,
} from "../core/protocol.js";
import { type Decision, defaults } from "../core/queue.js";
import { app, limit } from "./net.js";
import { open as sender } from "./sender.js";
import { open as station } from "./station.js";

type Run = (words: string[]) => void;

const outcomes: readonly Outcome[] = ["printed", "declined", "failed"];
const headers: Readonly<Record<Kind, Uint8Array>> = {
  pdf: new TextEncoder().encode("%PDF-"),
  jpeg: new Uint8Array([0xff, 0xd8, 0xff]),
  png: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};
const [role = "", net = "{}", arg = ""] = process.argv.slice(2);
const relays: Relays = JSON.parse(net);
const polyfill = await backends["webrtc-node"]();
const base = { relays, stun: [], polyfill };

function emit(...words: (string | number)[]): void {
  process.stdout.write(`@ ${words.join(" ")}\n`);
}

async function idle(): Promise<void> {}

function hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function code(id: string): Address {
  return { kind: "code", id };
}

async function desk(senders: number, run: Run[]): Promise<() => Promise<void>> {
  const identity = await createIdentity();
  const at = await address(identity.userId, 128);
  emit("address", at.kind === "code" ? at.id : at.words.join("-"));
  let leave = idle;
  const open = async (past: Decision[]): Promise<void> => {
    const s = await station({
      past,
      ...base,
      identity,
      form: 128,
      name: "Desk",
      limits: { ...defaults, senders },
      events: {
        held: (item, data) => emit("held", item.token, item.file, hex(data)),
        warn: (text) => emit("warn", text),
        blocked: (b) => emit("blocked", b.name, b.reason),
      },
    });
    leave = s.leave;
    run.push(([verb, token = "", file = "", word]) => {
      const outcome = outcomes.find((o) => o === word);
      if (verb === "decide" && outcome !== undefined)
        s.decide(token, Number(file), outcome, "x");
    });
  };
  run.push(([verb, token = "", file = "", word]) => {
    const outcome = outcomes.find((o) => o === word);
    if (verb === "open")
      void open(
        outcome === undefined ? [] : [{ token, file: Number(file), outcome }],
      );
    if (verb === "close") void leave().then(() => emit("closed"));
  });
  return () => leave();
}

async function client(id: string, run: Run[]): Promise<() => Promise<void>> {
  const s = await sender({
    ...base,
    address: code(id),
    events: {
      state: (file, state, reason) =>
        emit("state", file, state, ...(reason === undefined ? [] : [reason])),
      station: (name) => emit("station", name ?? "-"),
      busy: () => emit("busy"),
      problem: (text) => emit("problem", text),
    },
  });
  emit("token", s.token);
  run.push(([verb, name = "", size = "0", word = "pdf"]) => {
    if (verb === "cancel") s.cancel(Number(name));
    const real = kinds.find((k) => k === size);
    if (verb === "file" && real !== undefined)
      void readFile(word).then((data) =>
        emit("added", s.add({ name, kind: real, data }), hex(data)),
      );
    const kind = kinds.find((k) => k === word);
    if ((verb !== "add" && verb !== "forge") || kind === undefined) return;
    const data = new Uint8Array(randomBytes(Number(size)));
    if (verb === "add") data.set(headers[kind]);
    emit("added", s.add({ name, kind, data }), hex(data));
  });
  return () => s.leave();
}

async function fake(id: string): Promise<() => Promise<void>> {
  const r = await join<Control>({
    ...base,
    id: await room(code(id)),
    app,
    limit,
    identity: await createIdentity(),
    events: {
      join: (peer) => {
        emit("join", peer);
        r.post({ type: "hello", version, role: "station" }, peer);
      },
      leave: () => {},
      message: (peer, data) => emit("message", peer, JSON.stringify(data)),
      problem: () => {},
    },
  });
  r.hold();
  return () => r.leave();
}

const run: Run[] = [];
const leave =
  role === "station"
    ? await desk(Number(arg), run)
    : role === "sender"
      ? await client(arg, run)
      : await fake(arg);
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const words = line.split(" ");
  for (const f of run.slice()) f(words);
});
lines.on("close", () => {
  void leave().finally(() => process.exit(0));
});
emit("ready");
