/**
 * The sender view: it finds the station address from a scan, or takes it from the home view or the link, connects,
 * and sends the chosen PDF, JPEG and PNG files one at a time. Each file shows its state until the station decides it.
 */

import { defaults as relays, stun } from "peer-file-send/p2p/config.js";
import { size } from "peer-file-send/web/progress.js";
import { scan } from "peer-file-send/web/scan.js";
import type { Address } from "../core/code.js";
import { type Kind, limits as sizes } from "../core/protocol.js";
import { open, type Sender } from "../link/sender.js";
import { button, byId, make } from "./dom.js";
import { parse } from "./fragment.js";
import { kindOf } from "../core/kind.js";

type Stage = "scan" | "send";

/** What the sender view needs from the page; `back` returns to the typed entry, with the reason when a scan failed. */
export interface Page {
  readonly tell: (text: string) => void;
  readonly awake: (on: boolean) => void;
  readonly back: (reason?: string) => void;
}

/** The sender view's ways in. */
export interface Sending {
  readonly scan: () => void;
  readonly connect: (at: Address) => void;
}

interface Picked {
  readonly file: File;
  readonly kind: Kind;
  readonly row: HTMLLIElement;
  readonly note: HTMLElement;
  readonly message: HTMLInputElement;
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
  unsupported: "Camera unavailable. Enter the station words or code instead.",
  refused:
    "The camera is blocked. Allow it, or enter the station words or code instead.",
  pointing: "Point the camera at the QR code of the station.",
  foreign: "This QR code is not a peerjet station code.",
  stopped: (reason: string) => `The scanner stopped: ${reason}`,
};

/** Sets up the sender view once; it shows nothing until a way in is used. */
export function sender(page: Page): Sending {
  const section = byId("sender");
  const state = byId("sender-state");
  const title = byId("sender-title");
  const warning = byId("sender-warning");
  const files = byId("files", HTMLUListElement);
  const pick = byId("pick", HTMLInputElement);
  const send = byId("send", HTMLButtonElement);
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
    const message = make("input", "message");
    message.type = "text";
    message.maxLength = sizes.note;
    message.placeholder = "Message (optional)";
    message.setAttribute("aria-label", "Message for the station");
    row.append(message);
    const entry: Picked = { file, kind, row, note, message };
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
    for (const { file, kind, row, note, message } of batch) {
      row.querySelector("button")?.remove();
      const said = message.value.trim().slice(0, sizes.note);
      if (said === "") message.remove();
      else message.replaceWith(make("small", "said", said));
      // oxlint-disable-next-line no-await-in-loop -- one file at a time in memory, in the order the sender chose
      const data = new Uint8Array(await file.arrayBuffer());
      const n = session.add({
        name: file.name.slice(0, sizes.name),
        kind,
        data,
        ...(said === "" ? {} : { note: said }),
      });
      const own = session;
      const cancel = button("Cancel", () => own.cancel(n));
      row.append(cancel);
      rows.set(n, { row, note, cancel });
      row.dataset.state = "queued";
      note.textContent = labels.queued;
    }
  };

  const status = byId("scan-status");
  const look = async (signal: AbortSignal) => {
    const found = await scan({
      video: byId("video", HTMLVideoElement),
      status,
      parse: async (raw) => {
        const got = await parse(raw);
        return "at" in got ? got.at : undefined;
      },
      texts: scanning,
      signal,
    });
    if (found !== undefined) await connect(found);
    else if (!signal.aborted) {
      camera?.abort();
      page.back(status.textContent ?? undefined);
    }
  };

  byId("scan-type").addEventListener("click", () => {
    camera?.abort();
    page.back();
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

  return {
    scan: () => {
      stage("scan");
      camera = new AbortController();
      void look(camera.signal);
    },
    connect: (at) => void connect(at),
  };
}
