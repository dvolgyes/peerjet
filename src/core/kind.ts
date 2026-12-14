import type { Kind } from "./protocol.js";

/** The name of each kind for people. */
export const names: Readonly<Record<Kind, string>> = {
  pdf: "PDF",
  jpeg: "JPEG",
  png: "PNG",
};

const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pdf = new TextEncoder().encode("%PDF-");

function at(head: Uint8Array, start: number, sign: ArrayLike<number>) {
  if (start + sign.length > head.length) return false;
  for (let i = 0; i < sign.length; i++)
    if (head[start + i] !== sign[i]) return false;
  return true;
}

/**
 * The kind of a document from its leading bytes; the file name and type are not trusted. A PDF header may follow
 * up to 1019 bytes of other data, as PDF readers allow.
 */
export function kindOf(head: Uint8Array): Kind | undefined {
  if (at(head, 0, png)) return "png";
  if (at(head, 0, [0xff, 0xd8, 0xff])) return "jpeg";
  const end = Math.min(head.length, 1024) - pdf.length;
  for (let i = 0; i <= end; i++) if (at(head, i, pdf)) return "pdf";
  return undefined;
}
