import { Group, Tag } from "./constants.js";

export interface Resolution {
  x: number;
  y: number;
  units: number;
}

export interface Range {
  lower: number;
  upper: number;
}

export interface LangText {
  lang: string;
  text: string;
}

export type Data =
  | number
  | boolean
  | string
  | Buffer
  | Date
  | Resolution
  | Range
  | LangText
  | Attribute[]
  | null;

export interface Value {
  tag: number;
  data: Data;
}

export interface Attribute {
  name: string;
  values: Value[];
}

export interface AttrGroup {
  tag: number;
  attrs: Attribute[];
}

/** One IPP request or response; `code` is the operation id or the status code. */
export interface Message {
  major: number;
  minor: number;
  code: number;
  id: number;
  groups: AttrGroup[];
}

export type Decoded =
  | { kind: "ok"; msg: Message; offset: number }
  | { kind: "more" }
  | { kind: "error"; reason: string };

const maxDepth = 8;

class Truncated extends Error {}

class Malformed extends Error {}

/** Bounds-checked big-endian reader that signals truncation separately from malformed data. */
class Cursor {
  pos = 0;
  private readonly buf: Buffer;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  take(n: number): Buffer {
    if (this.pos + n > this.buf.length) throw new Truncated();
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  u8(): number {
    return this.take(1).readUInt8(0);
  }

  u16(): number {
    return this.take(2).readUInt16BE(0);
  }
}

function isStringTag(tag: number): boolean {
  return tag >= 0x40 && tag <= 0x5f;
}

function decodeDate(b: Buffer): Date {
  const sign = String.fromCodePoint(b.readUInt8(8)) === "-" ? -1 : 1;
  const offset = sign * (b.readUInt8(9) * 60 + b.readUInt8(10));
  const utc = Date.UTC(
    b.readUInt16BE(0),
    b.readUInt8(2) - 1,
    b.readUInt8(3),
    b.readUInt8(4),
    b.readUInt8(5),
    b.readUInt8(6),
    b.readUInt8(7) * 100,
  );
  return new Date(utc - offset * 60_000);
}

function decodeLangText(b: Buffer): LangText {
  const c = new Cursor(b);
  const lang = c.take(c.u16()).toString("utf8");
  const text = c.take(c.u16()).toString("utf8");
  if (c.pos !== b.length)
    throw new Malformed("trailing bytes in text with language");
  return { lang, text };
}

function expectLength(tag: number, b: Buffer, n: number): void {
  if (b.length !== n) {
    throw new Malformed(
      `value tag 0x${tag.toString(16)} needs ${n} bytes, got ${b.length}`,
    );
  }
}

function decodeValue(tag: number, b: Buffer): Data {
  if (tag >= 0x10 && tag <= 0x1f) return null;
  switch (tag) {
    case Tag.integer:
    case Tag.enum:
      expectLength(tag, b, 4);
      return b.readInt32BE(0);
    case Tag.boolean:
      expectLength(tag, b, 1);
      if (b[0]! > 1) throw new Malformed("boolean value is not 0 or 1");
      return b[0] === 1;
    case Tag.dateTime:
      expectLength(tag, b, 11);
      return decodeDate(b);
    case Tag.resolution:
      expectLength(tag, b, 9);
      return { x: b.readInt32BE(0), y: b.readInt32BE(4), units: b.readInt8(8) };
    case Tag.rangeOfInteger:
      expectLength(tag, b, 8);
      return { lower: b.readInt32BE(0), upper: b.readInt32BE(4) };
    case Tag.textWithLanguage:
    case Tag.nameWithLanguage:
      return decodeLangText(b);
    default:
      if (tag === Tag.extension)
        throw new Malformed("extension value tags are not supported");
      return isStringTag(tag) ? b.toString("utf8") : Buffer.from(b);
  }
}

function readCollection(c: Cursor, depth: number): Attribute[] {
  if (depth > maxDepth) throw new Malformed("collection nesting is too deep");
  const members: Attribute[] = [];
  let member: Attribute | undefined;
  for (;;) {
    const tag = c.u8();
    c.take(c.u16());
    const raw = c.take(c.u16());
    if (tag === Tag.endCollection) return members;
    if (tag === Tag.memberAttrName) {
      member = { name: raw.toString("utf8"), values: [] };
      members.push(member);
      continue;
    }
    if (tag < 0x10) throw new Malformed("delimiter tag inside a collection");
    if (!member) throw new Malformed("collection value without a member name");
    const data =
      tag === Tag.begCollection
        ? readCollection(c, depth + 1)
        : decodeValue(tag, raw);
    member.values.push({ tag, data });
  }
}

function parse(buf: Buffer): { msg: Message; offset: number } {
  const c = new Cursor(buf);
  const head = c.take(8);
  const msg: Message = {
    major: head.readUInt8(0),
    minor: head.readUInt8(1),
    code: head.readUInt16BE(2),
    id: head.readInt32BE(4),
    groups: [],
  };
  let group: AttrGroup | undefined;
  let last: Attribute | undefined;
  for (;;) {
    const tag = c.u8();
    if (tag === Group.end) return { msg, offset: c.pos };
    if (tag < 0x10) {
      if (tag === 0) throw new Malformed("reserved delimiter tag 0x00");
      group = { tag, attrs: [] };
      msg.groups.push(group);
      last = undefined;
      continue;
    }
    if (!group) throw new Malformed("attribute before the first group tag");
    const name = c.take(c.u16()).toString("utf8");
    const raw = c.take(c.u16());
    if (tag === Tag.endCollection || tag === Tag.memberAttrName) {
      throw new Malformed("collection tag outside a collection");
    }
    const data =
      tag === Tag.begCollection ? readCollection(c, 1) : decodeValue(tag, raw);
    if (name === "") {
      if (!last) throw new Malformed("additional value without an attribute");
      last.values.push({ tag, data });
    } else {
      last = { name, values: [{ tag, data }] };
      group.attrs.push(last);
    }
  }
}

/**
 * Decode an IPP message header and its attribute groups from the start of `buf`.
 *
 * Parsing is structural: `offset` points after the end-of-attributes tag, where document data starts.
 * Returns `more` when `buf` ends before that tag, so callers can feed a growing buffer.
 */
export function decode(buf: Buffer): Decoded {
  try {
    const { msg, offset } = parse(buf);
    return { kind: "ok", msg, offset };
  } catch (error) {
    if (error instanceof Truncated) return { kind: "more" };
    if (error instanceof Malformed)
      return { kind: "error", reason: error.message };
    throw error;
  }
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function chunk(tag: number, name: string, value: Buffer): Buffer[] {
  const n = Buffer.from(name, "utf8");
  if (n.length > 0xffff || value.length > 0xffff)
    throw new RangeError(`attribute ${name} is too long`);
  return [Buffer.of(tag), u16(n.length), n, u16(value.length), value];
}

function encodeDate(d: Date): Buffer {
  const b = Buffer.alloc(11);
  b.writeUInt16BE(d.getUTCFullYear(), 0);
  b.writeUInt8(d.getUTCMonth() + 1, 2);
  b.writeUInt8(d.getUTCDate(), 3);
  b.writeUInt8(d.getUTCHours(), 4);
  b.writeUInt8(d.getUTCMinutes(), 5);
  b.writeUInt8(d.getUTCSeconds(), 6);
  b.writeUInt8(Math.floor(d.getUTCMilliseconds() / 100), 7);
  b.write("+", 8, "ascii");
  return b;
}

function encodeData(data: Data): Buffer {
  if (data === null) return Buffer.alloc(0);
  if (typeof data === "number") {
    const b = Buffer.alloc(4);
    b.writeInt32BE(data);
    return b;
  }
  if (typeof data === "boolean") return Buffer.of(data ? 1 : 0);
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Date) return encodeDate(data);
  if (Array.isArray(data))
    throw new TypeError("collections are encoded separately");
  if ("units" in data) {
    const b = Buffer.alloc(9);
    b.writeInt32BE(data.x, 0);
    b.writeInt32BE(data.y, 4);
    b.writeInt8(data.units, 8);
    return b;
  }
  if ("lower" in data) {
    const b = Buffer.alloc(8);
    b.writeInt32BE(data.lower, 0);
    b.writeInt32BE(data.upper, 4);
    return b;
  }
  const lang = Buffer.from(data.lang, "utf8");
  const text = Buffer.from(data.text, "utf8");
  return Buffer.concat([u16(lang.length), lang, u16(text.length), text]);
}

function encodeValue(out: Buffer[], name: string, v: Value): void {
  if (!Array.isArray(v.data)) {
    out.push(...chunk(v.tag, name, encodeData(v.data)));
    return;
  }
  out.push(...chunk(Tag.begCollection, name, Buffer.alloc(0)));
  for (const member of v.data) {
    out.push(
      ...chunk(Tag.memberAttrName, "", Buffer.from(member.name, "utf8")),
    );
    for (const mv of member.values) encodeValue(out, "", mv);
  }
  out.push(...chunk(Tag.endCollection, "", Buffer.alloc(0)));
}

/** Encode an IPP message, including the end-of-attributes tag. */
export function encode(msg: Message): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt8(msg.major, 0);
  head.writeUInt8(msg.minor, 1);
  head.writeUInt16BE(msg.code, 2);
  head.writeInt32BE(msg.id, 4);
  const out: Buffer[] = [head];
  for (const g of msg.groups) {
    out.push(Buffer.of(g.tag));
    for (const a of g.attrs) {
      a.values.forEach((v, i) => {
        encodeValue(out, i === 0 ? a.name : "", v);
      });
    }
  }
  out.push(Buffer.of(Group.end));
  return Buffer.concat(out);
}
