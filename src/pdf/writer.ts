import { type FileHandle, open } from "node:fs/promises";

/** One page that shows a single image, all lengths in PDF points. */
export interface ImagePage {
  width: number;
  height: number;
  colorSpace: "DeviceGray" | "DeviceRGB" | "DeviceCMYK";
  bits: number;
  filter: "FlateDecode" | "DCTDecode";
  decode?: readonly number[];
  data: Buffer;
  pageWidth: number;
  pageHeight: number;
  /** The `cm` matrix that maps the image unit square onto the page. */
  matrix: readonly [number, number, number, number, number, number];
  /** Remove color from the rendered page with a luminosity-keeping blend. */
  gray?: boolean;
  /** An ICC profile for the image data; `colorSpace` becomes its alternate. */
  icc?: Buffer;
}

const channels = { DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 } as const;

function n(v: number): string {
  return Number(v.toFixed(3)).toString();
}

/**
 * Minimal PDF writer that streams image pages to a file.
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

  private readonly fh: FileHandle;

  private constructor(fh: FileHandle) {
    this.fh = fh;
  }

  /** Create a new PDF file at `path`; fails when the file exists. */
  static async create(path: string): Promise<PdfWriter> {
    const w = new PdfWriter(await open(path, "wx"));
    await w.write(Buffer.from("%PDF-1.5\n%âãÏÓ\n", "latin1"));
    return w;
  }

  /** Number of distinct pages added so far. */
  get pageCount(): number {
    return this.sheets.length;
  }

  private async write(buf: Buffer): Promise<void> {
    await this.fh.writeFile(buf);
    this.pos += buf.length;
  }

  /** Lay out objects without streams as one block that starts at the current position. */
  private block(objs: readonly (readonly [number, string])[]): Buffer {
    let text = "";
    for (const [num, dict] of objs) {
      this.offsets[num] = this.pos + text.length;
      text += `${num} 0 obj\n${dict}\nendobj\n`;
    }
    return Buffer.from(text, "latin1");
  }

  private alloc(): number {
    this.offsets.push(0);
    return this.offsets.length - 1;
  }

  private async object(
    num: number,
    dict: string,
    stream?: Buffer,
  ): Promise<void> {
    if (!stream) return this.write(this.block([[num, dict]]));
    this.offsets[num] = this.pos;
    await this.write(Buffer.from(`${num} 0 obj\n${dict}\nstream\n`, "latin1"));
    await this.write(stream);
    await this.write(Buffer.from("\nendstream\nendobj\n", "latin1"));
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
    const ops = Buffer.from(
      p.gray ? `q 1 g ${area} Q ${draw} q /Gray gs 0.5 g ${area} Q` : draw,
      "latin1",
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
   * Write the pages in `order`, given as indexes of added pages, and the trailer; flush the file to disk and close it.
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
      Buffer.from(
        `xref\n0 ${size}\n0000000000 65535 f \n${rows.join("")}` +
          `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
        "latin1",
      ),
    );
    await this.fh.sync();
    await this.fh.close();
    return pages.length;
  }

  /** Close the file without completing it. */
  async close(): Promise<void> {
    await this.fh.close().catch(() => undefined);
  }
}
