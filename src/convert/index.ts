import { open, readFile } from "node:fs/promises";

import { file } from "./file.js";
import { convertJpeg } from "./jpeg.js";
import { convertPdf } from "./pdf.js";
import { convertPwg } from "./pwg.js";
import { type Converted, formatError, type Task } from "./types.js";

/** A conversion of a spooled file into a new output file. */
interface FileTask extends Omit<Task, "output"> {
  input: string;
  output: string;
}

type Converter = (t: Task, input: string) => Promise<Converted>;

const converters: Readonly<Record<string, Converter>> = {
  "application/pdf": async (t, input) => convertPdf(t, await readFile(input)),
  "image/pwg-raster": convertPwg,
  "image/jpeg": async (t, input) => convertJpeg(t, await readFile(input)),
};

/** Return the MIME type that the leading bytes of a document identify. */
function sniff(head: Buffer): string | undefined {
  if (head.subarray(0, 1024).includes("%PDF-")) return "application/pdf";
  if (head.subarray(0, 4).toString("latin1") === "RaS2")
    return "image/pwg-raster";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff)
    return "image/jpeg";
  return undefined;
}

async function readHead(path: string): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * Convert a spooled document to PDF.
 *
 * `declared` is the client's document-format; `application/octet-stream` permits detection.
 * A declared format must match the content, and only `enabled` formats are converted.
 */
export async function convert(
  t: FileTask,
  declared: string,
  enabled: readonly string[],
): Promise<Converted> {
  const detected = sniff(await readHead(t.input));
  const format = declared === "application/octet-stream" ? detected : declared;
  if (!format || !enabled.includes(format))
    return formatError("document format is not supported");
  if (detected !== format)
    return formatError(`content does not match document-format ${format}`);
  const run = converters[format];
  if (!run) return formatError(`no converter for ${format}`);
  const { input, output, ...rest } = t;
  return run({ ...rest, output: file(output) }, input);
}
