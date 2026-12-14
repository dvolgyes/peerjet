/**
 * The page fragment: `#VALUE` is a sender link, and no fragment is the home view. VALUE is a station code, or the
 * station words joined by hyphens. The fragment never reaches a server. Only the command line keeps a station code, so an
 * old kept link (`#station=VALUE`) is an error.
 */

import { bitsOf, understand } from "peer-file-send/core/id.js";
import { type Address, count, formOf } from "../core/code.js";

export type Fragment =
  | { readonly kind: "home" }
  | { readonly kind: "sender"; readonly at: Address }
  | { readonly kind: "error"; readonly error: string };

const mark = "station=";

/** The error for an old kept station link. */
export const kept =
  "Kept station links work only in the command line now. Open a new station.";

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
  if (text.startsWith(mark)) return { kind: "error", error: kept };
  const found = await parse(text);
  if ("error" in found) return { kind: "error", error: found.error };
  return { kind: "sender", at: found.at };
}

/** The fragment value of an address. */
export function value(at: Address): string {
  return at.kind === "code" ? at.id : at.words.join("-");
}
