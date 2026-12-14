/**
 * The peerjet page: the home view, or the station or the sender view that the fragment asks for (fragment.ts).
 * Each device shows only its own view.
 */

import { createIdentity, importIdentity } from "peer-file-send/p2p/room.js";
import { Awake, screenLock } from "peer-file-send/web/awake.js";
import { help } from "peer-file-send/web/help.js";
import { installable } from "peer-file-send/web/install.js";
import { choose, follow, storage } from "peer-file-send/web/prefs.js";
import { type Address, type Form, formOf, matches } from "../core/code.js";
import { byId } from "./dom.js";
import { read } from "./fragment.js";
import { sender } from "./sender.js";
import { station } from "./station.js";

const views = ["home", "unlock", "station", "sender"] as const;
type View = (typeof views)[number];

function show(view: View): void {
  for (const name of views) byId(name).hidden = name !== view;
  byId(view).querySelector<HTMLElement>("h1")?.focus();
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
  installable(
    byId("install", HTMLButtonElement),
    byId("install-hint"),
    store !== undefined,
  );
  help(
    byId("help", HTMLButtonElement),
    byId("help-dialog", HTMLDialogElement),
    byId("licenses"),
    new URL("../licenses.json", import.meta.url),
  );
  addEventListener("hashchange", () => location.reload());

  const page = { store, tell, awake: keep("station") };
  const operate = async (form: Form, kept: boolean, key = createIdentity()) => {
    show("station");
    await station(page, await key, form, kept);
  };
  const send = (at?: Address) => {
    show("sender");
    sender({ tell, awake: keep("sender") }, at);
  };

  byId("open-station").addEventListener(
    "click",
    () => void operate("words", false),
  );
  byId("open-sender").addEventListener("click", () => send());

  const found = await read(location.hash);
  if (found.kind === "sender") return send(found.at);
  if (found.kind === "error") {
    history.replaceState(null, "", location.pathname);
    tell(`The link is broken. ${found.error}`);
  }
  if (found.kind !== "station") return show("home");
  const at = found.at;
  const form = formOf(at);
  if (form === undefined) {
    tell("This link holds no station code.");
    return show("home");
  }
  const fail = byId("unlock-error");
  byId("unlock-new").addEventListener("click", () => void operate(form, false));
  const unlock = async () => {
    const text = byId("unlock-key", HTMLInputElement).value.trim();
    const identity = await importIdentity(text).then(
      async (key) => ((await matches(at, key.userId)) ? key : "other"),
      () => "broken" as const,
    );
    fail.hidden = typeof identity !== "string";
    if (identity === "broken") fail.textContent = "This is not a station key.";
    else if (identity === "other")
      fail.textContent = "This key belongs to another station code.";
    else await operate(form, true, Promise.resolve(identity));
  };
  byId("unlock-form", HTMLFormElement).addEventListener("submit", (event) => {
    event.preventDefault();
    void unlock();
  });
  show("unlock");
}

void start();
