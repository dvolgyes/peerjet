import { readFileSync } from "node:fs";

import { Command, InvalidArgumentError } from "commander";

import { wildcard } from "./dnssd.js";
import { formatNames } from "./ipp/printer.js";
import { safe } from "./ipp/strings.js";
import { stderrLog } from "./log.js";
import { startPrinter } from "./server.js";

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
