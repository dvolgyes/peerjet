import { hostname } from "node:os";

import Bonjour from "bonjour-service";

import {
  makeModel,
  maxCopies,
  type Media,
  mediaList,
  type PrinterConfig,
  printerUuid,
  sidesList,
} from "./ipp/printer.js";
import { safe } from "./ipp/strings.js";
import type { Log } from "./log.js";

/** A running DNS-SD advertisement. */
export interface Advert {
  /** Withdraw the records with goodbye packets and close the mDNS socket. */
  close(): Promise<void>;
}

/** Whether `host` is an address that listens on every interface. */
export function wildcard(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

/** The mDNS host name of this machine. */
export function localHost(): string {
  const h = hostname();
  return h.endsWith(".local") ? h : `${h}.local`;
}

/** The DNS-SD service instance name: the printer name as one DNS label of at most 63 octets, dots replaced. */
export function instance(name: string): string {
  return safe(name.replaceAll(".", "-"), "name", 63);
}

/** Return the PaperMax class of the longest of `media` (PWG 5100.14 Table 3). */
export function paperMax(media: readonly Media[]): string {
  const y = Math.max(...media.map((m) => Math.max(m.x, m.y)));
  if (y < 29_700) return "<legal-A4";
  if (y <= 35_560) return "legal-A4";
  return y <= 59_400 ? "isoC-A2" : ">isoC-A2";
}

/**
 * The TXT record of PWG 5100.14 section 4.2.4, most important keys first.
 *
 * Keys whose value is the default of Table 3 are left out: `air`, `TLS`, `note`, `priority` and usually `PaperMax`.
 */
export function txt(cfg: PrinterConfig, uuid: string): Record<string, string> {
  const paper = paperMax(mediaList);
  const t: Record<string, string> = {
    rp: new URL(cfg.uri).pathname.slice(1),
    txtvers: "1",
    ty: makeModel,
    UUID: uuid,
    Color: "T",
    Duplex: sidesList.length > 1 ? "T" : "F",
    Copies: maxCopies > 1 ? "T" : "F",
    Collate: "T",
  };
  if (paper !== "legal-A4") t.PaperMax = paper;
  t.PaperCustom = "F";
  t.pdl = cfg.formats.filter((f) => f !== "application/octet-stream").join(",");
  return t;
}

/**
 * Announce the printer over mDNS as `_ipp._tcp` with the `_print` subtype (PWG 5100.14 section 4.2).
 *
 * The address records name every non-internal address of this host, so the server must listen on all of them.
 * A name already in use on the network gives a warning and no announcement.
 */
export function advertise(
  cfg: PrinterConfig & { dnsSdName: string },
  port: number,
  ipv6: boolean,
  log: Log,
): Advert {
  const b = new Bonjour({}, (e: unknown) => {
    log.warn(`DNS-SD: ${e instanceof Error ? e.message : String(e)}`);
  });
  const name = cfg.dnsSdName;
  const s = b.publish({
    name,
    type: "ipp",
    port,
    host: localHost(),
    subtypes: ["print"],
    txt: txt(cfg, printerUuid(cfg).replace(/^urn:uuid:/u, "")),
    disableIPv6: !ipv6,
  });
  const late = setTimeout(() => {
    log.warn(`DNS-SD: ${name} is not announced; the name may be in use`);
  }, 5000);
  late.unref();
  s.once("up", () => {
    clearTimeout(late);
    log.info(`DNS-SD: announced ${name}._ipp._tcp.local`);
  });
  return {
    close: () =>
      new Promise<void>((ok) => {
        clearTimeout(late);
        b.unpublishAll(() => {
          b.destroy(() => ok());
        });
      }),
  };
}
