import type {
  Attribute,
  AttrGroup,
  Data,
  Message,
  Range,
  Resolution,
} from "./codec.js";
import { Tag } from "./constants.js";

function make(name: string, tag: number, data: Data[]): Attribute {
  return { name, values: data.map((d) => ({ tag, data: d })) };
}

/** Builders for typed attributes; each takes the attribute name and one or more values. */
export const attr = {
  keyword: (name: string, ...v: string[]) => make(name, Tag.keyword, v),
  integer: (name: string, ...v: number[]) => make(name, Tag.integer, v),
  enum: (name: string, ...v: number[]) => make(name, Tag.enum, v),
  boolean: (name: string, v: boolean) => make(name, Tag.boolean, [v]),
  text: (name: string, ...v: string[]) => make(name, Tag.text, v),
  name: (name: string, ...v: string[]) => make(name, Tag.name, v),
  uri: (name: string, ...v: string[]) => make(name, Tag.uri, v),
  uriScheme: (name: string, ...v: string[]) => make(name, Tag.uriScheme, v),
  charset: (name: string, ...v: string[]) => make(name, Tag.charset, v),
  language: (name: string, ...v: string[]) =>
    make(name, Tag.naturalLanguage, v),
  mime: (name: string, ...v: string[]) => make(name, Tag.mimeMediaType, v),
  date: (name: string, v: Date) => make(name, Tag.dateTime, [v]),
  resolution: (name: string, ...v: Resolution[]) =>
    make(name, Tag.resolution, v),
  range: (name: string, ...v: Range[]) => make(name, Tag.rangeOfInteger, v),
  collection: (name: string, ...v: Attribute[][]) =>
    make(name, Tag.begCollection, v),
  octets: (name: string, ...v: Buffer[]) => make(name, Tag.octetString, v),
  outOfBand: (name: string, tag: number) => make(name, tag, [null]),
};

/** Return the attribute called `name` in `attrs`. */
export function find(
  attrs: readonly Attribute[],
  name: string,
): Attribute | undefined {
  return attrs.find((a) => a.name === name);
}

/** Return the attribute called `name` in the first group with tag `group`. */
export function findIn(
  msg: Message,
  group: number,
  name: string,
): Attribute | undefined {
  const g = msg.groups.find((x) => x.tag === group);
  return g ? find(g.attrs, name) : undefined;
}

/** Return the first value of `a` when it is a string, otherwise `undefined`. */
export function str(a: Attribute | undefined): string | undefined {
  const d = a?.values[0]?.data;
  if (typeof d === "string") return d;
  if (d && typeof d === "object" && "text" in d) return d.text;
  return undefined;
}

/** Return the first value of `a` when it is a number, otherwise `undefined`. */
export function num(a: Attribute | undefined): number | undefined {
  const d = a?.values[0]?.data;
  return typeof d === "number" ? d : undefined;
}

/** Return the first value of `a` when it is a boolean, otherwise `undefined`. */
export function bool(a: Attribute | undefined): boolean | undefined {
  const d = a?.values[0]?.data;
  return typeof d === "boolean" ? d : undefined;
}

/** Return all string values of `a`. */
export function strs(a: Attribute | undefined): string[] {
  return (a?.values ?? []).flatMap((v) =>
    typeof v.data === "string" ? [v.data] : [],
  );
}

/** Return the attributes of the first group with tag `group`, or an empty list. */
export function groupAttrs(msg: Message, group: number): Attribute[] {
  return msg.groups.find((g) => g.tag === group)?.attrs ?? [];
}

/** Build a group, omitting it when empty is not allowed by the caller. */
export function group(tag: number, attrs: Attribute[]): AttrGroup {
  return { tag, attrs };
}
