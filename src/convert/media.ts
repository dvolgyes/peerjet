import type { JobSettings } from "../ipp/template.js";

/** Largest difference in hundredths of millimetres between two edges of the same media size. */
export const mediaSlack = 100;

/** Where a document page goes on the job media. */
export interface Position {
  /** The media size in points, turned to the shape of the document. */
  size: [number, number];
  /** The scale factor of the document. */
  k: number;
  /** The lower left corner of the scaled document on the media. */
  at: [number, number];
}

/** Convert hundredths of a millimetre to PDF points. */
function pt(hmm: number): number {
  return (hmm / 2540) * 72;
}

/** Return the job media size in points, landscape when `wide`. */
function sheet(s: JobSettings, wide: boolean): [number, number] {
  const [w, h] = [pt(s.media.x), pt(s.media.y)];
  return wide === w > h ? [w, h] : [h, w];
}

/**
 * Return the factor that scales a document of w × h points onto media of pw × ph points (PWG 5100.16 section
 * 6.2.2).
 *
 * `auto` and `auto-fit` keep a document that is not larger than the media at its size unless the job asks for
 * fidelity. `fill` covers the whole media and `none` keeps the size; the media edge crops what extends beyond it.
 * `fit` keeps the document inside the job margins.
 */
function scale(
  s: JobSettings,
  [w, h]: [number, number],
  [pw, ph]: [number, number],
): number {
  let mode = s.scaling;
  if (mode === "auto" || mode === "auto-fit") {
    const big = s.fidelity || w > pw || h > ph;
    if (!big) mode = "none";
    else mode = mode === "auto" && s.margin === 0 ? "fill" : "fit";
  }
  if (mode === "fill") return Math.max(pw / w, ph / h);
  if (mode === "none") return 1;
  const edge = 2 * pt(s.margin);
  return Math.min((pw - edge) / w, (ph - edge) / h);
}

/** Return the position that centers a document of w × h points on the media, landscape media when `wide`. */
function position(
  s: JobSettings,
  [w, h]: [number, number],
  wide: boolean,
): Position {
  const [pw, ph] = sheet(s, wide);
  const k = scale(s, [w, h], [pw, ph]);
  return { size: [pw, ph], k, at: [(pw - w * k) / 2, (ph - h * k) / 2] };
}

/**
 * Return the position of an image of w × h points on the media.
 *
 * Without `orientation-requested` the media is landscape when the image is wider than it is tall.
 */
export function picture(s: JobSettings, [w, h]: [number, number]): Position {
  const o = s.orientation;
  return position(s, [w, h], o === 4 || (o === undefined && w > h));
}

/**
 * Return the position of a page of w × h points on the media whose orientation matches the page shape.
 *
 * A page within the media size tolerance counts as the media size. When print-scaling then leaves it unscaled, the
 * page keeps its own size and the result is undefined.
 */
export function mount(
  s: JobSettings,
  [w, h]: [number, number],
): Position | undefined {
  const wide = w > h;
  const [pw, ph] = sheet(s, wide);
  const slack = pt(mediaSlack);
  const same = Math.abs(w - pw) <= slack && Math.abs(h - ph) <= slack;
  if (same && scale(s, [pw, ph], [pw, ph]) === 1) return undefined;
  return position(s, [w, h], wide);
}
