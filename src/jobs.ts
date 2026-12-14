import { EventEmitter } from "node:events";
import { stat } from "node:fs/promises";

import { convert } from "./convert/index.js";
import type { Limits } from "./convert/types.js";
import { JobState, type JobStateValue } from "./ipp/constants.js";
import type { JobSettings } from "./ipp/template.js";
import type { Log } from "./log.js";
import type { JobRecord, Received, Spool } from "./spool.js";

/** Payload of the `job:completed` event, emitted after the PDF is published. */
export interface Completed {
  jobId: number;
  pdfPath: string;
  format: string;
  pageCount: number;
}

export interface JobOptions {
  formats: readonly string[];
  workers: number;
  deadlineMs: number;
  openTimeoutMs: number;
  limits: Limits;
  history: number;
}

export interface NewJob {
  name: string;
  user: string;
  format: string;
  settings: JobSettings;
}

const terminal = new Set<number>([
  JobState.canceled,
  JobState.aborted,
  JobState.completed,
]);

/** Return true when a job state is final. */
export function isTerminal(state: number): boolean {
  return terminal.has(state);
}

function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

interface Live {
  abort?: AbortController;
  timer?: NodeJS.Timeout;
}

/**
 * Job table, conversion queue and job state machine.
 *
 * States follow RFC 8011: pending (with `job-incoming` while data arrives), processing, then
 * completed, canceled or aborted. Every transition is stored in the spool before it is visible.
 */
export class Jobs extends EventEmitter<{ "job:completed": [Completed] }> {
  private readonly table = new Map<number, JobRecord>();
  private readonly live = new Map<number, Live>();
  private readonly queue: number[] = [];
  private readonly sealed = new Set<number>();
  private running = 0;

  private readonly spool: Spool;
  private readonly opts: JobOptions;
  private readonly log: Log;

  constructor(spool: Spool, opts: JobOptions, log: Log) {
    super();
    this.spool = spool;
    this.opts = opts;
    this.log = log;
  }

  /** Load stored jobs; requeue jobs whose document is complete and abort interrupted ones. */
  async recover(): Promise<void> {
    for (const rec of await this.spool.load((n) =>
      this.log.warn(`skipping unreadable job record ${n}`),
    )) {
      this.table.set(rec.id, rec);
      // oxlint-disable-next-line no-await-in-loop -- start() queues jobs in call order, so jobs requeue in id order
      await (isTerminal(rec.state)
        ? this.spool.discard(rec.id)
        : this.restore(rec));
    }
    await this.prune();
  }

  /** Resume an interrupted job; a published PDF completes it, because publishing is the commit. */
  private async restore(rec: JobRecord): Promise<void> {
    if (await exists(this.spool.pdfPath(rec.id))) {
      rec.pdf = this.spool.pdfPath(rec.id);
      await this.finish(
        rec,
        JobState.completed,
        "job-completed-successfully",
        "Completed before a restart.",
      );
    } else if (rec.received && (await exists(this.spool.inputPath(rec.id)))) {
      rec.state = JobState.pending;
      this.log.info(`job ${rec.id}: requeued after restart`);
      await this.spool.discard(rec.id, { keepInput: true });
      await this.start(rec, rec.format);
    } else {
      await this.finish(
        rec,
        JobState.aborted,
        "aborted-by-system",
        "Interrupted by restart.",
      );
    }
  }

  get(id: number): JobRecord | undefined {
    return this.table.get(id);
  }

  /** Return all known jobs, newest first. */
  list(): JobRecord[] {
    return [...this.table.values()].toSorted((a, b) => b.id - a.id);
  }

  get queued(): number {
    return this.list().filter((j) => !isTerminal(j.state)).length;
  }

  get busy(): boolean {
    return this.running > 0;
  }

  /** Return the free space of the spool file system in percent. */
  free(): Promise<number> {
    return this.spool.free();
  }

  /** Create a job that waits for its document. */
  async create(n: NewJob): Promise<JobRecord> {
    const rec = await this.spool.reserve((id) => ({
      id,
      name: n.name,
      user: n.user,
      format: n.format,
      state: JobState.pending,
      reasons: ["job-incoming"],
      message: "Waiting for document data.",
      created: new Date().toISOString(),
      size: 0,
      settings: n.settings,
      received: false,
    }));
    this.table.set(rec.id, rec);
    return rec;
  }

  /** Arm the multiple-operation-time-out of a job created by Create-Job. */
  armTimeout(rec: JobRecord): void {
    const timer = setTimeout(() => {
      void this.finish(
        rec,
        JobState.aborted,
        "aborted-by-system",
        "No document before the time-out.",
      );
    }, this.opts.openTimeoutMs);
    timer.unref();
    this.live.set(rec.id, { timer });
  }

  /** Spool the document data of a job; the data is durable when this resolves with `ok`. */
  async receive(
    rec: JobRecord,
    body: AsyncIterable<Buffer>,
    limit: number,
  ): Promise<Received | { kind: "closed" }> {
    const timer = this.live.get(rec.id)?.timer;
    if (timer) clearTimeout(timer);
    const got = await this.spool
      .receive(rec.id, body, limit)
      .catch((error: unknown): Received => {
        this.log.info(
          `job ${rec.id}: upload interrupted (${error instanceof Error ? error.message : String(error)})`,
        );
        return { kind: "interrupted" };
      });
    if (isTerminal(rec.state)) {
      await this.spool.discard(rec.id);
      return { kind: "closed" };
    }
    if (got.kind === "ok") {
      rec.size = got.size;
      rec.received = got.size > 0;
    }
    return got;
  }

  /** Close document input and queue the job for conversion. */
  async start(rec: JobRecord, format: string): Promise<void> {
    rec.format = format;
    rec.reasons = ["none"];
    rec.message = "Queued.";
    await this.spool.save(rec);
    this.queue.push(rec.id);
    this.pump();
  }

  /** Cancel a job that is not finished yet; return false when its PDF is already being published. */
  async cancel(rec: JobRecord): Promise<boolean> {
    if (this.sealed.has(rec.id)) return false;
    const live = this.live.get(rec.id);
    live?.abort?.abort(new Error("canceled"));
    await this.finish(
      rec,
      JobState.canceled,
      "job-canceled-by-user",
      "Canceled.",
    );
    return true;
  }

  /** Move a job to a final state and remove its private data. */
  async finish(
    rec: JobRecord,
    state: JobStateValue,
    reason: string,
    message: string,
  ): Promise<void> {
    if (isTerminal(rec.state)) return;
    const live = this.live.get(rec.id);
    if (live?.timer) clearTimeout(live.timer);
    if (!live?.abort) this.live.delete(rec.id);
    rec.state = state;
    rec.reasons = [reason];
    rec.message = message;
    rec.completed = new Date().toISOString();
    const qi = this.queue.indexOf(rec.id);
    if (qi >= 0) this.queue.splice(qi, 1);
    await this.spool.save(rec);
    if (!live?.abort) await this.spool.discard(rec.id);
    this.log.info(`job ${rec.id}: ${reason}${message ? ` - ${message}` : ""}`);
  }

  private pump(): void {
    while (this.running < this.opts.workers && this.queue.length > 0) {
      const id = this.queue.shift()!;
      const rec = this.table.get(id);
      if (!rec || isTerminal(rec.state)) continue;
      this.running += 1;
      void this.run(rec).finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
  }

  private async run(rec: JobRecord): Promise<void> {
    const abort = new AbortController();
    this.live.set(rec.id, { abort });
    rec.state = JobState.processing;
    rec.reasons = ["job-printing"];
    rec.message = "Converting.";
    rec.processing = new Date().toISOString();
    await this.spool.save(rec);
    const signal = AbortSignal.any([
      abort.signal,
      AbortSignal.timeout(this.opts.deadlineMs),
    ]);
    const task = {
      input: this.spool.inputPath(rec.id),
      output: this.spool.outputPath(rec.id),
      settings: rec.settings,
      signal,
      limits: this.opts.limits,
    };
    let done: { state: JobStateValue; reason: string; message: string };
    let event: Completed | undefined;
    try {
      const out = await convert(task, rec.format, this.opts.formats);
      signal.throwIfAborted();
      if (out.kind === "error") {
        done = {
          state: JobState.aborted,
          reason: out.reason,
          message: out.message,
        };
      } else {
        this.sealed.add(rec.id);
        const pdfPath = await this.spool.publish(rec.id);
        rec.pdf = pdfPath;
        rec.pages = out.pages;
        rec.sheets = out.sheets;
        done = {
          state: JobState.completed,
          reason: "job-completed-successfully",
          message: out.note ? `Completed. ${out.note}` : "Completed.",
        };
        event = {
          jobId: rec.id,
          pdfPath,
          format: out.format,
          pageCount: out.pages,
        };
      }
    } catch (error) {
      const timedOut =
        signal.reason instanceof DOMException &&
        signal.reason.name === "TimeoutError";
      done = abort.signal.aborted
        ? {
            state: JobState.canceled,
            reason: "job-canceled-by-user",
            message: "Canceled.",
          }
        : {
            state: JobState.aborted,
            reason: "aborted-by-system",
            message: timedOut
              ? "Conversion deadline exceeded."
              : `Conversion failed: ${error instanceof Error ? error.message : String(error)}`,
          };
    }
    this.live.delete(rec.id);
    await this.spool.discard(rec.id);
    if (rec.state === JobState.processing) {
      await this.finish(rec, done.state, done.reason, done.message);
      if (event) this.emit("job:completed", event);
    }
    this.sealed.delete(rec.id);
    await this.prune();
  }

  private async prune(): Promise<void> {
    const old = this.list().filter((j) => isTerminal(j.state));
    const gone = old.slice(this.opts.history);
    for (const j of gone) this.table.delete(j.id);
    await Promise.all(gone.map((j) => this.spool.forget(j.id)));
  }
}
