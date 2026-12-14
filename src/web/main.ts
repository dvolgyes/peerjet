/**
 * The peerjet page: the home view, or the station or the sender view that the fragment asks for (fragment.ts).
 * Without a fragment, the print-station/ page opens a station, and the send/ page shows only the home view's entry
 * for senders.
 * Each device shows only its own view.
 */

import { createIdentity, importIdentity } from "peer-file-send/p2p/room.js";
import { Awake, screenLock } from "peer-file-send/web/awake.js";
import { help } from "peer-file-send/web/help.js";
import { installable } from "peer-file-send/web/install.js";
import {
  choose,
  follow,
  type Store,
  storage,
} from "peer-file-send/web/prefs.js";
import { type Address, type Form, formOf, matches } from "../core/code.js";
import { byId } from "./dom.js";
import { parse, read } from "./fragment.js";
import { type Sending, sender } from "./sender.js";
import { station } from "./station.js";

const views = ["home", "unlock", "station", "sender"] as const;
type View = (typeof views)[number];

function show(view: View): void {
  for (const name of views) byId(name).hidden = name !== view;
  document.body.dataset.view = view;
  byId(view).querySelector<HTMLElement>("h1")?.focus();
}

/** The tab's session storage, which the browser clears when the tab closes, if the page may use it. */
function tab(app: string): Store | undefined {
  let s: Storage;
  try {
    s = sessionStorage;
  } catch {
    return undefined;
  }
  const at = (name: string) => `${app}.${name}`;
  return {
    get: (name) => s.getItem(at(name)),
    set: (name, value) => s.setItem(at(name), value),
    remove: (name) => s.removeItem(at(name)),
  };
}

async function start(): Promise<void> {
  const root = document.documentElement;
  const store = storage("peerjet");
  const toast = byId("toast");
  let fading: ReturnType<typeof setTimeout> | undefined;
  const tell = (text: string) => {
    clearTimeout(fading);
    toast.textContent = text;
    fading = setTimeout(() => {
      toast.textContent = "";
    }, 3400);
  };
  const lit = document.querySelectorAll<HTMLElement>(".awake");
  const awake = new Awake(screenLock, (held) => {
    for (const line of lit) line.hidden = !held;
  });
  document.addEventListener("visibilitychange", () => void awake.keep());
  document.addEventListener("pointerdown", () => void awake.keep());
  const keep = (who: string) => (on: boolean) => void awake.need(who, on);

  const flip = byId("theme", HTMLButtonElement);
  const label = () =>
    flip.setAttribute(
      "aria-label",
      root.dataset.theme === "dark"
        ? "Switch to light theme"
        : "Switch to dark theme",
    );
  flip.addEventListener("click", () => {
    choose(root, store, root.dataset.theme === "dark" ? "light" : "dark");
    label();
  });
  follow(root, store, label);
  label();
  installable(byId("install", HTMLButtonElement), byId("install-hint"), false);
  if (store !== undefined && "serviceWorker" in navigator)
    navigator.serviceWorker
      .register(new URL("../../sw.js", import.meta.url))
      .catch((error: Error) => console.warn(error.message));
  help(
    byId("help", HTMLButtonElement),
    byId("help-dialog", HTMLDialogElement),
    byId("licenses"),
    new URL("../licenses.json", import.meta.url),
  );
  addEventListener("hashchange", () => location.reload());

  const page = {
    store,
    session: tab("peerjet"),
    tell,
    awake: keep("station"),
  };
  const operate = async (form: Form, kept: boolean, key = createIdentity()) => {
    show("station");
    await station(page, await key, form, kept);
  };
  const field = byId("connect-code", HTMLInputElement);
  const fault = byId("connect-error");
  const blame = (text?: string) => {
    fault.hidden = text === undefined;
    fault.textContent = text ?? "";
    field.setAttribute("aria-invalid", String(text !== undefined));
  };
  const back = (reason?: string) => {
    show("home");
    blame(reason);
    field.focus();
  };
  let sending: Sending | undefined;
  const sent = () => {
    sending ??= sender({ tell, awake: keep("sender"), back });
    show("sender");
    return sending;
  };
  const send = (at: Address) => sent().connect(at);
  let going = false;
  const typed = async () => {
    if (going) return;
    going = true;
    tell("Connecting…");
    const found = await parse(field.value);
    going = false;
    if ("at" in found) return send(found.at);
    tell("");
    blame(`Check the words or code and try again. ${found.error}`);
    field.focus();
  };

  byId("open-station").addEventListener(
    "click",
    () => void operate("words", false),
  );
  byId("connect-form", HTMLFormElement).addEventListener("submit", (event) => {
    event.preventDefault();
    void typed();
  });
  byId("scan-start").addEventListener("click", () => sent().scan());

  const found = await read(location.hash);
  if (found.kind === "sender") return send(found.at);
  if (found.kind === "station") return unlock(found.at);
  if (found.kind === "error") {
    history.replaceState(null, "", location.pathname);
    tell(`The link is broken. ${found.error}`);
  }
  const place = /\/(print-station|send)\/(?:index\.html)?$/.exec(
    location.pathname,
  )?.[1];
  if (place === "print-station") return operate("words", false);
  byId("open-station").hidden = place === "send";
  show("home");

  async function unlock(at: Address): Promise<void> {
    const form = formOf(at);
    if (form === undefined) {
      tell("This link holds no station code.");
      return show("home");
    }
    const fail = byId("unlock-error");
    byId("unlock-new").addEventListener(
      "click",
      () => void operate(form, false),
    );
    const open = async () => {
      const text = byId("unlock-key", HTMLInputElement).value.trim();
      const identity = await importIdentity(text).then(
        async (key) => ((await matches(at, key.userId)) ? key : "other"),
        () => "broken" as const,
      );
      fail.hidden = typeof identity !== "string";
      if (identity === "broken")
        fail.textContent = "This is not a station key.";
      else if (identity === "other")
        fail.textContent = "This key belongs to another station code.";
      else await operate(form, true, Promise.resolve(identity));
    };
    byId("unlock-form", HTMLFormElement).addEventListener("submit", (event) => {
      event.preventDefault();
      void open();
    });
    show("unlock");
  }
}

void start();
