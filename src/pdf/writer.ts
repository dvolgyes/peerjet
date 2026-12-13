import { latin1 } from "./bytes.js";
import type { Sink } from "./sink.js";

/** One page that shows a single image, all lengths in PDF points. */
export interface ImagePage {
  width: number;
  height: number;
  colorSpace: "DeviceGray" | "DeviceRGB" | "DeviceCMYK";
  bits: number;
  filter: "FlateDecode" | "DCTDecode";
  decode?: readonly number[];
  data: Uint8Array;
  pageWidth: number;
  pageHeight: number;
  /** The `cm` matrix that maps the image unit square onto the page. */
  matrix: readonly [number, number, number, number, number, number];
  /** Remove color from the rendered page with a luminosity-keeping blend. */
  gray?: boolean;
  /** An ICC profile for the image data; `colorSpace` becomes its alternate. */
  icc?: Uint8Array;
}

const channels = { DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 } as const;

function n(v: number): string {
  return Number(v.toFixed(3)).toString();
}

/**
 * Minimal PDF writer that streams image pages to a sink.
 *
 * Memory holds one page at a time; the page objects, page tree, catalog and cross-reference table come last,
 * so copies share the image and content streams of their source page.
 */
export class PdfWriter {
  private readonly offsets: number[] = [0, 0, 0];
  private readonly sheets: {
    image: number;
    content: number;
    box: string;
    gray: boolean;
  }[] = [];
  private blend = 0;
  private pos = 0;

  private readonly sink: Sink;

  private constructor(sink: Sink) {
    this.sink = sink;
  }

  /** Start a PDF document in `sink`. */
  static async create(sink: Sink): Promise<PdfWriter> {
    const w = new PdfWriter(sink);
    await w.write(latin1("%PDF-1.5\n%âãÏÓ\n"));
    return w;
  }

  /** Number of distinct pages added so far. */
  get pageCount(): number {
    return this.sheets.length;
  }

  private async write(buf: Uint8Array): Promise<void> {
    await this.sink.write(buf);
    this.pos += buf.length;
  }

  /** Lay out objects without streams as one block that starts at the current position. */
  private block(objs: readonly (readonly [number, string])[]): Uint8Array {
    let text = "";
    for (const [num, dict] of objs) {
      this.offsets[num] = this.pos + text.length;
      text += `${num} 0 obj\n${dict}\nendobj\n`;
    }
    return latin1(text);
  }

  private alloc(): number {
    this.offsets.push(0);
    return this.offsets.length - 1;
  }

  private async object(
    num: number,
    dict: string,
    stream?: Uint8Array,
  ): Promise<void> {
    if (!stream) return this.write(this.block([[num, dict]]));
    this.offsets[num] = this.pos;
    await this.write(latin1(`${num} 0 obj\n${dict}\nstream\n`));
    await this.write(stream);
    await this.write(latin1("\nendstream\nendobj\n"));
  }

  /** Append a page that shows one image. */
  async addPage(p: ImagePage): Promise<void> {
    const image = this.alloc();
    const content = this.alloc();
    const decode = p.decode ? ` /Decode [${p.decode.join(" ")}]` : "";
    let cs = `/${p.colorSpace}`;
    if (p.icc) {
      const profile = this.alloc();
      await this.object(
        profile,
        `<< /N ${channels[p.colorSpace]} /Alternate /${p.colorSpace} /Length ${p.icc.length} >>`,
        p.icc,
      );
      cs = `[/ICCBased ${profile} 0 R]`;
    }
    await this.object(
      image,
      `<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace ${cs}` +
        ` /BitsPerComponent ${p.bits} /Filter /${p.filter}${decode} /Length ${p.data.length} >>`,
      p.data,
    );
    const draw = `q ${p.matrix.map((v) => n(v)).join(" ")} cm /Im0 Do Q`;
    const area = `0 0 ${n(p.pageWidth)} ${n(p.pageHeight)} re f`;
    const ops = latin1(
      p.gray ? `q 1 g ${area} Q ${draw} q /Gray gs 0.5 g ${area} Q` : draw,
    );
    if (p.gray && this.blend === 0) {
      this.blend = this.alloc();
      await this.object(this.blend, "<< /Type /ExtGState /BM /Saturation >>");
    }
    await this.object(content, `<< /Length ${ops.length} >>`, ops);
    this.sheets.push({
      image,
      content,
      box: `[0 0 ${n(p.pageWidth)} ${n(p.pageHeight)}]`,
      gray: p.gray ?? false,
    });
  }

  /**
   * Write the pages in `order`, given as indexes of added pages, and the trailer, and finish the sink.
   *
   * Returns the number of pages in the file.
   */
  async finish(order: readonly number[]): Promise<number> {
    const pages = order.map((i): [number, string] => {
      const s = this.sheets[i];
      if (!s) throw new RangeError(`no page ${i}`);
      const gs = s.gray ? ` /ExtGState << /Gray ${this.blend} 0 R >>` : "";
      return [
        this.alloc(),
        `<< /Type /Page /Parent 2 0 R /MediaBox ${s.box}` +
          ` /Resources << /XObject << /Im0 ${s.image} 0 R >>${gs} >> /Contents ${s.content} 0 R >>`,
      ];
    });
    const kids = pages.map(([p]) => `${p} 0 R`).join(" ");
    await this.write(
      this.block([
        ...pages,
        [2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`],
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
      ]),
    );
    const start = this.pos;
    const rows = this.offsets
      .slice(1)
      .map((o) => `${String(o).padStart(10, "0")} 00000 n \n`);
    const size = this.offsets.length;
    await this.write(
      latin1(
        `xref\n0 ${size}\n0000000000 65535 f \n${rows.join("")}` +
          `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
      ),
    );
    await this.sink.finish();
    return pages.length;
  }

  /** Give up the document without completing it. */
  async abort(): Promise<void> {
    await this.sink.abort();
  }
}
