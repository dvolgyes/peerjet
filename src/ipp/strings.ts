import type { Attribute, Message, Value } from "./codec.js";
import { Tag } from "./constants.js";

/** Octet limits of name(MAX) and text(MAX) values (RFC 8011 section 5.1). */
const limits = { name: 255, text: 1023 } as const;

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

function value(v: Value): Value {
  if (Array.isArray(v.data))
    return { tag: v.tag, data: v.data.map((a) => attribute(a)) };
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

function attribute(a: Attribute): Attribute {
  return { name: a.name, values: a.values.map((v) => value(v)) };
}

/** Return a copy of a response whose name and text values all pass `safe`, collections included. */
export function conform(msg: Message): Message {
  return {
    ...msg,
    groups: msg.groups.map((g) => ({
      tag: g.tag,
      attrs: g.attrs.map((a) => attribute(a)),
    })),
  };
}
