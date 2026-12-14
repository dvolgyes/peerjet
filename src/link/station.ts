import { chain, sha256 } from "peer-file-send/core/digest.js";
import { flow, type Received, receive } from "peer-file-send/core/transfer.js";
import { type Identity, join, type Room } from "peer-file-send/p2p/room.js";
import { type Line, wire } from "peer-file-send/p2p/wire.js";
import { type Address, address, type Form, room } from "../core/code.js";
import { kindOf, names } from "../core/kind.js";
import {
  type Control,
  control,
  type Kind,
  limits as sizes,
  type Offer,
  type Outcome,
  version,
} from "../core/protocol.js";
import {
  type Decision,
  type Item,
  type Limits,
  type Send,
  Station as Queue,
} from "../core/queue.js";
import { app, limit, type Net } from "./net.js";

/** A file that the station will not print, with the reason that its sender also gets. */
export type Blocked = {
  readonly name: string;
  readonly kind: Kind;
  readonly reason: string;
  readonly sender?: string;
};

interface Events {
  /** A file arrived whole and waits for the operator's decision. */
  readonly held: (item: Item, data: Uint8Array) => void;
  /** An offered or received file that the station refused. */
  readonly blocked: (file: Blocked) => void;
  /** A condition that the operator should see; the station stays open. */
  readonly warn: (text: string) => void;
}

export interface Options extends Net {
  /** The station key: its user ID gives the station address (ADR 0002). */
  readonly identity: Identity;
  readonly form: Form;
  readonly name?: string;
  readonly limits: Limits;
  /** The decisions that the station page stored before it reloaded. */
  readonly past?: readonly Decision[];
  readonly events: Events;
}

export interface Station {
  readonly address: Address;
  /** Ends a held file with the operator's decision; the result goes to its sender. */
  readonly decide: (
    token: string,
    file: number,
    outcome: Outcome,
    reason?: string,
  ) => void;
  readonly leave: () => Promise<void>;
}

/** The warning when a peer claims the station role: senders check the key, so it gets no files. */
export const impostor =
  "Another device in this room says that it is the station. Senders check the station key and send nothing to it.";

/**
 * Opens a print station: it greets every peer, takes senders as the queue allows, receives each accepted file into
 * memory with the peer-file-send transfer, and reports it when it is whole and its leading bytes match its offered
 * kind. The converters check the rest of the content.
 */
export async function open(o: Options): Promise<Station> {
  const queue = new Queue(o.limits, o.past);
  const at = await address(o.identity.userId, o.form);
  const peers = new Set<string>();
  const lines = new Map<string, Line>();
  let current: Room<Control> | undefined;
  const post = (sends: readonly Send[]) => {
    for (const { to, message } of sends) current?.post(message, to);
  };

  const line = (peer: string): Line | undefined => {
    const old = lines.get(peer);
    if (old !== undefined) return old;
    const link = current?.link(peer);
    if (link === undefined) return undefined;
    const made = wire(link.connection, flow);
    lines.set(peer, made);
    return made;
  };

  const drop = (peer: string) => {
    lines.get(peer)?.end();
    lines.delete(peer);
  };

  const block = (peer: string, offer: Offer, reason: string) => {
    const sender = queue.who(peer);
    o.events.blocked({
      name: offer.name,
      kind: offer.kind,
      reason,
      ...(sender === undefined ? {} : { sender }),
    });
  };

  const settle = (
    peer: string,
    offer: Offer,
    data: Uint8Array,
    got: Received,
  ) => {
    if (got.type === "done" && got.complete && kindOf(data) !== offer.kind) {
      const reason = `The file is not a ${names[offer.kind]} file`;
      block(peer, offer, reason);
      post(queue.failed(peer, offer.file, reason));
      return;
    }
    if (got.type === "done" && got.complete) {
      const item = queue.arrived(peer, offer.file);
      if (item !== undefined) o.events.held(item, data);
      return;
    }
    if (got.type !== "done") drop(peer);
    post(
      queue.failed(
        peer,
        offer.file,
        got.type === "failed"
          ? got.reason.slice(0, sizes.reason)
          : "The file did not arrive whole",
      ),
    );
  };

  const take = async (
    peer: string,
    offer: Offer,
    accept: readonly Send[],
  ): Promise<void> => {
    const l = line(peer);
    if (l === undefined || !(await l.open)) {
      drop(peer);
      post(queue.failed(peer, offer.file, "The sender left"));
      return;
    }
    const data = new Uint8Array(offer.bytes);
    let stored = 0;
    const sink = {
      write: (part: Uint8Array) => {
        if (stored + part.length > data.length)
          return Promise.resolve({ error: "more bytes than offered" });
        data.set(part, stored);
        stored += part.length;
        return Promise.resolve(undefined);
      },
    };
    const got = receive(l, { sink, bytes: offer.bytes, chain: chain(sha256) });
    post(accept);
    settle(peer, offer, data, await got);
  };

  current = await join<Control>({
    id: await room(at),
    app,
    relays: o.relays,
    stun: o.stun,
    ...(o.polyfill ? { polyfill: o.polyfill } : {}),
    limit,
    identity: o.identity,
    events: {
      join: (peer) => {
        peers.add(peer);
        current?.hold();
        const hello: Control = {
          type: "hello",
          version,
          role: "station",
          ...(o.name === undefined ? {} : { name: o.name }),
        };
        current?.post(hello, peer);
      },
      leave: (peer) => {
        peers.delete(peer);
        queue.leave(peer);
        drop(peer);
        if (peers.size === 0) current?.release();
      },
      message: (peer, data) => {
        const m = control(data);
        if (m === undefined) return;
        if (m.type === "hello" && m.role === "station") {
          o.events.warn(impostor);
          return;
        }
        const sends = queue.receive(peer, m);
        for (const { message } of sends)
          if (m.type === "offer" && message.type === "refuse")
            block(peer, m, message.reason);
        if (
          m.type === "offer" &&
          sends.some((s) => s.message.type === "accept")
        )
          void take(peer, m, sends);
        else post(sends);
      },
      problem: (text) => o.events.warn(text),
    },
  });

  return {
    address: at,
    decide: (token, file, outcome, reason) =>
      post(queue.decide(token, file, outcome, reason)),
    leave: async () => {
      for (const peer of lines.keys()) drop(peer);
      await current?.leave();
    },
  };
}
