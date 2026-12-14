/**
 * The CLI print station: it opens the same station session as the page, converts each received file in a worker, and
 * prints it with `lp` at once, with no operator. Files print one at a time, and at most `perMinute` files in a minute;
 * the station declines the others. Peer text reaches the terminal only through `shown`.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shown } from "peer-file-send/core/text.js";
import type { Identity } from "peer-file-send/p2p/room.js";
import { defaults as job, type Media } from "../convert/settings.js";
import { limits as pages } from "../convert/types.js";
import { type Address, type Form } from "../core/code.js";
import { limits as sizes, type Outcome } from "../core/protocol.js";
import { defaults as limits, type Item } from "../core/queue.js";
import type { Net } from "../link/net.js";
import { open, type Station } from "../link/station.js";
import type { Log } from "../log.js";
import { convert } from "./convert.js";
import { print } from "./lp.js";
import { Pace } from "./pace.js";

const timeout = 120_000;

export interface Options extends Net {
  readonly identity: Identity;
  readonly form: Form;
  readonly name: string;
  readonly printer: string;
  readonly media: Media;
  readonly perMinute: number;
  readonly log: Log;
  readonly env?: NodeJS.ProcessEnv;
}

export interface Desk {
  readonly address: Address;
  /** Lets the print that runs finish, fails the files that wait, and leaves the room. */
  readonly stop: () => Promise<void>;
}

function about(item: Item): string {
  const from =
    item.sender === undefined
      ? ""
      : ` from ${shown(item.sender, sizes.label)} (not verified)`;
  return `${shown(item.name, 100)}${from}`;
}

/** Opens the station and prints every file that arrives. */
export async function serve(o: Options): Promise<Desk> {
  const dir = await mkdtemp(join(tmpdir(), "peerjet-"));
  const pace = new Pace(o.perMinute);
  const many = `${o.perMinute} ${o.perMinute === 1 ? "file" : "files"}`;
  let line = Promise.resolve();
  let stopping = false;
  let jobs = 0;
  let ready: Promise<Station> | undefined;

  const decide = (
    s: Station,
    item: Item,
    outcome: Outcome,
    reason?: string,
  ) => {
    s.decide(item.token, item.file, outcome, reason?.slice(0, sizes.reason));
    const text = `${outcome} ${about(item)}${reason === undefined ? "" : `: ${shown(reason, sizes.reason)}`}`;
    if (outcome === "printed") o.log.info(text);
    else o.log.warn(text);
  };

  const handle = async (item: Item, data: Uint8Array) => {
    const s = await ready;
    if (s === undefined) return;
    if (stopping) return decide(s, item, "failed", "The station closed");
    const reply = await convert(
      {
        kind: item.kind,
        data: new Uint8Array(data),
        settings: { ...job, media: o.media },
        limits: pages,
      },
      timeout,
    );
    if (reply.kind === "error") return decide(s, item, "failed", reply.message);
    jobs += 1;
    const file = join(dir, `${jobs}.pdf`);
    await writeFile(file, reply.pdf, { mode: 0o600 });
    const done = await print(
      { printer: o.printer, file, title: shown(item.name, 100) },
      o.env,
    ).finally(() => rm(file, { force: true }));
    if (done.ok) decide(s, item, "printed");
    else
      decide(s, item, "failed", `The printer refused the file: ${done.error}`);
  };

  ready = open({
    relays: o.relays,
    stun: o.stun,
    ...(o.polyfill ? { polyfill: o.polyfill } : {}),
    identity: o.identity,
    form: o.form,
    name: o.name,
    limits,
    events: {
      held: (item, data) => {
        o.log.info(`received ${about(item)}`);
        if (item.note !== undefined)
          o.log.info(`note: ${shown(item.note, sizes.note)}`);
        if (!pace.take(Date.now())) {
          void ready?.then((s) =>
            decide(
              s,
              item,
              "declined",
              `The station prints at most ${many} per minute; send it again later.`,
            ),
          );
          return;
        }
        line = line.then(() =>
          handle(item, data).catch(async (error: unknown) => {
            const s = await ready;
            if (s !== undefined)
              decide(s, item, "failed", "The station could not print the file");
            o.log.warn(error instanceof Error ? error.message : String(error));
          }),
        );
      },
      blocked: (b) =>
        o.log.warn(
          `refused ${shown(b.name, 100)}${b.sender === undefined ? "" : ` from ${shown(b.sender, sizes.label)} (not verified)`}: ${shown(b.reason, sizes.reason)}`,
        ),
      warn: (text) => o.log.warn(shown(text, 500)),
    },
  });
  const s = await ready.catch(async (error: unknown) => {
    await rm(dir, { recursive: true, force: true });
    throw error;
  });

  return {
    address: s.address,
    stop: async () => {
      stopping = true;
      await line;
      await s.leave();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
