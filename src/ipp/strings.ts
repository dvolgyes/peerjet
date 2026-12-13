import type { Attribute, Message, Value } from "./codec.js";
import { Tag } from "./constants.js";

/** Octet limits of name(MAX) and text(MAX) values (RFC 8011 section 5.1). */
const limits = { name: 255, text: 1023 } as const;

/** Octet limits of uri and mimeMediaType values (RFC 8011 sections 5.1.6 and 5.1.10). */
const maxUri = 1023;
const maxMime = 255;

type Kind = keyof typeof limits;

const kinds = new Map<number, Kind>([
  [Tag.name, "name"],
  [Tag.nameWithLanguage, "name"],
  [Tag.text, "text"],
  [Tag.textWithLanguage, "text"],
]);

const breaks = new Set(["\t", "\n", "\r"]);

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function allowed(c: string, kind: Kind): boolean {
  const code = c.codePointAt(0)!;
  if (code >= 0x20 && code !== 0x7f) return true;
  return kind === "text" && breaks.has(c);
}

/**
 * Make a string fit for a returned name or text value (PWG 5100.14 sections 8.1, 8.3 and 13.1).
 *
 * Removes C0 controls and DEL (text keeps CR, LF and HT), composes to NFC as RFC 5198 asks,
 * and truncates to `max` UTF-8 octets at the end of a whole grapheme cluster.
 */
export function safe(
  s: string,
  kind: Kind,
  max: number = limits[kind],
): string {
  let kept = "";
  for (const c of s) if (allowed(c, kind)) kept += c;
  const clean = kept.normalize("NFC");
  if (Buffer.byteLength(clean, "utf8") <= max) return clean;
  let out = "";
  let size = 0;
  for (const { segment } of graphemes.segment(clean)) {
    size += Buffer.byteLength(segment, "utf8");
    if (size > max) break;
    out += segment;
  }
  return out;
}

/**
 * Shorten a URI to `max` octets so that it stays a valid URI (PWG 5100.14 section 13.2).
 *
 * Removes the fragment, then the query, then path components from the end; returns undefined when even the scheme
 * and authority are too long.
 */
export function uri(s: string, max = maxUri): string | undefined {
  const fits = (u: string) => Buffer.byteLength(u, "utf8") <= max;
  if (fits(s)) return s;
  let u = s.replace(/[?#].*$/su, "");
  const start = u.indexOf("://");
  const root = start === -1 ? u.indexOf(":") + 1 : u.indexOf("/", start + 3);
  if (root <= 0) return fits(u) ? u : undefined;
  while (!fits(u) && u.lastIndexOf("/") >= root)
    u = u.slice(0, u.lastIndexOf("/"));
  return fits(u) ? u : undefined;
}

/**
 * Shorten a MIME media type to `max` octets by removing its parameters (PWG 5100.14 section 13.3).
 *
 * Returns undefined when the type and subtype alone are too long.
 */
export function mime(s: string, max = maxMime): string | undefined {
  const fits = (m: string) => Buffer.byteLength(m, "utf8") <= max;
  if (fits(s)) return s;
  const bare = s.split(";")[0]!.trim();
  return fits(bare) ? bare : undefined;
}

function value(v: Value): Value | undefined {
  if (Array.isArray(v.data))
    return { tag: v.tag, data: v.data.flatMap((a) => attribute(a) ?? []) };
  if (typeof v.data === "string" && v.tag === Tag.uri) {
    const u = uri(v.data);
    return u === undefined ? undefined : { tag: v.tag, data: u };
  }
  if (typeof v.data === "string" && v.tag === Tag.mimeMediaType) {
    const m = mime(v.data);
    return m === undefined ? undefined : { tag: v.tag, data: m };
  }
  const kind = kinds.get(v.tag);
  if (!kind) return v;
  if (typeof v.data === "string")
    return { tag: v.tag, data: safe(v.data, kind) };
  if (v.data && typeof v.data === "object" && "text" in v.data)
    return {
      tag: v.tag,
      data: { lang: v.data.lang, text: safe(v.data.text, kind) },
    };
  return v;
}

/** Return `a` with conforming values, or undefined when every value was discarded. */
function attribute(a: Attribute): Attribute | undefined {
  const values = a.values.flatMap((v) => value(v) ?? []);
  return values.length > 0 ? { name: a.name, values } : undefined;
}

/**
 * Return a copy of a response whose string values fit their syntax, collections included.
 *
 * Name and text values pass `safe`; URI and MIME values are shortened, and an attribute whose values were all
 * discarded is left out.
 */
export function conform(msg: Message): Message {
  return {
    ...msg,
    groups: msg.groups.map((g) => ({
      tag: g.tag,
      attrs: g.attrs.flatMap((a) => attribute(a) ?? []),
    })),
  };
}
