import { type FileHandle, open } from "node:fs/promises";

/** One page that shows a single image placed in a box, all lengths in PDF points. */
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
  box: { x: number; y: number; w: number; h: number };
}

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
  private readonly sheets: { image: number; content: number; box: string }[] =
    [];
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
    let done = 0;
    while (done < buf.length) {
      const { bytesWritten } = await this.fh.write(
        buf,
        done,
        buf.length - done,
      );
      done += bytesWritten;
    }
    this.pos += buf.length;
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
    this.offsets[num] = this.pos;
    if (stream) {
      await this.write(
        Buffer.from(`${num} 0 obj\n${dict}\nstream\n`, "latin1"),
      );
      await this.write(stream);
      await this.write(Buffer.from("\nendstream\nendobj\n", "latin1"));
    } else {
      await this.write(
        Buffer.from(`${num} 0 obj\n${dict}\nendobj\n`, "latin1"),
      );
    }
  }

  /** Append a page that shows one image. */
  async addPage(p: ImagePage): Promise<void> {
    const image = this.alloc();
    const content = this.alloc();
    const decode = p.decode ? ` /Decode [${p.decode.join(" ")}]` : "";
    await this.object(
      image,
      `<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /${p.colorSpace}` +
        ` /BitsPerComponent ${p.bits} /Filter /${p.filter}${decode} /Length ${p.data.length} >>`,
      p.data,
    );
    const ops = Buffer.from(
      `q ${n(p.box.w)} 0 0 ${n(p.box.h)} ${n(p.box.x)} ${n(p.box.y)} cm /Im0 Do Q`,
      "latin1",
    );
    await this.object(content, `<< /Length ${ops.length} >>`, ops);
    this.sheets.push({
      image,
      content,
      box: `[0 0 ${n(p.pageWidth)} ${n(p.pageHeight)}]`,
    });
  }

  /**
   * Write `copies` collated copies of the pages and the trailer, flush the file to disk and close it.
   *
   * Returns the number of pages in the file.
   */
  async finish(copies = 1): Promise<number> {
    const pages: number[] = [];
    for (let c = 0; c < copies; c++) {
      for (const s of this.sheets) {
        const page = this.alloc();
        await this.object(
          page,
          `<< /Type /Page /Parent 2 0 R /MediaBox ${s.box}` +
            ` /Resources << /XObject << /Im0 ${s.image} 0 R >> >> /Contents ${s.content} 0 R >>`,
        );
        pages.push(page);
      }
    }
    const kids = pages.map((p) => `${p} 0 R`).join(" ");
    await this.object(
      2,
      `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    );
    await this.object(1, "<< /Type /Catalog /Pages 2 0 R >>");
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
