import { constants } from "node:fs";
import { copyFile, open, readFile } from "node:fs/promises";

import {
  PDFArray,
  type PDFContext,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRef,
  PDFStream,
} from "pdf-lib";

import type { JobSettings } from "../ipp/template.js";
import { mount } from "./media.js";
import { gray, noPages, order, selected, sheets } from "./pages.js";
import { type Converted, formatError, overLimit, type Task } from "./types.js";

const name = (k: string) => PDFName.of(k);

const inherited = ["Resources", "MediaBox", "CropBox", "Rotate"].map(name);

const pageLinks = [
  "Outlines",
  "StructTreeRoot",
  "MarkInfo",
  "PageLabels",
  "Dests",
  "OpenAction",
  "Threads",
].map(name);

async function load(bytes: Uint8Array): Promise<PDFDocument | string> {
  try {
    return await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
  } catch (error) {
    return error instanceof Error
      ? error.message.split("\n")[0]!
      : "unreadable PDF";
  }
}

async function sync(path: string): Promise<void> {
  const fh = await open(path, "r+");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

function numbers(a: PDFArray | undefined): number[] | undefined {
  const out = a
    ?.asArray()
    .map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN));
  return out?.every(Number.isFinite) ? out : undefined;
}

const fmt = (v: number) => String(+v.toFixed(6));

/** Return the overlay that keeps the luminosity of everything below it in `box` and removes its color. */
function overlay(gs: string, x: number, y: number, w: number, h: number) {
  return `q /${gs} gs 0.5 g ${[x, y, w, h].map(fmt).join(" ")} re f Q`;
}

/** Return the matrix that places an annotation appearance on its rectangle (ISO 32000-1 12.5.5). */
function placement(form: PDFStream, rect: number[]): number[] | undefined {
  const bbox = numbers(form.dict.lookupMaybe(name("BBox"), PDFArray));
  const m = numbers(form.dict.lookupMaybe(name("Matrix"), PDFArray)) ?? [
    1, 0, 0, 1, 0, 0,
  ];
  if (bbox?.length !== 4 || m.length !== 6 || rect.length !== 4)
    return undefined;
  const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = m;
  const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = bbox;
  const pts = [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
  ] as const;
  const xs = pts.map(([x, y]) => a * x + c * y + e);
  const ys = pts.map(([x, y]) => b * x + d * y + f);
  const [rx0, rx1] = [
    Math.min(rect[0]!, rect[2]!),
    Math.max(rect[0]!, rect[2]!),
  ];
  const [ry0, ry1] = [
    Math.min(rect[1]!, rect[3]!),
    Math.max(rect[1]!, rect[3]!),
  ];
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  if (!(w > 0 && h > 0)) return undefined;
  const sx = (rx1 - rx0) / w;
  const sy = (ry1 - ry0) / h;
  return [sx, 0, 0, sy, rx0 - Math.min(...xs) * sx, ry0 - Math.min(...ys) * sy];
}

/** Return a resource name in `dict` that is free or already holds `value`. */
function unique(dict: PDFDict, base: string, value: PDFObject): string {
  let k = base;
  while (dict.has(name(k)) && dict.get(name(k)) !== value) k += "_";
  return k;
}

function subdict(ctx: PDFContext, parent: PDFDict, key: string): PDFDict {
  const found = parent.lookupMaybe(name(key), PDFDict);
  if (found) return found;
  const made = ctx.obj({});
  parent.set(name(key), made);
  return made;
}

/** Return the resource dictionary of page `p`, made empty when the page has none. */
function resources(ctx: PDFContext, p: PDFPage): PDFDict {
  const found = p.node.Resources();
  if (found) return found;
  const made = ctx.obj({});
  p.node.set(name("Resources"), made);
  return made;
}

/** Put the content streams of page `p` between new streams that hold `before` and `after`. */
function wrap(ctx: PDFContext, p: PDFPage, before: string, after: string) {
  const raw = p.node.get(name("Contents"));
  const found = raw ? ctx.lookup(raw) : undefined;
  const parts = found instanceof PDFArray ? found.asArray() : raw ? [raw] : [];
  const head = ctx.register(ctx.stream(before));
  const tail = ctx.register(ctx.stream(after));
  p.node.set(name("Contents"), ctx.obj([head, ...parts, tail]));
}

/** Return content that draws the printable annotation appearances of `p`; drop every annotation with an appearance. */
function flatten(ctx: PDFContext, p: PDFPage, res: PDFDict): string {
  const annots = p.node.Annots();
  if (!annots) return "";
  const keep: PDFObject[] = [];
  let marks = "";
  for (const a of annots.asArray()) {
    const d = ctx.lookupMaybe(a, PDFDict);
    const ap = d?.lookupMaybe(name("AP"), PDFDict);
    const n = ap?.get(name("N"));
    if (!d || !n) {
      keep.push(a);
      continue;
    }
    const flags = d.lookupMaybe(name("F"), PDFNumber)?.asNumber() ?? 0;
    if ((flags & 4) === 0 || (flags & 2) !== 0) continue;
    const states = ctx.lookup(n);
    const ref =
      states instanceof PDFDict
        ? states.get(d.lookupMaybe(name("AS"), PDFName) ?? name("Off"))
        : n;
    const form = ref ? ctx.lookup(ref) : undefined;
    const rect = numbers(d.lookupMaybe(name("Rect"), PDFArray));
    if (!(ref instanceof PDFRef) || !(form instanceof PDFStream) || !rect)
      continue;
    const at = placement(form, rect);
    if (!at) continue;
    const xo = subdict(ctx, res, "XObject");
    const k = unique(xo, "PJAnnot", ref);
    xo.set(name(k), ref);
    marks += `q ${at.map(fmt).join(" ")} cm /${k} Do Q\n`;
  }
  if (keep.length > 0) p.node.set(name("Annots"), ctx.obj(keep));
  else p.node.delete(name("Annots"));
  return marks;
}

/** Return whether print-scaling moves page `p` onto the job media. */
function moves(s: JobSettings, p: PDFPage): boolean {
  const { width, height } = p.getCropBox();
  return mount(s, [width, height]) !== undefined;
}

/**
 * Place page `p` on the job media as print-scaling asks; a page of the media size keeps its own size.
 *
 * The content draws scaled and clipped to the former crop box, with the printable annotation appearances.
 * The page keeps its rotation, and the remaining annotations move with the content.
 */
function fit(ctx: PDFContext, p: PDFPage, s: JobSettings): void {
  const { x, y, width, height } = p.getCropBox();
  const pos = mount(s, [width, height]);
  if (!pos) return;
  const {
    size: [pw, ph],
    k,
    at: [ax, ay],
  } = pos;
  const [e, f] = [ax - k * x, ay - k * y];
  const marks = flatten(ctx, p, resources(ctx, p));
  const m = [k, 0, 0, k, e, f].map(fmt).join(" ");
  const clip = [x, y, width, height].map(fmt).join(" ");
  wrap(ctx, p, `q ${m} cm ${clip} re W n q\n`, `\nQ\n${marks}Q\n`);
  p.node.set(name("MediaBox"), ctx.obj([0, 0, pw, ph]));
  for (const b of ["CropBox", "BleedBox", "TrimBox", "ArtBox"])
    p.node.delete(name(b));
  for (const a of p.node.Annots()?.asArray() ?? []) {
    const d = ctx.lookupMaybe(a, PDFDict);
    for (const key of ["Rect", "QuadPoints"]) {
      const v = numbers(d?.lookupMaybe(name(key), PDFArray));
      if (v)
        d?.set(
          name(key),
          ctx.obj(v.map((c, i) => (i % 2 === 0 ? c * k + e : c * k + f))),
        );
    }
  }
}

/** Desaturation for one document: one blend state that its gray pages share. */
class Grayer {
  private readonly doc: PDFDocument;
  private readonly state: PDFRef;

  constructor(doc: PDFDocument) {
    this.doc = doc;
    this.state = doc.context.register(
      doc.context.obj({ Type: "ExtGState", BM: "Saturation" }),
    );
  }

  /**
   * Render the page in gray: white below its content, so blank areas stay white, and the overlay above it.
   *
   * Annotations draw above all page content, so their printable appearances move into the content below the overlay.
   */
  page(p: PDFPage): void {
    const ctx = this.doc.context;
    const { x, y, width, height } = p.getMediaBox();
    const res = resources(ctx, p);
    const ext = subdict(ctx, res, "ExtGState");
    const gs = unique(ext, "PJGray", this.state);
    ext.set(name(gs), this.state);
    const marks = flatten(ctx, p, res);
    const box = [x, y, width, height].map(fmt).join(" ");
    wrap(
      ctx,
      p,
      `q 1 g ${box} re f Q q\n`,
      `\nQ\n${marks}${overlay(gs, x, y, width, height)}`,
    );
  }
}

/** Delete indirect objects that the trailer no longer reaches. */
function sweep(doc: PDFDocument): void {
  const ctx = doc.context;
  const seen = new Set<string>();
  const stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter(
    (o): o is PDFObject => o !== undefined,
  );
  for (let o = stack.pop(); o; o = stack.pop()) {
    if (o instanceof PDFRef) {
      if (seen.has(o.tag)) continue;
      seen.add(o.tag);
      const v = ctx.lookup(o);
      if (v) stack.push(v);
    } else if (o instanceof PDFDict) {
      stack.push(...o.values());
    } else if (o instanceof PDFArray) {
      stack.push(...o.asArray());
    } else if (o instanceof PDFStream) {
      stack.push(o.dict);
    }
  }
  for (const [ref] of ctx.enumerateIndirectObjects())
    if (!seen.has(ref.tag)) ctx.delete(ref);
}

/**
 * Remove pages that page-ranges excludes, with the data that only they reach.
 *
 * Outlines, structure, labels and named destinations can point to removed pages, so they are dropped too.
 */
function exclude(doc: PDFDocument, pages: readonly PDFPage[]): void {
  for (const p of pages) doc.context.assign(p.ref, doc.context.obj({}));
  for (const k of pageLinks) doc.catalog.delete(k);
  doc.catalog.lookupMaybe(name("Names"), PDFDict)?.delete(name("Dests"));
  sweep(doc);
}

/** Rebuild the page tree as a flat list in output order, with gray pages and only the selected pages. */
function layout(doc: PDFDocument, s: JobSettings, picked: number[]): void {
  const pages = doc.getPages();
  for (const p of pages)
    for (const k of inherited) {
      const v = p.node.getInheritableAttribute(k);
      if (v) p.node.set(k, v);
    }
  for (const n of picked) fit(doc.context, pages[n - 1]!, s);
  const grays = picked.filter((n) => gray(s, n));
  if (grays.length > 0) {
    const g = new Grayer(doc);
    for (const n of grays) g.page(pages[n - 1]!);
  }
  const root = doc.catalog.Pages();
  const rootRef = doc.context.getObjectRef(root)!;
  const used = new Set<number>();
  const kids: PDFRef[] = [];
  for (const k of order(s, picked.length)) {
    const p = pages[picked[k]! - 1]!;
    if (used.has(k)) {
      kids.push(doc.context.register(p.node.clone()));
    } else {
      used.add(k);
      kids.push(p.ref);
    }
  }
  for (const ref of kids)
    doc.context.lookup(ref, PDFDict).set(name("Parent"), rootRef);
  root.set(name("Kids"), doc.context.obj(kids));
  root.set(name("Count"), PDFNumber.of(kids.length));
  const kept = new Set(picked);
  const gone = pages.filter((_, i) => !kept.has(i + 1));
  if (gone.length > 0) exclude(doc, gone);
}

/** Name the job settings that an encrypted PDF cannot carry. */
function unapplied(
  s: JobSettings,
  picked: number,
  count: number,
  scaled: boolean,
): string | undefined {
  const mono =
    s.color === "monochrome" ||
    s.overrides?.some((o) => o.color === "monochrome");
  const lost = [
    s.copies > 1 ? `copies (${s.copies})` : "",
    picked < count ? "page-ranges" : "",
    mono ? "print-color-mode" : "",
    scaled ? "print-scaling" : "",
  ].filter(Boolean);
  return lost.length > 0
    ? `${lost.join(", ")} not applied to an encrypted PDF.`
    : undefined;
}

/**
 * Validate a PDF and write the selected pages of the job copies to the output file.
 *
 * Without page selection, copies or gray pages the original bytes stay unchanged.
 * An encrypted PDF cannot be rewritten without its key, so it is written once, unchanged.
 */
export async function convertPdf(t: Task): Promise<Converted> {
  const doc = await load(await readFile(t.input));
  t.signal.throwIfAborted();
  if (typeof doc === "string") return formatError(`invalid PDF: ${doc}`);
  const s = t.settings;
  const count = doc.getPageCount();
  if (count < 1) return formatError("PDF has no pages");
  if (count > t.limits.maxPages)
    return formatError(`PDF has more than ${t.limits.maxPages} pages`);
  const picked = selected(s, count);
  if (picked.length === 0) return noPages(count);
  const locked = doc.isEncrypted;
  const over = locked ? undefined : overLimit(t, picked.length);
  if (over) return over;
  const seq = locked ? order(s, count, 1) : order(s, picked.length);
  const pages = doc.getPages();
  const scaled = picked.some((n) => moves(s, pages[n - 1]!));
  const plain =
    locked ||
    (picked.length === count &&
      seq.length === count &&
      !scaled &&
      !picked.some((n) => gray(s, n)));
  if (plain) {
    await copyFile(t.input, t.output, constants.COPYFILE_EXCL);
  } else {
    layout(doc, s, picked);
    const bytes = await doc.save();
    t.signal.throwIfAborted();
    const fh = await open(t.output, "wx");
    try {
      await fh.writeFile(bytes);
    } finally {
      await fh.close();
    }
  }
  await sync(t.output);
  const note = locked ? unapplied(s, picked.length, count, scaled) : undefined;
  return {
    kind: "ok",
    pages: seq.length,
    sheets: locked ? sheets(s, count, 1) : sheets(s, picked.length),
    format: "application/pdf",
    ...(note ? { note } : {}),
  };
}
