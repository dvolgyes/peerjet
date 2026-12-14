/**
 * The station view: it opens a print station session, shows its code, converts each held file in a worker, and
 * prints it through the browser (ADR 0001). The page shows an image only after its conversion checked it. The operator decides each file; the decision goes to its sender.
 * The tab keeps the decisions and the hashes of started prints for an hour (`core/past.ts`): a reloaded station
 * answers its senders from them, and the page warns before it prints the same file again.
 */

import { defaults as relays, stun } from "peer-file-send/p2p/config.js";
import {
  createIdentity,
  exportIdentity,
  type Identity,
} from "peer-file-send/p2p/room.js";
import type { Store } from "peer-file-send/web/prefs.js";
import { size } from "peer-file-send/web/progress.js";
import { draw } from "peer-file-send/web/draw.js";
import { a4, defaults as job } from "../convert/settings.js";
import type { Address, Form } from "../core/code.js";
import {
  add,
  decisions,
  digest,
  type Mark,
  parse,
  printed,
} from "../core/past.js";
import { limits as sizes, type Outcome } from "../core/protocol.js";
import { defaults as limits, type Item } from "../core/queue.js";
import { names } from "../core/kind.js";
import { type Blocked, open, type Station } from "../link/station.js";
import { convert, limits as pages } from "./convert.js";
import { button, byId, make } from "./dom.js";
import { kept, value } from "./fragment.js";
import { Sheet } from "./print.js";

/** What the station view needs from the page. */
export interface Page {
  readonly store: Store | undefined;
  /** Storage that ends with the tab. */
  readonly session: Store | undefined;
  readonly tell: (text: string) => void;
  readonly awake: (on: boolean) => void;
}

interface Entry {
  readonly item: Item;
  readonly session: Station;
  readonly row: HTMLLIElement;
  readonly status: HTMLElement;
  readonly actions: HTMLElement;
  readonly thumb?: string;
  readonly mark: HTMLElement;
  data: Uint8Array<ArrayBuffer> | undefined;
  hash?: string;
  sheet?: Sheet;
  done: boolean;
}

const timeout = 120_000;

/** Refused files that the queue keeps on screen; older ones leave it. */
const shown = 20;

const labels: Readonly<Record<Outcome, string>> = {
  printed: "Printed",
  declined: "Declined",
  failed: "Failed",
};

/** The sender link of an address: the send page with the code in its fragment. */
function link(at: Address): string {
  return new URL(`../../send/#${value(at)}`, import.meta.url).href;
}

/** Runs the station view with `identity` until the page closes. */
export async function station(
  page: Page,
  identity: Identity,
  form: Form,
  keep: boolean,
): Promise<void> {
  const state = byId("station-state");
  const name = byId("station-name", HTMLInputElement);
  const words = byId("station-words", HTMLOListElement);
  const code = byId("station-code");
  const warning = byId("station-warning");
  const queue = byId("queue", HTMLUListElement);
  const empty = byId("queue-empty");
  const keepOn = byId("keep-on", HTMLInputElement);
  const keepBox = byId("keep-key-box");
  const key = byId("keep-key", HTMLInputElement);
  const toggles = [
    ...document.querySelectorAll<HTMLButtonElement>("#station [data-form]"),
  ];
  const entries: Entry[] = [];
  let session: Station | undefined;
  let at: Address | undefined;
  let line: Promise<void> = Promise.resolve();
  let marks = parse(page.session?.get("marks") ?? null, Date.now());
  const save = (next: Mark[]) => {
    marks = next;
    if (next.length === 0) page.session?.remove("marks");
    else page.session?.set("marks", JSON.stringify(next));
  };
  const note = (e: Entry, part: Omit<Mark, "at" | "token" | "file">) =>
    save(
      add(
        marks,
        { token: e.item.token, file: e.item.file, ...part },
        Date.now(),
      ),
    );
  setInterval(() => save(parse(JSON.stringify(marks), Date.now())), 60_000);

  name.value = page.store?.get("name") ?? name.value;
  keepOn.checked = keep;

  const busy = () => entries.some((e) => !e.done);

  const fragment = () => {
    keepBox.hidden = !keepOn.checked;
    key.value = keepOn.checked ? exportIdentity(identity) : "";
    history.replaceState(
      null,
      "",
      keepOn.checked && at !== undefined
        ? kept(at)
        : `${location.pathname}${location.search}`,
    );
  };

  const show = (address: Address) => {
    at = address;
    draw(byId("station-qr", SVGSVGElement), link(address));
    words.replaceChildren(
      ...(address.kind === "words"
        ? address.words.map((word) => make("li", "", word))
        : []),
    );
    words.hidden = address.kind !== "words";
    code.hidden = address.kind !== "code";
    code.textContent = address.kind === "code" ? address.id : "";
    for (const toggle of toggles)
      toggle.setAttribute(
        "aria-checked",
        String(toggle.dataset.form === String(form)),
      );
    fragment();
  };

  const finish = (e: Entry, outcome: Outcome, reason?: string) => {
    if (e.done) return;
    e.done = true;
    note(e, { outcome, ...(reason === undefined ? {} : { reason }) });
    e.session.decide(e.item.token, e.item.file, outcome, reason);
    e.sheet?.close();
    if (e.thumb !== undefined) URL.revokeObjectURL(e.thumb);
    e.data = undefined;
    e.row.dataset.outcome = outcome;
    e.status.textContent =
      reason === undefined ? labels[outcome] : `${labels[outcome]}: ${reason}`;
    e.actions.replaceChildren();
  };

  const decline = (e: Entry) => button("Decline", () => finish(e, "declined"));

  const print = (e: Entry, sheet: Sheet) => {
    if (e.hash !== undefined) note(e, { hash: e.hash });
    if (!sheet.print())
      page.tell(
        "The browser did not open the print dialog. Print from the new tab.",
      );
    e.status.textContent = "Did it print?";
    e.actions.replaceChildren(
      decline(e),
      button("Print again", () => print(e, sheet)),
      button("Printed", () => finish(e, "printed"), "primary"),
    );
  };

  const check = async (e: Entry) => {
    const data = e.data;
    if (e.done || data === undefined) return;
    e.hash = await digest(data);
    const since = printed(marks, e.hash, Date.now());
    if (since === undefined) return;
    const time = new Date(since).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
    e.status.before(
      make(
        "p",
        "warning",
        `A print of this file started here at ${time}. Check the printer before you print it again.`,
      ),
    );
  };

  const prepare = async (e: Entry) => {
    const data = e.data;
    if (e.done || data === undefined) return;
    e.data = undefined;
    e.status.textContent = "Converting";
    const reply = await convert(
      {
        kind: e.item.kind,
        data,
        settings: { ...job, media: a4 },
        limits: pages,
      },
      timeout,
    );
    if (e.done) return;
    if (reply.kind === "error") {
      finish(e, "failed", reply.message.slice(0, sizes.reason));
      return;
    }
    if (e.thumb !== undefined) {
      const img = make("img", "thumb");
      img.src = e.thumb;
      img.alt = "";
      e.mark.replaceWith(img);
    }
    const sheet = new Sheet(reply.pdf, e.item.name);
    e.sheet = sheet;
    e.status.textContent = `${reply.pages} ${reply.pages === 1 ? "page" : "pages"}, ready to print`;
    e.actions.replaceChildren(
      decline(e),
      button("Preview", () => sheet.open()),
      button("Print", () => print(e, sheet), "primary"),
    );
  };

  const refused: HTMLLIElement[] = [];
  const blocked = (b: Blocked) => {
    const row = make("li", "item");
    row.dataset.outcome = "failed";
    const text = make("div", "text");
    text.append(
      make("strong", "", b.name),
      ...(b.sender === undefined
        ? []
        : [make("small", "", `from ${b.sender} (not verified)`)]),
      make("small", "status", `Not printed: ${b.reason}`),
    );
    row.append(make("span", "thumb", names[b.kind]), text);
    queue.prepend(row);
    empty.hidden = true;
    refused.push(row);
    if (refused.length > shown) refused.shift()?.remove();
  };

  const held = (from: Station, item: Item, data: Uint8Array) => {
    const row = make("li", "item");
    const thumb =
      item.kind === "pdf"
        ? undefined
        : URL.createObjectURL(
            new Blob([new Uint8Array(data)], { type: `image/${item.kind}` }),
          );
    const mark = make("span", "thumb", names[item.kind]);
    row.append(mark);
    const text = make("div", "text");
    const who =
      item.sender === undefined ? "" : ` · from ${item.sender} (not verified)`;
    const status = make("small", "status", "Waiting");
    text.append(
      make("strong", "", item.name),
      make("small", "", `${size(item.bytes)}${who}`),
      ...(item.note === undefined ? [] : [make("p", "note", item.note)]),
      status,
    );
    const actions = make("div", "actions");
    row.append(text, actions);
    const e: Entry = {
      item,
      session: from,
      row,
      status,
      actions,
      ...(thumb === undefined ? {} : { thumb }),
      mark,
      data: new Uint8Array(data),
      done: false,
    };
    actions.append(decline(e));
    entries.push(e);
    queue.prepend(row);
    empty.hidden = true;
    line = line.then(() => check(e)).then(() => prepare(e));
  };

  const start = async () => {
    state.dataset.state = "off";
    state.textContent = "Starting";
    warning.hidden = true;
    const label = name.value.trim().slice(0, sizes.label);
    let mine: Station | undefined;
    const opened = await open({
      identity,
      form,
      ...(label === "" ? {} : { name: label }),
      limits,
      past: decisions(marks),
      relays,
      stun,
      events: {
        held: (item, data) => {
          if (mine !== undefined) held(mine, item, data);
        },
        blocked,
        warn: (text) => {
          warning.textContent = text;
          warning.hidden = false;
        },
      },
    }).catch((error: Error) => {
      state.textContent = "Stopped";
      warning.textContent = `The station did not open: ${error.message}`;
      warning.hidden = false;
      return undefined;
    });
    if (opened === undefined) return;
    mine = opened;
    session = opened;
    show(opened.address);
    state.dataset.state = "on";
    state.textContent = "Listening";
    page.awake(true);
  };

  const restart = async (change: () => Promise<void> | void) => {
    if (busy()) {
      page.tell("Decide every file in the queue first.");
      return false;
    }
    const old = session;
    session = undefined;
    await old?.leave();
    await change();
    await start();
    return true;
  };

  for (const toggle of toggles)
    toggle.addEventListener("click", () => {
      const next: Form = toggle.dataset.form === "words" ? "words" : 128;
      if (next === form) return;
      void restart(() => {
        form = next;
      });
    });
  name.addEventListener("change", () => {
    const label = name.value.trim().slice(0, sizes.label);
    if (label === "") page.store?.remove("name");
    else page.store?.set("name", label);
    void restart(() => {});
  });
  keepOn.addEventListener("change", fragment);
  byId("copy-key").addEventListener("click", () => {
    void navigator.clipboard
      .writeText(exportIdentity(identity))
      .then(() => page.tell("The key is copied."));
  });
  byId("new-code").addEventListener("click", () => {
    void restart(async () => {
      identity = await createIdentity();
    });
  });
  byId("copy-code").addEventListener("click", () => {
    if (at === undefined) return;
    void navigator.clipboard
      .writeText(at.kind === "words" ? at.words.join(" ") : at.id)
      .then(() => page.tell("The code is copied."));
  });
  byId("copy-link").addEventListener("click", () => {
    if (at === undefined) return;
    void navigator.clipboard
      .writeText(link(at))
      .then(() => page.tell("The sender link is copied."));
  });
  addEventListener("beforeunload", (event) => {
    if (busy()) event.preventDefault();
  });
  await start();
}
