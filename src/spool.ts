import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { JobState, type JobStateValue } from "./ipp/constants.js";
import { defaults, isSettings, type JobSettings } from "./ipp/template.js";
import {
  isBool,
  isNum,
  isStr,
  listOf,
  oneOf,
  optional,
  shaped,
} from "./shape.js";

/** Durable job metadata, stored as `.work/NNNN.json`. */
export interface JobRecord {
  id: number;
  name: string;
  user: string;
  format: string;
  state: JobStateValue;
  reasons: string[];
  message: string;
  created: string;
  processing?: string;
  completed?: string;
  size: number;
  pages?: number;
  sheets?: number;
  pdf?: string;
  settings: JobSettings;
  received: boolean;
}

export type Received =
  | { kind: "ok"; size: number }
  | { kind: "too-large" }
  | { kind: "interrupted" };

class TooLarge extends Error {}

/** Return the zero-padded file stem of job `id`. */
function isRecord(v: unknown): v is JobRecord {
  return shaped(v, {
    id: isNum,
    name: isStr,
    user: isStr,
    format: isStr,
    state: oneOf(Object.values(JobState)),
    reasons: listOf(isStr),
    message: isStr,
    created: isStr,
    processing: optional(isStr),
    completed: optional(isStr),
    size: isNum,
    pages: optional(isNum),
    sheets: optional(isNum),
    pdf: optional(isStr),
    settings: isSettings,
    received: isBool,
  });
}

/** Parse JSON text; text that is not valid JSON gives `undefined`. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Give settings that records of older versions lack their default values.
 *
 * A record from before automatic orientation stores `landscape`: true becomes orientation 4 and false 3,
 * the page those versions printed.
 */
function upgrade(data: unknown): unknown {
  if (typeof data !== "object" || data === null) return data;
  const s: unknown = Reflect.get(data, "settings");
  if (typeof s !== "object" || s === null) return data;
  const old: unknown = Reflect.get(s, "landscape");
  const turned =
    typeof old === "boolean" && !("orientation" in s)
      ? { orientation: old ? 4 : 3 }
      : {};
  return { ...data, settings: { ...defaults, ...s, ...turned } };
}

function stem(id: number): string {
  return String(id).padStart(4, "0");
}

function maxNumber(names: readonly string[], re: RegExp): number {
  let max = 0;
  for (const n of names) {
    const m = re.exec(n);
    if (m?.[1]) max = Math.max(max, Number(m[1]));
  }
  return max;
}

async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const fh = await open(dir, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, data, { flush: true });
  await rename(tmp, path);
}

/**
 * Spool directory with numbered PDFs and a private `.work` directory.
 *
 * Job numbers increase across restarts: the next number is the maximum of a persisted counter,
 * existing PDFs and existing job records, and each number is claimed with an exclusive create.
 */
export class Spool {
  readonly dir: string;
  readonly work: string;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly writes = new Map<number, Promise<void>>();

  private constructor(dir: string) {
    this.dir = resolve(dir);
    this.work = join(this.dir, ".work");
  }

  /** Create the spool directories when missing and return the spool. */
  static async open(dir: string): Promise<Spool> {
    const s = new Spool(dir);
    await mkdir(s.work, { recursive: true, mode: 0o700 });
    return s;
  }

  /** Return the free space of the spool file system in whole percent. */
  async free(): Promise<number> {
    const st = await statfs(this.dir);
    return st.blocks > 0 ? Math.floor((st.bavail / st.blocks) * 100) : -2;
  }

  pdfPath(id: number): string {
    return join(this.dir, `${stem(id)}.pdf`);
  }

  inputPath(id: number): string {
    return join(this.work, `${stem(id)}.in`);
  }

  outputPath(id: number): string {
    return join(this.work, `${stem(id)}.out.pdf`);
  }

  private recordPath(id: number): string {
    return join(this.work, `${stem(id)}.json`);
  }

  /** Claim the next job number and store its first record; safe for concurrent callers. */
  reserve(make: (id: number) => JobRecord): Promise<JobRecord> {
    const next = this.chain.then(() => this.claim(make));
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async claim(make: (id: number) => JobRecord): Promise<JobRecord> {
    const counterPath = join(this.work, "next");
    const counter =
      Number((await readFile(counterPath, "utf8").catch(() => "1")).trim()) ||
      1;
    const pdfs = maxNumber(await readdir(this.dir), /^(\d+)\.pdf$/);
    const records = maxNumber(await readdir(this.work), /^(\d+)\.json$/);
    let id = Math.max(counter, pdfs + 1, records + 1);
    let rec = make(id);
    for (;;) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- the next id is tried only after this one is taken
        await writeFile(this.recordPath(id), JSON.stringify(rec), {
          flag: "wx",
          flush: true,
        });
        break;
      } catch (error) {
        if (!(
          error instanceof Error && Reflect.get(error, "code") === "EEXIST"
        ))
          throw error;
        id += 1;
        rec = make(id);
      }
    }
    await writeAtomic(counterPath, `${id + 1}\n`);
    return rec;
  }

  /** Replace the stored record of a job. */
  /** Store the record; writes for one job run in call order so the newest state wins. */
  save(rec: JobRecord): Promise<void> {
    const data = JSON.stringify(rec);
    const path = this.recordPath(rec.id);
    const next = (this.writes.get(rec.id) ?? Promise.resolve())
      .catch(() => {})
      .then(() => writeAtomic(path, data));
    this.writes.set(rec.id, next);
    const clear = () => {
      if (this.writes.get(rec.id) === next) this.writes.delete(rec.id);
    };
    next.then(clear, clear);
    return next;
  }

  /** Return all stored job records; unreadable records are reported through `skip`. */
  async load(skip: (name: string) => void): Promise<JobRecord[]> {
    const names = (await readdir(this.work)).filter((n) =>
      /^\d+\.json$/.test(n),
    );
    const texts = await Promise.all(
      names.map((n) =>
        readFile(join(this.work, n), "utf8").catch(() => "null"),
      ),
    );
    const out: JobRecord[] = [];
    for (const [i, text] of texts.entries()) {
      const rec = upgrade(parse(text));
      if (isRecord(rec)) out.push(rec);
      else skip(names[i]!);
    }
    return out.toSorted((a, b) => a.id - b.id);
  }

  /** Stream document data to the private input file and flush it; enforces `limit` bytes. */
  async receive(
    id: number,
    body: AsyncIterable<Buffer>,
    limit: number,
  ): Promise<Received> {
    let size = 0;
    const meter = new Transform({
      transform(c: Buffer, _enc, done) {
        size += c.length;
        done(size > limit ? new TooLarge() : null, c);
      },
    });
    try {
      await pipeline(
        body,
        meter,
        createWriteStream(this.inputPath(id), { flags: "wx", flush: true }),
      );
    } catch (error) {
      if (error instanceof TooLarge) return { kind: "too-large" };
      throw error;
    }
    return { kind: "ok", size };
  }

  /** Publish the converted output as `NNNN.pdf` without overwriting; return its path. */
  async publish(id: number): Promise<string> {
    const target = this.pdfPath(id);
    await link(this.outputPath(id), target);
    await unlink(this.outputPath(id));
    await syncDir(this.dir);
    return target;
  }

  /** Remove private data files of a job, keeping its record; `keepInput` keeps the spooled document. */
  async discard(id: number, opts: { keepInput?: boolean } = {}): Promise<void> {
    if (!opts.keepInput) await rm(this.inputPath(id), { force: true });
    await rm(this.outputPath(id), { force: true });
  }

  /** Wait until every record write that has started is finished, failed writes included. */
  async settle(): Promise<void> {
    await Promise.allSettled(this.writes.values());
  }

  /** Remove a job record. */
  async forget(id: number): Promise<void> {
    await this.writes.get(id)?.catch(() => {});
    await rm(this.recordPath(id), { force: true });
  }
}
