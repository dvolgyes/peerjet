/**
 * The marks that the station page keeps for one hour in the tab's session storage (`PLAN.md`, question 27): the
 * operator's decisions, so that a reloaded station answers its senders from them, and the hash of each file whose
 * print the operator started, so that the station warns before a second print of the same file.
 */

import {
  count,
  fields,
  isToken,
  member,
  text,
} from "peer-file-send/core/check.js";
import { sha256 } from "peer-file-send/core/digest.js";
import type { Decision } from "./queue.js";
import { limits, type Outcome, outcomes } from "./protocol.js";

export const hour = 3_600_000;

/** The most marks kept; the oldest leave first. */
const most = 1000;

export type Mark = {
  readonly token: string;
  readonly file: number;
  /** When the first part of the mark was made; the mark leaves an hour later. */
  readonly at: number;
  /** The SHA-256 of the file, in hex: the operator started its print. */
  readonly hash?: string;
  readonly outcome?: Outcome;
  readonly reason?: string;
};

/** The SHA-256 of `data`, in lowercase hex. */
export async function digest(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = await sha256(data);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fresh(marks: readonly Mark[], now: number): Mark[] {
  return marks.filter((m) => m.at <= now && now - m.at < hour).slice(-most);
}

function mark(value: unknown): Mark | undefined {
  const v = fields(value);
  if (v === undefined || !isToken(v.token) || !count(v.file) || !count(v.at))
    return undefined;
  const { token, file, at, hash, outcome, reason } = v;
  if (
    hash !== undefined &&
    !(typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))
  )
    return undefined;
  if (outcome !== undefined && !member(outcomes, outcome)) return undefined;
  if (
    reason !== undefined &&
    (outcome === undefined || !text(reason, limits.reason))
  )
    return undefined;
  return {
    token,
    file,
    at,
    ...(hash === undefined ? {} : { hash }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** The valid marks of the last hour in stored text; text that is not JSON gives none. */
export function parse(stored: string | null, now: number): Mark[] {
  if (stored === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return fresh(
    value.flatMap((v: unknown) => mark(v) ?? []),
    now,
  );
}

/** The marks with `part` added to the mark of its file, which keeps its first time; old marks leave. */
export function add(
  marks: readonly Mark[],
  part: Omit<Mark, "at">,
  now: number,
): Mark[] {
  const same = (m: Mark) => m.token === part.token && m.file === part.file;
  const old = marks.find(same);
  const next =
    old === undefined
      ? [...marks, { ...part, at: now }]
      : marks.map((m) => (same(m) ? { ...m, ...part } : m));
  return fresh(next, now);
}

/** When the operator first started a print of the file with `hash` in the last hour. */
export function printed(
  marks: readonly Mark[],
  hash: string,
  now: number,
): number | undefined {
  return fresh(marks, now).find((m) => m.hash === hash)?.at;
}

/** The stored decisions, for the station queue. */
export function decisions(marks: readonly Mark[]): Decision[] {
  return marks.flatMap(({ token, file, outcome, reason }) =>
    outcome === undefined
      ? []
      : [{ token, file, outcome, ...(reason === undefined ? {} : { reason }) }],
  );
}
