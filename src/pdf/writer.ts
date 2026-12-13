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
 * Memory holds one page at a time; the page tree, catalog and cross-reference table come last.
 */
export class PdfWriter {
  private readonly offsets: number[] = [0, 0, 0];
  private readonly pages: number[] = [];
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

  get pageCount(): number {
    return this.pages.length;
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
    const page = this.alloc();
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
    await this.object(
      page,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(p.pageWidth)} ${n(p.pageHeight)}]` +
        ` /Resources << /XObject << /Im0 ${image} 0 R >> >> /Contents ${content} 0 R >>`,
    );
    this.pages.push(page);
  }

  /** Write the trailer, flush the file to disk and close it. */
  async finish(): Promise<void> {
    const kids = this.pages.map((p) => `${p} 0 R`).join(" ");
    await this.object(
      2,
      `<< /Type /Pages /Kids [${kids}] /Count ${this.pages.length} >>`,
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
  }

  /** Close the file without completing it. */
  async close(): Promise<void> {
    await this.fh.close().catch(() => undefined);
  }
}
