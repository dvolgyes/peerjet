import { readFileSync } from "node:fs";

import { Command, InvalidArgumentError } from "commander";
import { backend, backends } from "peer-file-send/cli/backend.js";
import { encode, terminal } from "peer-file-send/core/qr.js";
import { parseRelays, parseStun } from "peer-file-send/p2p/config.js";
import { createIdentity } from "peer-file-send/p2p/room.js";

import { a4, type Media, mediaList } from "./convert/settings.js";
import { type Form, value } from "./core/code.js";
import { limits as sizes } from "./core/protocol.js";
import { wildcard } from "./dnssd.js";
import { formatNames } from "./ipp/printer.js";
import { safe } from "./ipp/strings.js";
import { type Log, stderrLog } from "./log.js";
import { startPrinter } from "./server.js";
import { serve } from "./station/desk.js";
import { load, make } from "./station/key.js";
import { fallback, printers } from "./station/lp.js";

/** The page where a sender opens a link to a station. */
const site = "https://dvolgyes.github.io/peerjet/send/";

const media: Readonly<Record<string, Media>> = {
  a4,
  letter: mediaList.find((m) => m.key.startsWith("na_letter")) ?? a4,
};

/** Return the version of the package.json next to the `dist/` directory. */
function packageVersion(): string {
  const url = new URL("../package.json", import.meta.url);
  const data: unknown = JSON.parse(readFileSync(url, "utf8"));
  if (
    typeof data === "object" &&
    data !== null &&
    "version" in data &&
    typeof data.version === "string"
  ) {
    return data.version;
  }
  throw new Error(`${url.pathname} has no string "version" field`);
}

function parsePort(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535)
    throw new InvalidArgumentError("must be an integer from 0 to 65535");
  return n;
}

function parseName(v: string): string {
  const s = v.normalize("NFC");
  if (s === "" || safe(s, "name", 127) !== s)
    throw new InvalidArgumentError(
      "must be 1 to 127 octets of UTF-8 without control characters",
    );
  return s;
}

function parseFormats(v: string): string[] {
  const names = v.split(",").map((s) => s.trim().toLowerCase());
  const out = names.map((n) => formatNames[n]);
  const bad = names.filter((n) => !formatNames[n]);
  if (bad.length > 0 || names.length === 0) {
    throw new InvalidArgumentError(
      `unknown format ${bad.join(",")}; choose from ${Object.keys(formatNames).join(",")}`,
    );
  }
  return [...new Set(out.filter((x) => x !== undefined))];
}

function parseCount(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1000)
    throw new InvalidArgumentError("must be an integer from 1 to 1000");
  return n;
}

function parseLabel(v: string): string {
  const s = v.normalize("NFC").trim();
  if (s === "" || s.length > sizes.label || safe(s, "name", 255) !== s)
    throw new InvalidArgumentError(
      `must be 1 to ${sizes.label} characters without control characters`,
    );
  return s;
}

function parseForm(v: string): Form {
  if (v === "words") return "words";
  if (v === "code") return 128;
  throw new InvalidArgumentError("must be words or code");
}

function parseMedia(v: string): string {
  const k = v.toLowerCase();
  if (media[k] === undefined)
    throw new InvalidArgumentError(
      `must be one of ${Object.keys(media).join(", ")}`,
    );
  return k;
}

function collect(v: string, all: string[]): string[] {
  return [...all, v];
}

interface StationOptions {
  name: string;
  printer?: string;
  listPrinters: boolean;
  key?: string;
  newKey?: string;
  form: Form;
  media: string;
  perMinute: number;
  relay: string[];
  stun?: string;
  backend: string;
  debug: boolean;
}

/** The printer to use: the named one if CUPS lists it, else the system default. */
async function pick(
  o: StationOptions,
  fail: (text: string) => never,
): Promise<string> {
  const listed = await printers();
  if (!listed.ok) return fail(`error: ${listed.error}`);
  if (o.printer !== undefined) {
    if (!listed.value.includes(o.printer))
      fail(
        `error: CUPS has no printer ${o.printer}; it has: ${listed.value.join(", ") || "none"}`,
      );
    return o.printer;
  }
  const main = await fallback();
  if (main === undefined || !listed.value.includes(main))
    return fail(
      "error: there is no default printer; choose one with --printer (see --list-printers)",
    );
  return main;
}

/** Stops on the first SIGINT or SIGTERM after `stop` ends; a second signal stops at once. */
function graceful(log: Log, stop: () => Promise<void>): void {
  let stopping = false;
  const end = () => {
    if (stopping) process.exit(130);
    stopping = true;
    log.info(
      "stopping: a print that runs finishes first; press Ctrl+C again to stop at once",
    );
    void stop().then(
      () => {
        log.info("stopped");
        process.exit(0);
      },
      (error: unknown) => {
        log.warn(error instanceof Error ? error.message : String(error));
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", end);
  process.on("SIGTERM", end);
}

async function station(o: StationOptions, cmd: Command): Promise<void> {
  const fail = (text: string): never => cmd.error(text);
  if (o.listPrinters) {
    const listed = await printers();
    if (!listed.ok) fail(`error: ${listed.error}`);
    else for (const p of listed.value) process.stdout.write(`${p}\n`);
    return;
  }
  if (o.key !== undefined && o.newKey !== undefined)
    fail("error: use --key or --new-key, not both");
  const name = backend(o.backend);
  if (name === undefined)
    return fail(
      `error: --backend must be one of: ${Object.keys(backends).join(", ")}`,
    );
  const relays = parseRelays(o.relay);
  if (!relays.ok) return fail(`error: ${relays.error}`);
  const stun = parseStun(o.stun);
  if (!stun.ok) return fail(`error: ${stun.error}`);
  const target = await pick(o, fail);
  const key =
    o.key !== undefined
      ? await load(o.key)
      : o.newKey !== undefined
        ? await make(o.newKey)
        : { ok: true as const, value: await createIdentity() };
  if (!key.ok) return fail(`error: ${key.error}`);

  const log = stderrLog(o.debug);
  const desk = await serve({
    relays: relays.value,
    stun: stun.value,
    polyfill: await backends[name](),
    identity: key.value,
    form: o.form,
    name: o.name,
    printer: target,
    media: media[o.media] ?? a4,
    perMinute: o.perMinute,
    log,
  });
  const at = desk.address;
  const link = `${site}#${value(at)}`;
  process.stdout.write(`${link}\n`);
  process.stderr.write(
    `\n${terminal(encode(link))}\n${at.kind === "words" ? at.words.join(" ") : at.id}\n\n`,
  );
  log.info(
    `Listening as "${o.name}"; printing to ${target} without a question, at most ${o.perMinute} files per minute`,
  );
  graceful(log, desk.stop);
}

interface Options {
  name: string;
  host: string;
  port: number;
  spool: string;
  formats: string[];
  advertiseHost?: string;
  advertise: boolean;
  debug: boolean;
}

/** Build the command-line program of peerjet. */
export function program(): Command {
  return new Command("peerjet")
    .description(
      "Run a virtual IPP printer that saves every print job as a numbered PDF.",
    )
    .version(packageVersion())
    .enablePositionalOptions()
    .option("--name <name>", "printer name", parseName, "Virtual PDF Printer")
    .option("--host <address>", "address to listen on", "127.0.0.1")
    .option("--port <port>", "TCP port to listen on", parsePort, 8631)
    .option("--spool <dir>", "directory for the PDF files", "./spool")
    .option(
      "--formats <list>",
      "accepted input formats: pdf,pwg,jpeg",
      parseFormats,
      parseFormats("pdf,pwg,jpeg"),
    )
    .option("--advertise-host <host>", "host name to put in the printer URI")
    .option(
      "--advertise",
      "announce the printer over DNS-SD (mDNS); needs --host 0.0.0.0 or ::",
      false,
    )
    .option("--debug", "log protocol details to stderr", false)
    .addCommand(
      new Command("station")
        .description(
          "Open a print station that prints every received file with lp, without a question.",
        )
        .option(
          "--name <name>",
          "station name that senders see",
          parseLabel,
          "Print station",
        )
        .option(
          "--printer <name>",
          "CUPS printer (default: the system default)",
        )
        .option(
          "--list-printers",
          "write the CUPS printers to stdout and exit",
          false,
        )
        .option(
          "--key <file>",
          "read the station key from this file, to keep the code",
        )
        .option(
          "--new-key <file>",
          "make a new station key and save it in this file",
        )
        .option(
          "--form <form>",
          "station code form: words or code",
          parseForm,
          "words" as Form,
        )
        .option(
          "--media <size>",
          "paper for images: a4 or letter",
          parseMedia,
          "a4",
        )
        .option(
          "--per-minute <n>",
          "most files to print in a minute",
          parseCount,
          10,
        )
        .option(
          "--relay <kind=url>",
          "relay to use instead of the defaults (repeatable)",
          collect,
          [],
        )
        .option("--stun <list>", "STUN servers, or none")
        .option(
          "--backend <name>",
          "WebRTC library: webrtc-node or werift",
          "webrtc-node",
        )
        .option("--debug", "log details to stderr", false)
        .action(station),
    )
    .action(async (o: Options, cmd: Command) => {
      if (o.advertise && !wildcard(o.host))
        cmd.error(
          "error: --advertise announces every network address of this host; use --host 0.0.0.0 or --host ::",
        );
      const log = stderrLog(o.debug);
      const printer = await startPrinter({
        name: o.name,
        host: o.host,
        port: o.port,
        spool: o.spool,
        formats: o.formats,
        log,
        advertise: o.advertise,
        ...(o.advertiseHost ? { advertiseHost: o.advertiseHost } : {}),
      });
      log.info(
        `spool directory ${printer.spool.dir}; formats ${o.formats.join(", ")}`,
      );
      process.stdout.write(`${printer.uri}\n`);
      const stop = () => {
        void printer.close().then(() => process.exit(0));
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
}
