/**
 * The page fragment: `#station=VALUE` reopens a kept station, `#VALUE` is a sender link, and no fragment is the home
 * view. VALUE is a station code, or the station words joined by hyphens. The fragment never reaches a server.
 */

import { bitsOf, understand } from "peer-file-send/core/id.js";
import { type Address, count, formOf } from "../core/code.js";

export type Fragment =
  | { readonly kind: "home" }
  | { readonly kind: "station" | "sender"; readonly at: Address }
  | { readonly kind: "error"; readonly error: string };

const mark = "station=";

/** The address in a code, a link or a phrase, or the reason that it has none. */
export async function parse(
  text: string,
): Promise<{ at: Address } | { error: string }> {
  const found = await understand(text);
  switch (found.kind) {
    case "code": {
      const at = { kind: "code", id: found.id } as const;
      return formOf(at) === undefined
        ? { error: `A station code has 128 bits, not ${bitsOf(found.id)}.` }
        : { at };
    }
    case "words":
      return found.words.length === count
        ? { at: { kind: "words", words: found.words } }
        : {
            error: `A station phrase has ${count} words, not ${found.words.length}.`,
          };
    case "empty":
      return { error: "The station code is empty." };
  }
  return { error: found.error };
}

/** Reads `location.hash`, with or without its "#". */
export async function read(hash: string): Promise<Fragment> {
  const text = hash.replace(/^#/, "");
  if (text === "") return { kind: "home" };
  const own = text.startsWith(mark);
  const found = await parse(own ? text.slice(mark.length) : text);
  if ("error" in found) return { kind: "error", error: found.error };
  return { kind: own ? "station" : "sender", at: found.at };
}

/** The fragment value of an address. */
export function value(at: Address): string {
  return at.kind === "code" ? at.id : at.words.join("-");
}

/** The fragment that keeps the station at `at`. */
export function kept(at: Address): string {
  return `#${mark}${value(at)}`;
}
