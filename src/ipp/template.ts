import { find, num } from "./attrs.js";
import type { Attribute, Value } from "./codec.js";
import { Tag } from "./constants.js";
import {
  margin,
  maxCopies,
  type Media,
  mediaList,
  resolutionDpi,
} from "./printer.js";

/** Job settings that the converters use. */
export interface JobSettings {
  media: Media;
  landscape: boolean;
  copies: number;
  /** Largest edge margin in hundredths of millimetres. */
  margin: number;
}

export interface TemplateResult {
  settings: JobSettings;
  unsupported: Attribute[];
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
    (m) => Math.abs(m.x - x) <= 100 && Math.abs(m.y - y) <= 100,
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
  const settings: JobSettings = {
    media: defaultMedia,
    landscape: false,
    copies: 1,
    margin,
  };
  const unsupported: Attribute[] = [];
  for (const a of job) {
    if (ignored.has(a.name)) continue;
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
      case "sides":
        ok = single && isValue(v, Tag.keyword, "one-sided");
        break;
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
      case "orientation-requested":
        ok = single && v.tag === Tag.enum && (v.data === 3 || v.data === 4);
        settings.landscape = ok && v?.data === 4;
        break;
      case "print-color-mode":
        ok =
          single &&
          v.tag === Tag.keyword &&
          ["auto", "color", "monochrome"].includes(String(v.data));
        break;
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
    if (!ok) unsupported.push(a);
  }
  return { settings, unsupported };
}
