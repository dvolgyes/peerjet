/**
 * Station protocol v1: control messages between a print station and its senders (`PLAN.md`).
 * Each validator returns a new object with only the known fields, or `undefined`.
 * The file bytes travel on the peer-file-send data channel, which has its own messages.
 */

import {
  count,
  type Fields,
  fields,
  isToken,
  member,
  text,
} from "peer-file-send/core/check.js";

export { token } from "peer-file-send/core/check.js";

export const version = 1;

export const limits = {
  /** Longest file name, in UTF-16 code units. */
  name: 255,
  /** Longest station or sender display name. */
  label: 64,
  reason: 200,
  /** Longest message that a sender adds to a file. */
  note: 300,
} as const;

export const kinds = ["pdf", "jpeg", "png"] as const;
export type Kind = (typeof kinds)[number];

export const outcomes = ["printed", "declined", "failed"] as const;
export type Outcome = (typeof outcomes)[number];

type Hello =
  | {
      readonly type: "hello";
      readonly version: number;
      readonly role: "station";
      readonly name?: string;
    }
  | {
      readonly type: "hello";
      readonly version: number;
      readonly role: "sender";
      readonly token: string;
      readonly name?: string;
    };

/** `file` is a number that the sender picks and never reuses for another file; `note` is the sender's message. */
export type Offer = {
  readonly type: "offer";
  readonly file: number;
  readonly name: string;
  readonly bytes: number;
  readonly kind: Kind;
  readonly note?: string;
};

type Result = {
  readonly type: "result";
  readonly file: number;
  readonly outcome: Outcome;
  readonly reason?: string;
};

export type Control =
  | Hello
  | Offer
  | Result
  | { readonly type: "accept" | "held" | "cancel"; readonly file: number }
  | { readonly type: "refuse"; readonly file: number; readonly reason: string }
  | { readonly type: "busy" };

function hello(m: Fields): Hello | undefined {
  const { version: v, role, name, token: t } = m;
  if (!count(v)) return undefined;
  if (name !== undefined && !text(name, limits.label)) return undefined;
  const label = name === undefined ? {} : { name };
  if (role === "station" && t === undefined)
    return { type: "hello", version: v, role, ...label };
  if (role === "sender" && isToken(t))
    return { type: "hello", version: v, role, token: t, ...label };
  return undefined;
}

function offer(m: Fields): Offer | undefined {
  const { file, name, bytes, kind, note } = m;
  if (
    !count(file) ||
    !text(name, limits.name) ||
    !count(bytes) ||
    !member(kinds, kind)
  )
    return undefined;
  if (note === undefined) return { type: "offer", file, name, bytes, kind };
  return text(note, limits.note)
    ? { type: "offer", file, name, bytes, kind, note }
    : undefined;
}

function result(m: Fields): Result | undefined {
  const { file, outcome, reason } = m;
  if (!count(file) || !member(outcomes, outcome)) return undefined;
  if (reason === undefined) return { type: "result", file, outcome };
  return text(reason, limits.reason)
    ? { type: "result", file, outcome, reason }
    : undefined;
}

export function control(value: unknown): Control | undefined {
  const m = fields(value);
  if (m === undefined) return undefined;
  switch (m.type) {
    case "hello":
      return hello(m);
    case "offer":
      return offer(m);
    case "result":
      return result(m);
    case "accept":
    case "held":
    case "cancel":
      return count(m.file) ? { type: m.type, file: m.file } : undefined;
    case "refuse":
      return count(m.file) && text(m.reason, limits.reason)
        ? { type: "refuse", file: m.file, reason: m.reason }
        : undefined;
    case "busy":
      return { type: "busy" };
    default:
      return undefined;
  }
}
