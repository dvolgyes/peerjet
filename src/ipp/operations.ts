import { basename } from "node:path";

import { isTerminal, type Jobs } from "../jobs.js";
import type { Log } from "../log.js";
import type { JobRecord } from "../spool.js";
import { attr, bool, find, groupAttrs, num, str, strs } from "./attrs.js";
import type { Attribute, AttrGroup, Message } from "./codec.js";
import { Group, JobState, Op, Status, Tag } from "./constants.js";
import {
  type PrinterConfig,
  printerAttributes,
  selectAttributes,
  supportedOperations,
} from "./printer.js";
import { safe } from "./strings.js";
import { checkTemplate, type JobSettings } from "./template.js";

/** Shared state that every operation handler reads. */
export interface Context {
  cfg: PrinterConfig;
  jobs: Jobs;
  started: Date;
  log: Log;
  maxBytes: number;
}

/** Document data that follows the attributes, and a way to tell whether it is empty. */
export interface Body {
  data: AsyncIterable<Buffer>;
  empty(): Promise<boolean>;
}

const known = new Set<number>(supportedOperations);

const operationAttributes = new Set([
  "attributes-charset",
  "attributes-natural-language",
  "compression",
  "document-format",
  "document-name",
  "document-natural-language",
  "first-index",
  "ipp-attribute-fidelity",
  "job-id",
  "job-impressions",
  "job-k-octets",
  "job-media-sheets",
  "job-name",
  "job-uri",
  "last-document",
  "limit",
  "my-jobs",
  "printer-uri",
  "requested-attributes",
  "requesting-user-name",
  "which-jobs",
]);

/** Return the requesting user of an operation group, filtered as a name value. */
function requester(op: readonly Attribute[]): string {
  return safe(str(find(op, "requesting-user-name")) ?? "anonymous", "name");
}

function reply(
  req: Message,
  status: number,
  groups: AttrGroup[] = [],
  unsupported: Attribute[] = [],
): Message {
  const op: AttrGroup = {
    tag: Group.operation,
    attrs: [
      attr.charset("attributes-charset", "utf-8"),
      attr.language("attributes-natural-language", "en"),
    ],
  };
  const extra =
    unsupported.length > 0
      ? [{ tag: Group.unsupported, attrs: unsupported }]
      : [];
  const major = req.major === 1 || req.major === 2 ? req.major : 2;
  return {
    major,
    minor: major === req.major ? req.minor : 0,
    code: status,
    id: req.id,
    groups: [op, ...extra, ...groups],
  };
}

function fail(
  req: Message,
  status: number,
  message: string,
  unsupported: Attribute[] = [],
): Message {
  const msg = reply(req, status, [], unsupported);
  msg.groups[0]!.attrs.push(attr.text("status-message", message));
  return msg;
}

function uriPath(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  return URL.canParse(uri) ? new URL(uri).pathname : undefined;
}

function seconds(ctx: Context, iso: string | undefined): number {
  if (!iso) return 0;
  return Math.max(
    0,
    Math.floor((Date.parse(iso) - ctx.started.getTime()) / 1000) + 1,
  );
}

function timeAttrs(
  ctx: Context,
  suffix: string,
  iso: string | undefined,
): Attribute[] {
  return [
    iso
      ? attr.integer(`time-at-${suffix}`, seconds(ctx, iso))
      : attr.outOfBand(`time-at-${suffix}`, Tag.noValue),
    iso
      ? attr.date(`date-time-at-${suffix}`, new Date(iso))
      : attr.outOfBand(`date-time-at-${suffix}`, Tag.noValue),
  ];
}

function jobAttributes(ctx: Context, rec: JobRecord): Attribute[] {
  const message = rec.pdf ? `${rec.message} ${basename(rec.pdf)}` : rec.message;
  return [
    attr.integer("job-id", rec.id),
    attr.uri("job-uri", `${ctx.cfg.uri}/${rec.id}`),
    attr.uri("job-printer-uri", ctx.cfg.uri),
    attr.name("job-name", rec.name),
    attr.name("job-originating-user-name", rec.user),
    attr.enum("job-state", rec.state),
    attr.keyword("job-state-reasons", ...rec.reasons),
    attr.text("job-state-message", message),
    attr.integer("job-printer-up-time", seconds(ctx, new Date().toISOString())),
    ...timeAttrs(ctx, "creation", rec.created),
    ...timeAttrs(ctx, "processing", rec.processing),
    ...timeAttrs(ctx, "completed", rec.completed),
    attr.integer("job-k-octets", Math.ceil(rec.size / 1024)),
    attr.mime("document-format", rec.format),
    attr.integer("number-of-documents", rec.received ? 1 : 0),
    attr.integer("copies", rec.settings.copies),
    ...templateAttributes(rec.settings),
    attr.integer("job-impressions-completed", rec.pages ?? 0),
    attr.integer("job-media-sheets-completed", rec.sheets ?? rec.pages ?? 0),
  ];
}

function templateAttributes(s: JobSettings): Attribute[] {
  const out = [
    attr.keyword(
      "multiple-document-handling",
      s.collate
        ? "separate-documents-collated-copies"
        : "separate-documents-uncollated-copies",
    ),
    attr.keyword("print-color-mode", s.color),
    attr.keyword("print-scaling", s.scaling),
    attr.keyword("sides", s.sides),
  ];
  if (s.orientation)
    out.push(attr.enum("orientation-requested", s.orientation));
  if (s.pages) out.push(attr.range("page-ranges", ...s.pages));
  if (s.overrides)
    out.push(
      attr.collection(
        "overrides",
        ...s.overrides.map((o) => [
          attr.range("pages", ...o.pages),
          ...(o.documents
            ? [attr.range("document-numbers", ...o.documents)]
            : []),
          ...(o.color ? [attr.keyword("print-color-mode", o.color)] : []),
        ]),
      ),
    );
  return out;
}

function jobBrief(ctx: Context, rec: JobRecord): AttrGroup {
  const all = jobAttributes(ctx, rec);
  const keep = new Set([
    "job-id",
    "job-uri",
    "job-state",
    "job-state-reasons",
    "job-state-message",
  ]);
  return { tag: Group.job, attrs: all.filter((a) => keep.has(a.name)) };
}

function selectJob(
  all: Attribute[],
  requested: readonly string[],
): Attribute[] {
  const want = new Set(requested);
  if (
    want.has("all") ||
    want.has("job-description") ||
    want.has("job-template")
  )
    return all;
  return all.filter((a) => want.has(a.name));
}

/** Check the operation group common to all requests; returns an error response or nothing. */
function checkCommon(ctx: Context, req: Message): Message | undefined {
  if (req.major !== 1 && req.major !== 2)
    return fail(req, Status.versionNotSupported, "IPP version not supported.");
  if (req.id < 1)
    return fail(req, Status.badRequest, "request-id must be positive.");
  const first = req.groups[0];
  if (first?.tag !== Group.operation)
    return fail(req, Status.badRequest, "Missing operation attributes.");
  const [cs, lang] = first.attrs;
  if (
    cs?.name !== "attributes-charset" ||
    lang?.name !== "attributes-natural-language"
  ) {
    return fail(
      req,
      Status.badRequest,
      "attributes-charset and attributes-natural-language must come first.",
    );
  }
  const charset = str(cs)?.toLowerCase();
  if (charset !== "utf-8" && charset !== "us-ascii") {
    return fail(req, Status.charsetNotSupported, "Unsupported charset.", [cs]);
  }
  if (req.groups.filter((g) => g.tag === Group.operation).length > 1) {
    return fail(req, Status.badRequest, "Repeated operation group.");
  }
  if (!known.has(req.code)) {
    return fail(req, Status.operationNotSupported, "Operation not supported.");
  }
  const printerPath = new URL(ctx.cfg.uri).pathname;
  const target = str(find(first.attrs, "printer-uri"));
  const jobUri = str(find(first.attrs, "job-uri"));
  if (target === undefined && jobUri === undefined) {
    return fail(req, Status.badRequest, "Missing printer-uri.");
  }
  if (target !== undefined && uriPath(target) !== printerPath) {
    return fail(req, Status.notFound, "Unknown printer-uri.");
  }
  return undefined;
}

function unknownOperationAttributes(req: Message): Attribute[] {
  return groupAttrs(req, Group.operation)
    .filter((a) => !operationAttributes.has(a.name))
    .map((a) => attr.outOfBand(a.name, Tag.unsupported));
}

type Creation =
  | {
      ok: true;
      settings: JobSettings;
      format: string;
      unsupported: Attribute[];
      name: string;
      user: string;
    }
  | { ok: false; response: Message };

/** Reject a document-format that the printer does not support (RFC 8011 4.2.1.1, 4.2.5.1). */
function checkDocumentFormat(ctx: Context, req: Message): Message | undefined {
  const format = find(groupAttrs(req, Group.operation), "document-format");
  const value = str(format);
  if (
    format &&
    value !== "application/octet-stream" &&
    !ctx.cfg.formats.includes(value ?? "")
  ) {
    return fail(
      req,
      Status.documentFormatNotSupported,
      "Document format not supported.",
      [format],
    );
  }
  return undefined;
}

function checkFormat(ctx: Context, req: Message): Message | undefined {
  const op = groupAttrs(req, Group.operation);
  const bad = checkDocumentFormat(ctx, req);
  if (bad) return bad;
  const compression = find(op, "compression");
  if (compression && str(compression) !== "none") {
    return fail(
      req,
      Status.compressionNotSupported,
      "Compression not supported.",
      [compression],
    );
  }
  return undefined;
}

function checkCreation(ctx: Context, req: Message): Creation {
  const op = groupAttrs(req, Group.operation);
  const formatError = checkFormat(ctx, req);
  if (formatError) return { ok: false, response: formatError };
  const { settings, unsupported, invalid } = checkTemplate(
    groupAttrs(req, Group.job),
    ctx.cfg.defaultMedia,
  );
  if (invalid)
    return { ok: false, response: fail(req, Status.badRequest, invalid) };
  unsupported.unshift(...unknownOperationAttributes(req));
  if (
    unsupported.length > 0 &&
    bool(find(op, "ipp-attribute-fidelity")) === true
  ) {
    return {
      ok: false,
      response: fail(
        req,
        Status.attributesOrValuesNotSupported,
        "Unsupported job attributes.",
        unsupported,
      ),
    };
  }
  settings.fidelity = bool(find(op, "ipp-attribute-fidelity")) === true;
  return {
    ok: true,
    settings,
    unsupported,
    format: str(find(op, "document-format")) ?? "application/octet-stream",
    name: safe(
      str(find(op, "job-name")) ?? str(find(op, "document-name")) ?? "Untitled",
      "name",
    ),
    user: requester(op),
  };
}

function okStatus(unsupported: readonly Attribute[]): number {
  return unsupported.length > 0 ? Status.okIgnoredOrSubstituted : Status.ok;
}

function lookupJob(ctx: Context, req: Message): JobRecord | Message {
  const op = groupAttrs(req, Group.operation);
  let id = num(find(op, "job-id"));
  const jobUri = str(find(op, "job-uri"));
  if (id === undefined && jobUri !== undefined) {
    const m = /\/(\d+)$/.exec(uriPath(jobUri) ?? "");
    if (!m) return fail(req, Status.notFound, "job-uri does not name a job.");
    id = Number(m[1]);
  }
  if (id === undefined)
    return fail(req, Status.badRequest, "Missing job-id or job-uri.");
  return ctx.jobs.get(id) ?? fail(req, Status.notFound, "Job not found.");
}

async function spoolDocument(
  ctx: Context,
  req: Message,
  rec: JobRecord,
  body: Body,
): Promise<Message | undefined> {
  const got = await ctx.jobs.receive(rec, body.data, ctx.maxBytes);
  if (got.kind === "too-large") {
    await ctx.jobs.finish(
      rec,
      JobState.aborted,
      "aborted-by-system",
      "Document exceeds the size limit.",
    );
    return fail(
      req,
      Status.requestEntityTooLarge,
      "Document exceeds the size limit.",
    );
  }
  if (got.kind === "interrupted") {
    await ctx.jobs.finish(
      rec,
      JobState.aborted,
      "aborted-by-system",
      "Upload interrupted.",
    );
    return fail(req, Status.badRequest, "Upload interrupted.");
  }
  if (got.kind === "closed")
    return fail(req, Status.notPossible, "Job was closed during the upload.");
  return undefined;
}

async function printJob(
  ctx: Context,
  req: Message,
  body: Body,
): Promise<Message> {
  const c = checkCreation(ctx, req);
  if (!c.ok) return c.response;
  const rec = await ctx.jobs.create({
    name: c.name,
    user: c.user,
    format: c.format,
    settings: c.settings,
  });
  const error = await spoolDocument(ctx, req, rec, body);
  if (error) return error;
  if (!rec.received) {
    await ctx.jobs.finish(
      rec,
      JobState.aborted,
      "aborted-by-system",
      "No document data.",
    );
    return fail(req, Status.badRequest, "No document data.");
  }
  ctx.log.info(
    `job ${rec.id}: received ${rec.size} bytes, document-format ${c.format}`,
  );
  await ctx.jobs.start(rec, c.format);
  return reply(
    req,
    okStatus(c.unsupported),
    [jobBrief(ctx, rec)],
    c.unsupported,
  );
}

function validateJob(ctx: Context, req: Message): Message {
  const c = checkCreation(ctx, req);
  return c.ok
    ? reply(req, okStatus(c.unsupported), [], c.unsupported)
    : c.response;
}

async function createJob(ctx: Context, req: Message): Promise<Message> {
  const c = checkCreation(ctx, req);
  if (!c.ok) return c.response;
  const rec = await ctx.jobs.create({
    name: c.name,
    user: c.user,
    format: c.format,
    settings: c.settings,
  });
  ctx.jobs.armTimeout(rec);
  return reply(
    req,
    okStatus(c.unsupported),
    [jobBrief(ctx, rec)],
    c.unsupported,
  );
}

async function sendDocument(
  ctx: Context,
  req: Message,
  body: Body,
): Promise<Message> {
  const rec = lookupJob(ctx, req);
  if (!("state" in rec)) return rec;
  const op = groupAttrs(req, Group.operation);
  const last = bool(find(op, "last-document"));
  if (last === undefined)
    return fail(req, Status.badRequest, "Missing last-document.");
  if (isTerminal(rec.state) || !rec.reasons.includes("job-incoming")) {
    return fail(req, Status.notPossible, "Job is not accepting documents.");
  }
  const formatError = checkFormat(ctx, req);
  if (formatError) return formatError;
  const format = str(find(op, "document-format")) ?? rec.format;
  const empty = await body.empty();
  if (isTerminal(rec.state))
    return fail(req, Status.notPossible, "Job is not accepting documents.");
  if (rec.received && !empty) {
    return fail(
      req,
      Status.multipleDocumentJobsNotSupported,
      "Only one document per job is supported.",
    );
  }
  if (!empty) {
    const error = await spoolDocument(ctx, req, rec, body);
    if (error) return error;
    ctx.log.info(
      `job ${rec.id}: received ${rec.size} bytes, document-format ${format}`,
    );
    rec.format = format;
  }
  const unsupported = unknownOperationAttributes(req);
  if (!last) {
    ctx.jobs.armTimeout(rec);
  } else if (rec.received) {
    await ctx.jobs.start(rec, rec.format);
  } else {
    await ctx.jobs.finish(
      rec,
      JobState.aborted,
      "aborted-by-system",
      "No document data.",
    );
  }
  return reply(req, okStatus(unsupported), [jobBrief(ctx, rec)], unsupported);
}

async function closeJob(ctx: Context, req: Message): Promise<Message> {
  const rec = lookupJob(ctx, req);
  if (!("state" in rec)) return rec;
  if (isTerminal(rec.state) || !rec.reasons.includes("job-incoming")) {
    return fail(req, Status.notPossible, "Job is already closed.");
  }
  if (rec.received) await ctx.jobs.start(rec, rec.format);
  else
    await ctx.jobs.finish(
      rec,
      JobState.aborted,
      "aborted-by-system",
      "No document data.",
    );
  return reply(req, Status.ok, [jobBrief(ctx, rec)]);
}

async function cancelJob(ctx: Context, req: Message): Promise<Message> {
  const rec = lookupJob(ctx, req);
  if (!("state" in rec)) return rec;
  if (isTerminal(rec.state))
    return fail(req, Status.notPossible, "Job is already finished.");
  if (!(await ctx.jobs.cancel(rec)))
    return fail(req, Status.notPossible, "Job is already being published.");
  return reply(req, Status.ok);
}

async function cancelMyJobs(ctx: Context, req: Message): Promise<Message> {
  const user = requester(groupAttrs(req, Group.operation));
  await Promise.all(
    ctx.jobs
      .list()
      .filter((rec) => !isTerminal(rec.state) && rec.user === user)
      .map((rec) => ctx.jobs.cancel(rec)),
  );
  return reply(req, Status.ok);
}

function getJobAttributes(ctx: Context, req: Message): Message {
  const rec = lookupJob(ctx, req);
  if (!("state" in rec)) return rec;
  const requested = strs(
    find(groupAttrs(req, Group.operation), "requested-attributes"),
  );
  const attrs = selectJob(
    jobAttributes(ctx, rec),
    requested.length > 0 ? requested : ["all"],
  );
  return reply(req, Status.ok, [{ tag: Group.job, attrs }]);
}

function getJobs(ctx: Context, req: Message): Message {
  const op = groupAttrs(req, Group.operation);
  const which = str(find(op, "which-jobs")) ?? "not-completed";
  if (!["completed", "not-completed", "all"].includes(which)) {
    return fail(
      req,
      Status.attributesOrValuesNotSupported,
      "Unsupported which-jobs.",
      [find(op, "which-jobs")!],
    );
  }
  const limit = num(find(op, "limit")) ?? Number.MAX_SAFE_INTEGER;
  const user = bool(find(op, "my-jobs")) ? requester(op) : undefined;
  const requested = strs(find(op, "requested-attributes"));
  const jobs = ctx.jobs
    .list()
    .filter(
      (j) => which === "all" || (which === "completed") === isTerminal(j.state),
    )
    .filter((j) => user === undefined || j.user === user)
    .slice(0, Math.max(0, limit));
  const groups = jobs.map((j) => ({
    tag: Group.job,
    attrs: selectJob(
      jobAttributes(ctx, j),
      requested.length > 0 ? requested : ["job-id", "job-uri"],
    ),
  }));
  return reply(req, Status.ok, groups);
}

async function getPrinterAttributes(
  ctx: Context,
  req: Message,
): Promise<Message> {
  const bad = checkDocumentFormat(ctx, req);
  if (bad) return bad;
  const requested = strs(
    find(groupAttrs(req, Group.operation), "requested-attributes"),
  );
  const status = {
    accepting: true,
    processing: ctx.jobs.busy,
    queued: ctx.jobs.queued,
    started: ctx.started,
    free: await ctx.jobs.free(),
  };
  const attrs = selectAttributes(
    printerAttributes(ctx.cfg, status, new Date()),
    requested,
  );
  return reply(req, Status.ok, [{ tag: Group.printer, attrs }]);
}

/** Handle one decoded IPP request and return the response message. */
export async function handle(
  ctx: Context,
  req: Message,
  body: Body,
): Promise<Message> {
  const error = checkCommon(ctx, req);
  if (error) return error;
  ctx.log.debug(
    `request ${req.id}: operation 0x${req.code.toString(16).padStart(4, "0")}`,
  );
  switch (req.code) {
    case Op.printJob:
      return printJob(ctx, req, body);
    case Op.validateJob:
      return validateJob(ctx, req);
    case Op.createJob:
      return createJob(ctx, req);
    case Op.sendDocument:
      return sendDocument(ctx, req, body);
    case Op.closeJob:
      return closeJob(ctx, req);
    case Op.cancelJob:
      return cancelJob(ctx, req);
    case Op.cancelMyJobs:
      return cancelMyJobs(ctx, req);
    case Op.getJobAttributes:
      return getJobAttributes(ctx, req);
    case Op.getJobs:
      return getJobs(ctx, req);
    case Op.getPrinterAttributes:
      return getPrinterAttributes(ctx, req);
    case Op.identifyPrinter:
      ctx.log.info("Identify-Printer requested.");
      return reply(req, Status.ok);
    default:
      return fail(
        req,
        Status.operationNotSupported,
        "Operation not supported.",
      );
  }
}
