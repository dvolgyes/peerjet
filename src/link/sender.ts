import { chain, sha256 } from "peer-file-send/core/digest.js";
import { flow, send } from "peer-file-send/core/transfer.js";
import { join, type Room } from "peer-file-send/p2p/room.js";
import { type Line, wire } from "peer-file-send/p2p/wire.js";
import { type Address, matches, room } from "../core/code.js";
import {
  type Control,
  control,
  type Kind,
  type Outcome,
  token as newToken,
  version,
} from "../core/protocol.js";
import { app, limit, type Net } from "./net.js";

/** Where a file is: final states are the outcomes and `refused`. */
type State = "queued" | "sending" | "held" | "refused" | Outcome;

interface Events {
  readonly state: (file: number, state: State, reason?: string) => void;
  /** The station greeted this sender. */
  readonly station: (name?: string) => void;
  /** The station has all the senders it takes; the session has ended. */
  readonly busy: () => void;
  /** A condition that the user should see. */
  readonly problem: (text: string) => void;
}

export interface Options extends Net {
  readonly address: Address;
  /** The token of an earlier session, so the station answers its files from its record. */
  readonly token?: string;
  readonly name?: string;
  readonly events: Events;
}

interface File {
  readonly name: string;
  readonly kind: Kind;
  readonly data: Uint8Array<ArrayBuffer>;
  readonly note?: string;
}

export interface Sender {
  readonly token: string;
  /** Queues a file and returns its number. */
  readonly add: (file: File) => number;
  /** Withdraws a file that has no result yet. */
  readonly cancel: (file: number) => void;
  readonly leave: () => Promise<void>;
}

interface Entry extends File {
  state: State;
  offered: boolean;
  cancelled: boolean;
  /** Its bytes are on the way, so a result waits until the send ends. */
  moving: boolean;
  /** Some of its bytes went out, so the station may have it: only the station can decline it. */
  sent: boolean;
  /** It is held, but the station may have restarted since: offer it again. */
  stale: boolean;
  result?: { readonly outcome: Outcome; readonly reason?: string };
}

/** The warning when two peers hold the station key: the sender cannot tell which one prints. */
const twins =
  "Two devices in this room hold the station key. Nothing was sent; ask the station operator.";

function final(state: State): boolean {
  return state !== "queued" && state !== "sending" && state !== "held";
}

/**
 * Opens a sender session to the station at `address`. Only the peer whose verified user ID gives that address is the
 * station; the session sends nothing to any other peer. Files go one at a time, each after the station accepts it.
 * After each greeting the sender offers its held files again, one at a time, and sends a file again if the station
 * restarted and lost it.
 */
export async function open(o: Options): Promise<Sender> {
  const token = o.token ?? newToken();
  const files = new Map<number, Entry>();
  let next = 1;
  let station: string | undefined;
  let line: Line | undefined;
  let ended = false;
  let current: Room<Control> | undefined;
  const checks = new Map<string, Promise<boolean>>();

  const set = (file: number, e: Entry, state: State, reason?: string) => {
    e.state = state;
    o.events.state(file, state, reason);
  };

  const post = (message: Control) => {
    if (station !== undefined) current?.post(message, station);
  };

  const offer = (file: number, e: Entry) => {
    e.offered = true;
    post({
      type: "offer",
      file,
      name: e.name,
      bytes: e.data.length,
      kind: e.kind,
      ...(e.note === undefined ? {} : { note: e.note }),
    });
  };

  const pump = () => {
    if (station === undefined || ended) return;
    const live = [...files.values()].some(
      (e) => e.state === "sending" || e.offered,
    );
    if (live) return;
    const first = [...files].find(
      ([, e]) =>
        !e.cancelled &&
        (e.state === "queued" || (e.state === "held" && e.stale)),
    );
    if (first !== undefined) offer(...first);
  };

  const conclude = (file: number, e: Entry) => {
    if (e.result === undefined) return;
    set(file, e, e.result.outcome, e.result.reason);
    pump();
  };

  const transfer = async (file: number, e: Entry) => {
    const link = station === undefined ? undefined : current?.link(station);
    if (link === undefined) return;
    line ??= wire(link.connection, flow);
    const own = line;
    set(file, e, "sending");
    e.moving = true;
    e.sent = true;
    const source = {
      read: (offset: number, length: number) =>
        Promise.resolve(e.data.subarray(offset, offset + length)),
    };
    const sent = (await own.open)
      ? await send(own, { source, bytes: e.data.length, chain: chain(sha256) })
      : undefined;
    e.moving = false;
    if (sent?.type !== "done") {
      own.end();
      if (line === own) line = undefined;
    }
    if (e.result !== undefined) return conclude(file, e);
    if (sent?.type === "done" && sent.complete) {
      set(file, e, "held");
      pump();
    }
  };

  const message = (m: Control) => {
    if (m.type === "hello") {
      if (m.role === "station") o.events.station(m.name);
      return;
    }
    if (m.type === "busy") {
      ended = true;
      o.events.busy();
      void current?.leave();
      return;
    }
    if (!("file" in m)) return;
    const e = files.get(m.file);
    if (e === undefined || final(e.state)) return;
    e.offered = false;
    if (m.type === "accept" && (e.state === "queued" || e.state === "held")) {
      e.stale = false;
      void transfer(m.file, e);
      return;
    }
    if (m.type === "held") {
      e.stale = false;
      if (e.state === "queued") set(m.file, e, "held");
      pump();
      return;
    }
    if (m.type === "refuse") {
      set(m.file, e, "refused", m.reason);
      pump();
      return;
    }
    if (m.type === "result") {
      e.result = {
        outcome: m.outcome,
        ...(m.reason === undefined ? {} : { reason: m.reason }),
      };
      if (!e.moving) conclude(m.file, e);
    }
  };

  const greet = () => {
    post({
      type: "hello",
      version,
      role: "sender",
      token,
      ...(o.name === undefined ? {} : { name: o.name }),
    });
    for (const [file, e] of files) {
      if (final(e.state)) continue;
      if (e.cancelled) post({ type: "cancel", file });
      else if (e.state === "held") e.stale = true;
    }
    pump();
  };

  const adopt = (peer: string, check: Promise<boolean>, own: boolean) => {
    if (!own || ended || checks.get(peer) !== check) return;
    if (station !== undefined && station !== peer) {
      ended = true;
      station = undefined;
      o.events.problem(twins);
      void current?.leave();
      return;
    }
    station = peer;
    current?.hold();
    greet();
  };

  const deliver = (peer: string, check: Promise<boolean>, data: unknown) => {
    if (peer !== station || checks.get(peer) !== check) return;
    const m = control(data);
    if (m !== undefined) message(m);
  };

  current = await join<Control>({
    id: await room(o.address),
    app,
    relays: o.relays,
    stun: o.stun,
    ...(o.polyfill ? { polyfill: o.polyfill } : {}),
    limit,
    events: {
      join: (peer, user) => {
        const check = matches(o.address, user);
        checks.set(peer, check);
        void check.then((own) => adopt(peer, check, own));
      },
      leave: (peer) => {
        checks.delete(peer);
        if (peer !== station) return;
        station = undefined;
        line?.end();
        line = undefined;
        for (const [file, e] of files) {
          e.offered = false;
          if (e.state === "sending" && e.result === undefined)
            set(file, e, "queued");
        }
        current?.release();
      },
      message: (peer, data) => {
        const check = checks.get(peer);
        void check?.then(() => deliver(peer, check, data));
      },
      problem: (text) => o.events.problem(text),
    },
  });

  return {
    token,
    add: (file) => {
      const n = next++;
      files.set(n, {
        ...file,
        state: "queued",
        offered: false,
        cancelled: false,
        moving: false,
        sent: false,
        stale: false,
      });
      o.events.state(n, "queued");
      pump();
      return n;
    },
    cancel: (file) => {
      const e = files.get(file);
      if (e === undefined || final(e.state) || e.cancelled) return;
      e.cancelled = true;
      if (e.state === "queued" && !e.offered && !e.sent)
        set(file, e, "declined", "Cancelled by the sender");
      else post({ type: "cancel", file });
    },
    leave: async () => {
      ended = true;
      line?.end();
      await current?.leave();
    },
  };
}
