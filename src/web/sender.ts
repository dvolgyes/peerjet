/**
 * The sender view: it finds the station address from a scan, a typed code or the link, connects, and sends the
 * chosen PDF, JPEG and PNG files one at a time. Each file shows its state until the station decides it.
 */

import { defaults as relays, stun } from "peer-file-send/p2p/config.js";
import { size } from "peer-file-send/web/progress.js";
import { scan } from "peer-file-send/web/scan.js";
import type { Address } from "../core/code.js";
import { type Kind, limits as sizes } from "../core/protocol.js";
import { open, type Sender } from "../link/sender.js";
import { button, byId, make } from "./dom.js";
import { parse } from "./fragment.js";
import { kindOf } from "./kind.js";

type Stage = "connect" | "scan" | "type" | "send";

/** What the sender view needs from the page. */
export interface Page {
  readonly tell: (text: string) => void;
  readonly awake: (on: boolean) => void;
}

interface Picked {
  readonly file: File;
  readonly kind: Kind;
  readonly row: HTMLLIElement;
  readonly note: HTMLElement;
}

interface Row {
  readonly row: HTMLLIElement;
  readonly note: HTMLElement;
  readonly cancel: HTMLButtonElement;
}

const labels = {
  queued: "Waiting",
  sending: "Sending",
  held: "At the station",
  refused: "Refused",
  printed: "Printed",
  declined: "Declined",
  failed: "Failed",
} as const;

const scanning = {
  starting: "Starting the camera",
  unsupported: "This browser has no camera access. Enter the code instead.",
  refused: "The camera is blocked. Allow it, or enter the code instead.",
  pointing: "Point the camera at the QR code of the station.",
  foreign: "This QR code is not a peerjet station code.",
  stopped: (reason: string) => `The scanner stopped: ${reason}`,
};

/** Runs the sender view; `at` connects at once, as a sender link does. */
export function sender(page: Page, at?: Address): void {
  const section = byId("sender");
  const state = byId("sender-state");
  const title = byId("sender-title");
  const warning = byId("sender-warning");
  const files = byId("files", HTMLUListElement);
  const pick = byId("pick", HTMLInputElement);
  const send = byId("send", HTMLButtonElement);
  const code = byId("type-code", HTMLInputElement);
  const error = byId("type-error");
  const picked: Picked[] = [];
  const rows = new Map<number, Row>();
  let session: Sender | undefined;
  let camera: AbortController | undefined;

  const stage = (name: Stage) => {
    if (name !== "scan") camera?.abort();
    section.dataset.stage = name;
    section.querySelector<HTMLElement>(`[data-for="${name}"] h1`)?.focus();
  };

  const mark = (text: string, on: "off" | "wait" | "on") => {
    state.textContent = text;
    state.dataset.state = on;
  };

  const warn = (text: string) => {
    warning.textContent = text;
    warning.hidden = false;
  };

  const count = () => {
    send.hidden = picked.length === 0;
    send.textContent =
      picked.length === 1 ? "Send 1 file" : `Send ${picked.length} files`;
  };

  const connect = async (address: Address) => {
    stage("send");
    mark("Connecting", "wait");
    session = await open({
      address,
      relays,
      stun,
      events: {
        state: (file, now, reason) => {
          const r = rows.get(file);
          if (r === undefined) return;
          r.row.dataset.state = now;
          r.note.textContent =
            reason === undefined ? labels[now] : `${labels[now]}: ${reason}`;
          r.cancel.hidden =
            now !== "queued" && now !== "sending" && now !== "held";
          if (![...rows.values()].some((x) => !x.cancel.hidden))
            page.awake(false);
        },
        station: (name) => {
          mark("Connected", "on");
          title.textContent = name ?? "Print station";
        },
        busy: () => {
          mark("Disconnected", "off");
          warn("The station takes no more senders now. Try again later.");
        },
        problem: warn,
      },
    }).catch((failure: Error) => {
      mark("Disconnected", "off");
      warn(`The connection did not start: ${failure.message}`);
      return undefined;
    });
  };

  const add = async (file: File) => {
    const row = make("li", "item");
    const note = make("small", "status");
    row.append(
      make("strong", "", file.name),
      make("small", "", size(file.size)),
      note,
    );
    files.append(row);
    const kind = kindOf(
      new Uint8Array(await file.slice(0, 1024).arrayBuffer()),
    );
    if (kind === undefined) {
      row.dataset.state = "refused";
      note.textContent = "Not sent: only PDF, JPEG and PNG files print.";
      return;
    }
    note.textContent = "Ready";
    const entry: Picked = { file, kind, row, note };
    picked.push(entry);
    row.append(
      button("Remove", () => {
        picked.splice(picked.indexOf(entry), 1);
        row.remove();
        count();
      }),
    );
    count();
  };

  const deliver = async () => {
    if (session === undefined) {
      page.tell("The page is not connected to a station.");
      return;
    }
    const batch = picked.splice(0);
    count();
    page.awake(true);
    for (const { file, kind, row, note } of batch) {
      row.querySelector("button")?.remove();
      // oxlint-disable-next-line no-await-in-loop -- one file at a time in memory, in the order the sender chose
      const data = new Uint8Array(await file.arrayBuffer());
      const n = session.add({
        name: file.name.slice(0, sizes.name),
        kind,
        data,
      });
      const own = session;
      const cancel = button("Cancel", () => own.cancel(n));
      row.append(cancel);
      rows.set(n, { row, note, cancel });
      row.dataset.state = "queued";
      note.textContent = labels.queued;
    }
  };

  const look = async (signal: AbortSignal) => {
    const found = await scan({
      video: byId("video", HTMLVideoElement),
      status: byId("scan-status"),
      parse: async (raw) => {
        const got = await parse(raw);
        return "at" in got ? got.at : undefined;
      },
      texts: scanning,
      signal,
    });
    if (found !== undefined) await connect(found);
  };

  const typed = async () => {
    const found = await parse(code.value);
    error.hidden = !("error" in found);
    if ("error" in found) error.textContent = found.error;
    else await connect(found.at);
  };

  byId("scan-start").addEventListener("click", () => {
    stage("scan");
    camera = new AbortController();
    void look(camera.signal);
  });
  for (const id of ["type-start", "scan-type"])
    byId(id).addEventListener("click", () => stage("type"));
  byId("type-back").addEventListener("click", () => stage("connect"));
  byId("type-form", HTMLFormElement).addEventListener("submit", (event) => {
    event.preventDefault();
    void typed();
  });
  byId("pick-button").addEventListener("click", () => pick.click());
  pick.addEventListener("change", () => {
    const chosen = [...(pick.files ?? [])];
    pick.value = "";
    void chosen.reduce(
      (done: Promise<void>, file) => done.then(() => add(file)),
      Promise.resolve(),
    );
  });
  send.addEventListener("click", () => void deliver());

  if (at === undefined) stage("connect");
  else void connect(at);
}
