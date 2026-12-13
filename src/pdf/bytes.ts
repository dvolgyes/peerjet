/** Encode text whose characters are all below U+0100 as Latin-1 bytes. */
export function latin1(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

/** Decode bytes `start` to `end` as Latin-1 text. */
export function text(b: Uint8Array, start = 0, end = b.length): string {
  return String.fromCharCode(...b.subarray(start, end));
}

/** Join byte arrays into one. */
export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Return a view that reads integers from the bytes of `b`. */
export function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}
