import {
  type Control,
  type Kind,
  type Offer,
  type Outcome,
  version,
} from "./protocol.js";
import { names } from "./kind.js";

/** Station limits (`PLAN.md`); `bytes` and `held` count file bytes. */
export type Limits = {
  /** Senders connected at the same time. */
  readonly senders: number;
  /** Files of one sender that are received or waiting for the operator. */
  readonly files: number;
  /** Largest file of each kind. */
  readonly bytes: Readonly<Record<Kind, number>>;
  /** All files that are received or waiting, together. */
  readonly held: number;
  /** Files that one sender may offer in the life of the station, results included. */
  readonly records: number;
};

export const defaults: Limits = {
  senders: 8,
  files: 20,
  bytes: { pdf: 256_000_000, jpeg: 64_000_000, png: 64_000_000 },
  held: 512_000_000,
  records: 500,
};

export type Send = { readonly to: string; readonly message: Control };

/** A received file that waits for the operator. */
export type Item = {
  readonly token: string;
  readonly file: number;
  readonly name: string;
  readonly bytes: number;
  readonly kind: Kind;
  readonly sender?: string;
  readonly note?: string;
};

/** An operator's decision that the station page stored, so that the queue answers its file after a reload. */
export type Decision = {
  readonly token: string;
  readonly file: number;
  readonly outcome: Outcome;
  readonly reason?: string;
};

type Entry =
  | { readonly state: "receiving" | "held"; readonly item: Item }
  | {
      readonly state: "done";
      readonly outcome: Outcome;
      readonly reason?: string;
    };

function mb(n: number): string {
  return `${Math.floor(n / 1_000_000)} MB`;
}

type Sender = {
  readonly files: Map<number, Entry>;
  name?: string;
};

/**
 * The station state machine, with no I/O: each method changes the state and returns the messages to send.
 * A sender is known by the token of its `hello`, so its record survives a reconnect; the station answers a file it
 * already has from that record and never accepts it twice, and declines a cancelled file it does not know without
 * recording it. A transfer that a disconnect breaks starts again from zero. A queue that starts from stored decisions
 * answers their files as if it had decided them.
 */
export class Station {
  readonly #limits: Limits;
  readonly #peers = new Map<string, string>();
  readonly #senders = new Map<string, Sender>();
  #reserved = 0;

  constructor(limits: Limits, past: readonly Decision[] = []) {
    this.#limits = limits;
    for (const { token, file, outcome, reason } of past)
      this.#sender(token).files.set(file, {
        state: "done",
        outcome,
        ...(reason === undefined ? {} : { reason }),
      });
  }

  /** Handles one validated control message from a peer. */
  receive(peer: string, message: Control): Send[] {
    if (message.type === "hello") {
      return message.role === "sender" && message.version === version
        ? this.#greet(peer, message.token, message.name)
        : [];
    }
    const token = this.#peers.get(peer);
    if (token === undefined) return [];
    switch (message.type) {
      case "offer":
        return this.#offer(peer, token, message);
      case "cancel":
        return this.#cancel(peer, token, message.file);
      default:
        return [];
    }
  }

  /** Marks a file as fully received from the peer that sends it, and returns it if it now waits for the operator. */
  arrived(peer: string, file: number): Item | undefined {
    const token = this.#peers.get(peer);
    if (token === undefined) return undefined;
    const files = this.#sender(token).files;
    const entry = files.get(file);
    if (entry?.state !== "receiving") return undefined;
    files.set(file, { state: "held", item: entry.item });
    return entry.item;
  }

  /** Ends a file whose transfer broke with a failed result; a file that arrived or has a result stays as it is. */
  failed(peer: string, file: number, reason: string): Send[] {
    const token = this.#peers.get(peer);
    if (token === undefined) return [];
    const entry = this.#sender(token).files.get(file);
    return entry?.state === "receiving"
      ? this.decide(token, file, "failed", reason)
      : [];
  }

  /** Ends a file with the operator's decision, once; the result goes to its sender if it is connected. */
  decide(
    token: string,
    file: number,
    outcome: Outcome,
    reason?: string,
  ): Send[] {
    const files = this.#senders.get(token)?.files;
    const entry = files?.get(file);
    if (files === undefined || entry === undefined || entry.state === "done")
      return [];
    this.#reserved -= entry.item.bytes;
    files.set(file, {
      state: "done",
      outcome,
      ...(reason === undefined ? {} : { reason }),
    });
    const peer = this.#peer(token);
    return peer === undefined ? [] : this.#answer(peer, file);
  }

  /** Forgets a connection; its unfinished transfer is dropped, its other files stay. */
  leave(peer: string): void {
    const token = this.#peers.get(peer);
    if (token === undefined) return;
    this.#peers.delete(peer);
    this.#drop(token);
  }

  /** The received files that wait for the operator, in arrival order per sender. */
  waiting(): Item[] {
    return [...this.#senders.values()].flatMap((s) =>
      [...s.files.values()].flatMap((e) =>
        e.state === "held" ? [e.item] : [],
      ),
    );
  }

  /** The name that the sender on `peer` gave, if any. */
  who(peer: string): string | undefined {
    const token = this.#peers.get(peer);
    return token === undefined ? undefined : this.#senders.get(token)?.name;
  }

  #greet(peer: string, token: string, name?: string): Send[] {
    if (this.#peers.has(peer)) return [];
    const old = this.#peer(token);
    if (old === undefined) {
      if (new Set(this.#peers.values()).size >= this.#limits.senders)
        return [{ to: peer, message: { type: "busy" } }];
    } else {
      this.#peers.delete(old);
      this.#drop(token);
    }
    this.#peers.set(peer, token);
    const sender = this.#sender(token);
    if (name === undefined) delete sender.name;
    else sender.name = name;
    return [];
  }

  #offer(peer: string, token: string, offer: Offer): Send[] {
    const sender = this.#sender(token);
    const entry = sender.files.get(offer.file);
    if (entry !== undefined) return this.#answer(peer, offer.file);
    const reason = this.#refusal(sender, offer.bytes, offer.kind);
    if (reason !== undefined)
      return [
        { to: peer, message: { type: "refuse", file: offer.file, reason } },
      ];
    const { file, name, bytes, kind, note } = offer;
    sender.files.set(file, {
      state: "receiving",
      item: {
        token,
        file,
        name,
        bytes,
        kind,
        ...(sender.name === undefined ? {} : { sender: sender.name }),
        ...(note === undefined ? {} : { note }),
      },
    });
    this.#reserved += bytes;
    return [{ to: peer, message: { type: "accept", file } }];
  }

  #refusal(sender: Sender, bytes: number, kind: Kind): string | undefined {
    const states = [...sender.files.values()].map((e) => e.state);
    const open = states.filter((s) => s !== "done").length;
    if (sender.files.size >= this.#limits.records)
      return "Too many files from this sender";
    if (bytes > this.#limits.bytes[kind])
      return `The ${names[kind]} is larger than ${mb(this.#limits.bytes[kind])}`;
    if (states.includes("receiving")) return "Send one file at a time";
    if (open >= this.#limits.files)
      return "Too many files from this sender wait for the operator";
    if (this.#reserved + bytes > this.#limits.held)
      return "The station is full; try again later";
    return undefined;
  }

  #cancel(peer: string, token: string, file: number): Send[] {
    const entry = this.#sender(token).files.get(file);
    if (entry === undefined)
      return [
        {
          to: peer,
          message: {
            type: "result",
            file,
            outcome: "declined",
            reason: "Cancelled by the sender",
          },
        },
      ];
    if (entry.state === "done") return this.#answer(peer, file);
    return this.decide(token, file, "declined", "Cancelled by the sender");
  }

  #answer(peer: string, file: number): Send[] {
    const token = this.#peers.get(peer);
    const entry =
      token === undefined ? undefined : this.#sender(token).files.get(file);
    switch (entry?.state) {
      case "held":
        return [{ to: peer, message: { type: "held", file } }];
      case "done": {
        const { outcome, reason } = entry;
        return [
          {
            to: peer,
            message: {
              type: "result",
              file,
              outcome,
              ...(reason === undefined ? {} : { reason }),
            },
          },
        ];
      }
      default:
        return [];
    }
  }

  #drop(token: string): void {
    const files = this.#sender(token).files;
    for (const [file, entry] of files) {
      if (entry.state !== "receiving") continue;
      this.#reserved -= entry.item.bytes;
      files.delete(file);
    }
  }

  #peer(token: string): string | undefined {
    for (const [peer, t] of this.#peers) if (t === token) return peer;
    return undefined;
  }

  #sender(token: string): Sender {
    let sender = this.#senders.get(token);
    if (sender === undefined) {
      sender = { files: new Map() };
      this.#senders.set(token, sender);
    }
    return sender;
  }
}
