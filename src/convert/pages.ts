import type { Range } from "../ipp/codec.js";
import type { JobSettings } from "../ipp/template.js";
import { type Converted, settingsError } from "./types.js";

function within(ranges: readonly Range[], n: number): boolean {
  return ranges.some((r) => r.lower <= n && n <= r.upper);
}

/** Return whether `page-ranges` selects input page `n`, counted from 1. */
export function chosen(s: JobSettings, n: number): boolean {
  return !s.pages || within(s.pages, n);
}

/** Return the input pages (from 1) of a `count`-page document that `page-ranges` selects. */
export function selected(s: JobSettings, count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1).filter((n) =>
    chosen(s, n),
  );
}

/** Return whether input page `n` of the job's only document prints in monochrome. */
export function gray(s: JobSettings, n: number): boolean {
  const o = s.overrides?.find(
    (x) =>
      x.color !== undefined &&
      within(x.pages, n) &&
      (!x.documents || within(x.documents, 1)),
  );
  return (o?.color ?? s.color) === "monochrome";
}

function perSheet(s: JobSettings): number {
  return s.sides === "one-sided" ? 1 : 2;
}

/**
 * Return the output order of `count` selected pages as indexes into them.
 *
 * Collated copies repeat the whole set; uncollated copies repeat each sheet, as RFC 8011 5.2.4 describes.
 */
export function order(
  s: JobSettings,
  count: number,
  copies = s.copies,
): number[] {
  const set = Array.from({ length: count }, (_, i) => i);
  if (s.collate) return Array.from({ length: copies }, () => set).flat();
  const size = perSheet(s);
  const out: number[] = [];
  for (let i = 0; i < count; i += size) {
    const sheet = set.slice(i, i + size);
    for (let c = 0; c < copies; c++) out.push(...sheet);
  }
  return out;
}

/** Return the media sheets that `copies` copies of `count` pages use. */
export function sheets(
  s: JobSettings,
  count: number,
  copies = s.copies,
): number {
  return copies * Math.ceil(count / perSheet(s));
}

/** Return the job failure for `page-ranges` that select none of `count` pages. */
export function noPages(count: number): Converted {
  return settingsError(`page-ranges select none of the ${count} pages`);
}
