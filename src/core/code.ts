/**
 * The station code and words, derived from the station's Trystero user ID (ADR 0002).
 * A sender treats a peer as the station only when the peer's verified user ID gives the sender's address.
 */

import { bitsOf, fromBytes, fromPhrase } from "peer-file-send/core/id.js";
import { words as list } from "peer-file-send/core/words.js";

/** A 64- or 128-bit code, or 8 words from the peer-file-send list. */
export type Form = 64 | 128 | "words";

export type Address =
  | { readonly kind: "code"; readonly id: string }
  | { readonly kind: "words"; readonly words: readonly string[] };

const tag = "peerjet station code v1:";
export const count = 8;

async function digest(user: string): Promise<Uint8Array> {
  const data = new TextEncoder().encode(tag + user);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

/**
 * The words are the first 8 digits, in base 1662 (the list size), of the first 128 digest bits: about 85.6 bits,
 * with a bias below 2^-42.
 */
function spell(bytes: Uint8Array): string[] {
  let n = 0n;
  for (const byte of bytes.subarray(0, 16)) n = (n << 8n) | BigInt(byte);
  const base = BigInt(list.length);
  return Array.from({ length: count }, () => {
    const word = list[Number(n % base)];
    n /= base;
    if (word === undefined) throw new RangeError("word index past the list");
    return word;
  });
}

/** The address that the station with user ID `user` has in `form`. */
export async function address(user: string, form: Form): Promise<Address> {
  const bytes = await digest(user);
  return form === "words"
    ? { kind: "words", words: spell(bytes) }
    : { kind: "code", id: await fromBytes(bytes.subarray(0, form / 8)) };
}

/** The canonical room ID: the code itself, or the peer-file-send ID of the phrase. */
export async function room(at: Address): Promise<string> {
  if (at.kind === "code") return at.id;
  const parsed = await fromPhrase(at.words.join(" "));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.id;
}

/** The form of an address; undefined for a code of a size that a station never has. */
export function formOf(at: Address): Form | undefined {
  return at.kind === "words" ? "words" : bitsOf(at.id);
}

/** True when the station with user ID `user` has the address `at`. */
export async function matches(at: Address, user: string): Promise<boolean> {
  const form = formOf(at);
  if (form === undefined) return false;
  const own = await address(user, form);
  return own.kind === "code" && at.kind === "code"
    ? own.id === at.id
    : own.kind === "words" &&
        at.kind === "words" &&
        own.words.join(" ") === at.words.join(" ");
}
