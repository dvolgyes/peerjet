import { find, num } from "./attrs.js";
import type { Attribute, Range, Value } from "./codec.js";
import { Tag } from "./constants.js";
import {
  margin,
  maxCopies,
  type Media,
  mediaList,
  orientations,
  resolutionDpi,
  scalings,
  sidesList,
} from "./printer.js";
import { mediaSlack } from "../convert/media.js";
import {
  type Check,
  isBool,
  isNum,
  isStr,
  listOf,
  oneOf,
  optional,
  shaped,
} from "../shape.js";

const colorModes = ["color", "monochrome"] as const;

type ColorMode = (typeof colorModes)[number];

type Sides = (typeof sidesList)[number];

type Scaling = (typeof scalings)[number];

type Orientation = (typeof orientations)[number];

/** Job template values that apply to some pages of some documents. */
interface Override {
  pages: Range[];
  /** Documents the override applies to; absent means all. */
  documents?: Range[];
  color?: ColorMode;
}

/** Job settings that the converters use. */
export interface JobSettings {
  media: Media;
  /** The requested orientation-requested enum: 3 portrait, 4 landscape, 7 none; absent means automatic. */
  orientation?: Orientation;
  copies: number;
  /** Largest edge margin in hundredths of millimetres. */
  margin: number;
  /** Input pages to print; absent means all. */
  pages?: Range[];
  color: ColorMode;
  collate: boolean;
  sides: Sides;
  overrides?: Override[];
  /** How an image document is scaled to the media (PWG 5100.16 section 6.2.2). */
  scaling: Scaling;
  /** The `ipp-attribute-fidelity` of the job creation request. */
  fidelity: boolean;
}

/** Settings of a job created before a setting existed. */
const isRange: Check = (v) => shaped(v, { lower: isNum, upper: isNum });

const isOverride: Check = (v) =>
  shaped(v, {
    pages: listOf(isRange),
    documents: optional(listOf(isRange)),
    color: optional(oneOf(colorModes)),
  });

/** True when `v` holds complete job settings, such as those read back from a stored job record. */
export function isSettings(v: unknown): v is JobSettings {
  return shaped(v, {
    media: (m) => shaped(m, { key: isStr, x: isNum, y: isNum }),
    orientation: optional(oneOf(orientations)),
    copies: isNum,
    margin: isNum,
    pages: optional(listOf(isRange)),
    color: oneOf(colorModes),
    collate: isBool,
    sides: oneOf(sidesList),
    overrides: optional(listOf(isOverride)),
    scaling: oneOf(scalings),
    fidelity: isBool,
  });
}

export const defaults = {
  copies: 1,
  margin: 0,
  color: "color",
  collate: true,
  sides: "one-sided",
  scaling: "auto",
  fidelity: false,
} satisfies Partial<JobSettings>;

/**
 * Outcome of the template check.
 *
 * `invalid` describes a request that the client must not send, such as overlapping page ranges.
 */
export interface TemplateResult {
  settings: JobSettings;
  unsupported: Attribute[];
  invalid?: string;
}

const collation: Record<string, boolean> = {
  "separate-documents-collated-copies": true,
  "separate-documents-uncollated-copies": false,
};

class Invalid extends Error {}

/** Return the values of `a` as page ranges, or `undefined` when one is not a range of positive numbers. */
function ranges(a: Attribute): Range[] | undefined {
  const out: Range[] = [];
  for (const v of a.values) {
    const d = v.data;
    if (
      v.tag !== Tag.rangeOfInteger ||
      typeof d !== "object" ||
      d === null ||
      !("lower" in d) ||
      d.lower < 1 ||
      d.lower > d.upper
    )
      return undefined;
    out.push({ lower: d.lower, upper: d.upper });
  }
  return out.length > 0 ? out : undefined;
}

/** Throw `Invalid` when `r` is not ascending and disjoint, which RFC 8011 5.2.7 requires. */
function ascending(r: readonly Range[], name: string): void {
  for (let i = 1; i < r.length; i++)
    if (r[i]!.lower <= r[i - 1]!.upper)
      throw new Invalid(`${name} must be ascending and must not overlap.`);
}

function colorMode(v: Value | undefined): ColorMode | undefined {
  if (v?.tag !== Tag.keyword) return undefined;
  if (v.data === "monochrome") return "monochrome";
  return v.data === "color" || v.data === "auto" ? "color" : undefined;
}

/** Parse one `overrides` collection; PWG 5100.6 requires `pages` first. */
function override(col: Attribute[]): Override | undefined {
  const [first, ...rest] = col;
  if (first?.name !== "pages")
    throw new Invalid("Each overrides value must start with pages.");
  const pages = ranges(first);
  if (!pages) return undefined;
  ascending(pages, "overrides pages");
  const out: Override = { pages };
  for (const m of rest) {
    if (m.name === "document-numbers") {
      const docs = ranges(m);
      if (!docs) return undefined;
      ascending(docs, "overrides document-numbers");
      out.documents = docs;
    } else if (m.name === "print-color-mode" && m.values.length === 1) {
      const c = colorMode(m.values[0]);
      if (!c) return undefined;
      out.color = c;
    } else {
      return undefined;
    }
  }
  return out;
}

function intersects(a: readonly Range[], b: readonly Range[]): boolean {
  return a.some((x) => b.some((y) => x.lower <= y.upper && y.lower <= x.upper));
}

const everything: Range[] = [{ lower: 1, upper: 2 ** 31 - 1 }];

/** Parse `overrides`; overrides for the same pages of the same documents are invalid. */
function overrides(a: Attribute): Override[] | undefined {
  const out: Override[] = [];
  for (const v of a.values) {
    const o = Array.isArray(v.data) ? override(v.data) : undefined;
    if (!o) return undefined;
    for (const p of out)
      if (
        intersects(p.pages, o.pages) &&
        intersects(p.documents ?? everything, o.documents ?? everything)
      )
        throw new Invalid("overrides must not overlap.");
    out.push(o);
  }
  return out;
}

const ignored = new Set(["job-name", "ipp-attribute-fidelity"]);

function isValue(v: Value, tag: number, data: unknown): boolean {
  return v.tag === tag && v.data === data;
}

function sizeMatch(col: Attribute[]): Media | undefined {
  const x = num(find(col, "x-dimension"));
  const y = num(find(col, "y-dimension"));
  if (x === undefined || y === undefined) return undefined;
  return mediaList.find(
    (m) => Math.abs(m.x - x) <= mediaSlack && Math.abs(m.y - y) <= mediaSlack,
  );
}

function mediaColMatch(
  col: Attribute[],
  fallback: Media,
): { media: Media; margin: number } | undefined {
  let media: Media | undefined = fallback;
  let edge: number | undefined;
  for (const member of col) {
    const v = member.values[0];
    if (!v || member.values.length !== 1) return undefined;
    switch (member.name) {
      case "media-size":
        media = Array.isArray(v.data) ? sizeMatch(v.data) : undefined;
        break;
      case "media-key":
      case "media-size-name":
        media = mediaList.find((m) => m.key === v.data);
        break;
      case "media-source":
        if (v.data !== "main" && v.data !== "auto") return undefined;
        break;
      case "media-type":
        if (v.data !== "stationery" && v.data !== "auto") return undefined;
        break;
      case "media-bottom-margin":
      case "media-left-margin":
      case "media-right-margin":
      case "media-top-margin":
        if (v.data !== 0 && v.data !== margin) return undefined;
        edge = Math.max(edge ?? 0, v.data);
        break;
      default:
        return undefined;
    }
    if (!media) return undefined;
  }
  return { media, margin: edge ?? margin };
}

/**
 * Check job template attributes against the advertised capabilities.
 *
 * Returns the settings to apply and the attributes that cannot be honored, for the unsupported group.
 */
export function checkTemplate(
  job: readonly Attribute[],
  defaultMedia: Media,
): TemplateResult {
  const settings: JobSettings = { ...defaults, media: defaultMedia, margin };
  const unsupported: Attribute[] = [];
  try {
    for (const a of job)
      if (!apply(a, settings, defaultMedia)) unsupported.push(a);
  } catch (error) {
    if (error instanceof Invalid)
      return { settings, unsupported, invalid: error.message };
    throw error;
  }
  return { settings, unsupported };
}

/** Apply one job template attribute to `settings`; return false when it is not supported. */
function apply(
  a: Attribute,
  settings: JobSettings,
  defaultMedia: Media,
): boolean {
  {
    if (ignored.has(a.name)) return true;
    const v = a.values[0];
    const single = a.values.length === 1 && v !== undefined;
    let ok = false;
    switch (a.name) {
      case "copies": {
        const n = single && v.tag === Tag.integer ? v.data : undefined;
        ok = typeof n === "number" && n >= 1 && n <= maxCopies;
        if (ok) settings.copies = Number(n);
        break;
      }
      case "sides": {
        const k = single && v.tag === Tag.keyword ? v.data : undefined;
        const m = sidesList.find((x) => x === k);
        if (m) settings.sides = m;
        ok = m !== undefined;
        break;
      }
      case "multiple-document-handling": {
        const c =
          single && v.tag === Tag.keyword && typeof v.data === "string"
            ? collation[v.data]
            : undefined;
        if (c !== undefined) settings.collate = c;
        ok = c !== undefined;
        break;
      }
      case "page-ranges": {
        const r = ranges(a);
        if (r) {
          ascending(r, "page-ranges");
          settings.pages = r;
        }
        ok = r !== undefined;
        break;
      }
      case "overrides": {
        const o = overrides(a);
        if (o) settings.overrides = o;
        ok = o !== undefined;
        break;
      }
      case "media": {
        const m = single ? mediaList.find((x) => x.key === v.data) : undefined;
        if (m) settings.media = m;
        ok = m !== undefined;
        break;
      }
      case "media-col": {
        const m =
          single && Array.isArray(v.data)
            ? mediaColMatch(v.data, defaultMedia)
            : undefined;
        if (m) [settings.media, settings.margin] = [m.media, m.margin];
        ok = m !== undefined;
        break;
      }
      case "orientation-requested": {
        const o = single && v.tag === Tag.enum ? v.data : undefined;
        const m = orientations.find((x) => x === o);
        if (m) settings.orientation = m;
        ok = m !== undefined;
        break;
      }
      case "print-scaling": {
        const k = single && v.tag === Tag.keyword ? v.data : undefined;
        const m = scalings.find((x) => x === k);
        if (m) settings.scaling = m;
        ok = m !== undefined;
        break;
      }
      case "print-color-mode": {
        const c = single ? colorMode(v) : undefined;
        if (c) settings.color = c;
        ok = c !== undefined;
        break;
      }
      case "print-quality":
        ok = single && isValue(v, Tag.enum, 4);
        break;
      case "print-content-optimize":
      case "print-rendering-intent":
        ok = single && isValue(v, Tag.keyword, "auto");
        break;
      case "finishings":
        ok = single && isValue(v, Tag.enum, 3);
        break;
      case "output-bin":
        ok = single && isValue(v, Tag.keyword, "face-down");
        break;
      case "printer-resolution": {
        const d = single ? v.data : undefined;
        ok =
          typeof d === "object" &&
          d !== null &&
          "units" in d &&
          d.x === resolutionDpi &&
          d.y === resolutionDpi &&
          d.units === 3;
        break;
      }
      default:
        ok = false;
    }
    return ok;
  }
}
