import { createHash } from "node:crypto";

import { attr } from "./attrs.js";
import type { Attribute } from "./codec.js";
import { Op, PrinterState, Tag } from "./constants.js";

/** A supported media size in hundredths of millimetres. */
export interface Media {
  key: string;
  x: number;
  y: number;
}

export const mediaList: readonly Media[] = [
  { key: "iso_a4_210x297mm", x: 21000, y: 29700 },
  { key: "na_letter_8.5x11in", x: 21590, y: 27940 },
];

export const formatNames: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  pwg: "image/pwg-raster",
  jpeg: "image/jpeg",
};

export const resolutionDpi = 300;

/** The supported orientation-requested values: portrait, landscape and none (PWG 5100.13 section 7.3). */
export const orientations = [3, 4, 7] as const;

/** The print-scaling values of PWG 5100.16 section 6.2.2, all supported. */
export const scalings = ["auto", "auto-fit", "fill", "fit", "none"] as const;

/** Largest difference in hundredths of millimetres between two edges of the same media size. */
export const mediaSlack = 100;

/** Standard print margin in hundredths of millimetres; 0 means borderless. */
export const margin = 423;

export const maxCopies = 999;

export const makeModel = "PeerJet Virtual PDF Printer";

export const sidesList = [
  "one-sided",
  "two-sided-long-edge",
  "two-sided-short-edge",
] as const;

/** Static printer configuration chosen at startup. */
export interface PrinterConfig {
  name: string;
  uri: string;
  formats: readonly string[];
  defaultMedia: Media;
  /** The DNS-SD service instance name, when the printer is advertised. */
  dnsSdName?: string;
}

/** Live printer status reported in printer description attributes. */
export interface PrinterStatus {
  accepting: boolean;
  processing: boolean;
  queued: number;
  started: Date;
  /** Free space of the spool file system in percent, or -2 when it is unknown (PWG 5100.13). */
  free: number;
}

/** Return a stable UUID URN derived from the printer name and URI. */
export function printerUuid(cfg: PrinterConfig): string {
  const h = createHash("sha256")
    .update(`${cfg.name}\n${cfg.uri}`)
    .digest("hex");
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Return the member attributes of a media-col value for `m` with `edge` margins; `full` adds source and type. */
function mediaCol(m: Media, edge: number, full: boolean): Attribute[] {
  const members = [
    attr.keyword("media-key", m.key),
    attr.collection("media-size", [
      attr.integer("x-dimension", m.x),
      attr.integer("y-dimension", m.y),
    ]),
    attr.keyword("media-size-name", m.key),
    attr.integer("media-bottom-margin", edge),
    attr.integer("media-left-margin", edge),
    attr.integer("media-right-margin", edge),
    attr.integer("media-top-margin", edge),
  ];
  if (full)
    members.push(
      attr.keyword("media-source", "main"),
      attr.keyword("media-type", "stationery"),
    );
  return members;
}

export const supportedOperations = [
  Op.printJob,
  Op.validateJob,
  Op.createJob,
  Op.sendDocument,
  Op.cancelJob,
  Op.getJobAttributes,
  Op.getJobs,
  Op.getPrinterAttributes,
  Op.cancelMyJobs,
  Op.closeJob,
  Op.identifyPrinter,
];

const jobCreationAttributes = [
  "copies",
  "finishings",
  "ipp-attribute-fidelity",
  "job-name",
  "media",
  "media-col",
  "multiple-document-handling",
  "orientation-requested",
  "output-bin",
  "overrides",
  "page-ranges",
  "print-color-mode",
  "print-content-optimize",
  "print-quality",
  "print-scaling",
  "printer-resolution",
  "sides",
];

function deviceId(cfg: PrinterConfig): string {
  const cmd = cfg.formats
    .map(
      (f) =>
        ({
          "application/pdf": "PDF",
          "image/pwg-raster": "PWGRaster",
          "image/jpeg": "JPEG",
        })[f],
    )
    .filter((x) => x !== undefined);
  return `MFG:PeerJet;MDL:Virtual PDF Printer;CMD:${cmd.join(",")};CLS:PRINTER;`;
}

/** Icon paths with their edge length in pixels, from small to large as printer-icons orders them. */
export const icons = [
  { path: "/icon-sm.png", size: 48 },
  { path: "/icon.png", size: 128 },
  { path: "/icon-lg.png", size: 512 },
] as const;

function supply(free: number): Buffer {
  return Buffer.from(
    `index=1;class=supplyThatIsConsumed;type=other;unit=percent;maxcapacity=100;level=${free};colorantname=unknown;`,
    "latin1",
  );
}

/** Return all printer description attributes, `media-col-database` included. */
export function printerAttributes(
  cfg: PrinterConfig,
  status: PrinterStatus,
  now: Date,
): Attribute[] {
  const res = { x: resolutionDpi, y: resolutionDpi, units: 3 };
  const margins = (name: string) => attr.integer(name, 0, margin);
  const base = new URL(cfg.uri);
  const more = `http://${base.host}/`;
  const upSeconds = (d: Date) =>
    Math.max(
      1,
      Math.floor((d.getTime() - status.started.getTime()) / 1000) + 1,
    );
  return [
    attr.charset("charset-configured", "utf-8"),
    attr.charset("charset-supported", "us-ascii", "utf-8"),
    attr.boolean("color-supported", true),
    attr.keyword("compression-supported", "none"),
    attr.integer("copies-default", 1),
    attr.range("copies-supported", { lower: 1, upper: maxCopies }),
    attr.mime("document-format-default", "application/octet-stream"),
    attr.mime(
      "document-format-supported",
      "application/octet-stream",
      ...cfg.formats,
    ),
    attr.enum("finishings-default", 3),
    attr.enum("finishings-supported", 3),
    attr.language("generated-natural-language-supported", "en"),
    attr.keyword("identify-actions-default", "display"),
    attr.keyword("identify-actions-supported", "display"),
    attr.keyword(
      "ipp-features-supported",
      "ipp-everywhere",
      "ipp-everywhere-server",
    ),
    attr.keyword("ipp-versions-supported", "1.1", "2.0"),
    attr.keyword("job-creation-attributes-supported", ...jobCreationAttributes),
    attr.boolean("job-ids-supported", true),
    attr.range("job-k-octets-supported", { lower: 0, upper: 100 * 1024 }),
    margins("media-bottom-margin-supported"),
    attr.collection(
      "media-col-database",
      ...mediaList.flatMap((m) => [
        mediaCol(m, margin, false),
        mediaCol(m, 0, false),
      ]),
    ),
    attr.collection(
      "media-col-default",
      mediaCol(cfg.defaultMedia, margin, true),
    ),
    attr.collection(
      "media-col-ready",
      ...mediaList.map((m) => mediaCol(m, margin, true)),
    ),
    attr.keyword(
      "media-col-supported",
      "media-bottom-margin",
      "media-key",
      "media-left-margin",
      "media-right-margin",
      "media-size",
      "media-size-name",
      "media-source",
      "media-top-margin",
      "media-type",
    ),
    attr.keyword("media-default", cfg.defaultMedia.key),
    margins("media-left-margin-supported"),
    attr.keyword("media-ready", ...mediaList.map((m) => m.key)),
    margins("media-right-margin-supported"),
    attr.collection(
      "media-size-supported",
      ...mediaList.map((m) => [
        attr.integer("x-dimension", m.x),
        attr.integer("y-dimension", m.y),
      ]),
    ),
    attr.keyword("media-key-supported", ...mediaList.map((m) => m.key)),
    attr.keyword("media-source-supported", "main"),
    attr.keyword("media-supported", ...mediaList.map((m) => m.key)),
    margins("media-top-margin-supported"),
    attr.keyword("media-type-supported", "stationery"),
    attr.keyword(
      "multiple-document-handling-default",
      "separate-documents-collated-copies",
    ),
    attr.keyword(
      "multiple-document-handling-supported",
      "separate-documents-uncollated-copies",
      "separate-documents-collated-copies",
    ),
    attr.boolean("multiple-document-jobs-supported", false),
    attr.integer("multiple-operation-time-out", 60),
    attr.keyword("multiple-operation-time-out-action", "abort-job"),
    attr.language("natural-language-configured", "en"),
    attr.enum("operations-supported", ...supportedOperations),
    attr.enum("orientation-requested-default", 3),
    attr.enum("orientation-requested-supported", ...orientations),
    attr.keyword("output-bin-default", "face-down"),
    attr.keyword("output-bin-supported", "face-down"),
    attr.keyword(
      "overrides-supported",
      "pages",
      "document-numbers",
      "print-color-mode",
    ),
    attr.boolean("page-ranges-supported", true),
    attr.integer("pages-per-minute", 60),
    attr.integer("pages-per-minute-color", 60),
    attr.keyword("pdl-override-supported", "not-attempted"),
    attr.boolean("preferred-attributes-supported", false),
    attr.keyword("print-color-mode-default", "color"),
    attr.keyword("print-scaling-default", "auto"),
    attr.keyword("print-scaling-supported", ...scalings),
    attr.keyword("print-color-mode-supported", "auto", "color", "monochrome"),
    attr.keyword("print-content-optimize-default", "auto"),
    attr.keyword("print-content-optimize-supported", "auto"),
    attr.enum("print-quality-default", 4),
    attr.enum("print-quality-supported", 4),
    attr.keyword("print-rendering-intent-default", "auto"),
    attr.keyword("print-rendering-intent-supported", "auto"),
    attr.date("printer-config-change-date-time", status.started),
    attr.integer("printer-config-change-time", 1),
    attr.date("printer-current-time", now),
    attr.text("printer-device-id", deviceId(cfg)),
    ...(cfg.dnsSdName ? [attr.name("printer-dns-sd-name", cfg.dnsSdName)] : []),
    attr.outOfBand("printer-geo-location", Tag.unknown),
    attr.keyword("printer-get-attributes-supported", "document-format"),
    attr.uri("printer-icons", ...icons.map((i) => new URL(i.path, more).href)),
    attr.text("printer-info", cfg.name),
    attr.boolean("printer-is-accepting-jobs", status.accepting),
    attr.text("printer-location", ""),
    attr.text("printer-make-and-model", makeModel),
    attr.uri("printer-more-info", more),
    attr.name("printer-name", cfg.name),
    attr.text("printer-organization", ""),
    attr.text("printer-organizational-unit", ""),
    attr.resolution("printer-resolution-default", res),
    attr.resolution("printer-resolution-supported", res),
    attr.enum(
      "printer-state",
      status.processing ? PrinterState.processing : PrinterState.idle,
    ),
    attr.date("printer-state-change-date-time", status.started),
    attr.integer("printer-state-change-time", 1),
    attr.text(
      "printer-state-message",
      status.processing ? "Processing." : "Idle.",
    ),
    attr.keyword("printer-state-reasons", "none"),
    attr.octets("printer-supply", supply(status.free)),
    attr.text("printer-supply-description", "Spool disk space"),
    attr.uri("printer-supply-info-uri", more),
    attr.integer("printer-up-time", upSeconds(now)),
    attr.uri("printer-uri-supported", cfg.uri),
    attr.uri("printer-uuid", printerUuid(cfg)),
    attr.resolution("pwg-raster-document-resolution-supported", res),
    attr.keyword("pwg-raster-document-sheet-back", "normal"),
    attr.keyword("pwg-raster-document-type-supported", "sgray_8", "srgb_8"),
    attr.integer("queued-job-count", status.queued),
    attr.keyword("sides-default", "one-sided"),
    attr.keyword("sides-supported", ...sidesList),
    attr.keyword("uri-authentication-supported", "none"),
    attr.keyword("uri-security-supported", "none"),
    attr.keyword("which-jobs-supported", "completed", "not-completed", "all"),
  ];
}

const jobTemplate = new Set([
  "copies-default",
  "copies-supported",
  "finishings-default",
  "finishings-supported",
  "media-col-default",
  "media-col-ready",
  "media-col-supported",
  "media-default",
  "media-ready",
  "media-supported",
  "media-source-supported",
  "media-type-supported",
  "multiple-document-handling-default",
  "multiple-document-handling-supported",
  "orientation-requested-default",
  "orientation-requested-supported",
  "output-bin-default",
  "output-bin-supported",
  "overrides-supported",
  "page-ranges-supported",
  "print-color-mode-default",
  "print-color-mode-supported",
  "print-content-optimize-default",
  "print-content-optimize-supported",
  "print-quality-default",
  "print-quality-supported",
  "print-scaling-default",
  "print-scaling-supported",
  "printer-resolution-default",
  "printer-resolution-supported",
  "sides-default",
  "sides-supported",
]);

/**
 * Filter attributes by `requested-attributes`, expanding the group names of RFC 8011.
 *
 * `all` excludes `media-col-database`, which clients must request by name, as in PWG 5100.7.
 */
export function selectAttributes(
  all: Attribute[],
  requested: readonly string[],
): Attribute[] {
  const want = requested.length > 0 ? new Set(requested) : new Set(["all"]);
  return all.filter((a) => {
    if (want.has(a.name)) return true;
    if (a.name === "media-col-database") return false;
    if (want.has("all")) return true;
    const template = jobTemplate.has(a.name);
    return (
      (want.has("job-template") && template) ||
      (want.has("printer-description") && !template)
    );
  });
}
