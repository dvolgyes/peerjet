/**
 * The station code and words, derived from the station's Trystero user ID (ADR 0002).
 * A sender treats a peer as the station only when the peer's verified user ID gives the sender's address.
 */

import { bitsOf, fromBytes, fromPhrase } from "peer-file-send/core/id.js";
import { words as list } from "peer-file-send/core/words.js";

/** A 128-bit code, or 10 words from the peer-file-send list. */
export type Form = 128 | "words";

export type Address =
  | { readonly kind: "code"; readonly id: string }
  | { readonly kind: "words"; readonly words: readonly string[] };

const tag = "peerjet station code v1:";
const salt = "peerjet station words v1";
const rounds = 600_000;
export const count = 10;

async function digest(user: string): Promise<Uint8Array> {
  const data = new TextEncoder().encode(tag + user);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

/**
 * A 256-bit PBKDF2-SHA256 key of the user ID. The rounds add about 19 bits of work to the 107 bits of the words, for
 * a peer that makes keys until one gives the words of a station.
 */
async function stretch(user: string): Promise<Uint8Array> {
  const text = new TextEncoder();
  const base = await crypto.subtle.importKey(
    "raw",
    text.encode(user),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: text.encode(salt),
      iterations: rounds,
    },
    base,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * The words are the first 10 digits, in base 1662 (the list size), of a 256-bit key: about 107 bits, with a bias
 * below 2^-149.
 */
function spell(bytes: Uint8Array): string[] {
  let n = 0n;
  for (const byte of bytes) n = (n << 8n) | BigInt(byte);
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
  return form === "words"
    ? { kind: "words", words: spell(await stretch(user)) }
    : {
        kind: "code",
        id: await fromBytes((await digest(user)).subarray(0, 16)),
      };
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
  if (at.kind === "words") return "words";
  return bitsOf(at.id) === 128 ? 128 : undefined;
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

/** The address as a link fragment value: the code, or the words joined by hyphens. */
export function value(at: Address): string {
  return at.kind === "code" ? at.id : at.words.join("-");
}
