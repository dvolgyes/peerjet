import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";

import { attr, find, findIn, num, str, strs } from "./ipp/attrs.js";
import { type Attribute, decode, encode, type Message } from "./ipp/codec.js";
import { Group, JobState, Op, Status } from "./ipp/constants.js";
import { isTerminal } from "./jobs.js";
import { silentLog } from "./log.js";
import { type Printer, startPrinter } from "./server.js";
import { Spool } from "./spool.js";

let dir = "";
let pdf: Buffer;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "peerjet-server-"));
  const doc = await PDFDocument.create();
  doc.addPage([200, 300]);
  doc.addPage([200, 300]);
  pdf = Buffer.from(await doc.save());
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function start(spool: string): Promise<Printer> {
  return startPrinter({
    name: "Test",
    host: "127.0.0.1",
    port: 0,
    spool: join(dir, spool),
    formats: ["application/pdf", "image/pwg-raster", "image/jpeg"],
    log: silentLog,
    maxBytes: 64 * 1024,
  });
}

let nextId = 1;

function message(
  p: Printer,
  code: number,
  op: Attribute[] = [],
  job: Attribute[] = [],
  major = 2,
): Buffer {
  const groups = [
    {
      tag: Group.operation,
      attrs: [
        attr.charset("attributes-charset", "utf-8"),
        attr.language("attributes-natural-language", "en"),
        attr.uri("printer-uri", p.uri),
        attr.name("requesting-user-name", "tester"),
        ...op,
      ],
    },
    ...(job.length > 0 ? [{ tag: Group.job, attrs: job }] : []),
  ];
  return encode({
    major,
    minor: major === 1 ? 1 : 0,
    code,
    id: nextId++,
    groups,
  });
}

interface Reply {
  status: number;
  msg?: Message;
}

function post(
  p: Printer,
  chunks: Buffer[],
  headers: Record<string, string> = {},
): Promise<Reply> {
  const url = new URL(p.uri.replace(/^ipp:/, "http:"));
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: { "content-type": "application/ipp", ...headers },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => {
          const body = Buffer.concat(parts);
          const d = decode(body);
          resolve({
            status: res.statusCode ?? 0,
            ...(d.kind === "ok" ? { msg: d.msg } : {}),
          });
        });
      },
    );
    req.on("error", reject);
    if (headers["expect"]) {
      req.flushHeaders();
      return;
    }
    for (const c of chunks) req.write(c);
    req.end();
  });
}

async function ipp(
  p: Printer,
  head: Buffer,
  ...data: Buffer[]
): Promise<Message> {
  const r = await post(p, [head, ...data]);
  assert.equal(r.status, 200);
  assert.ok(r.msg, "response must decode");
  return r.msg;
}

async function settle(p: Printer, id: number) {
  for (let i = 0; i < 500; i++) {
    const rec = p.jobs.get(id);
    if (rec && isTerminal(rec.state)) return rec;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  throw new Error(`job ${id} did not finish`);
}

function jobId(m: Message): number {
  const id = num(findIn(m, Group.job, "job-id"));
  assert.ok(id !== undefined, "response must carry job-id");
  return id;
}

const pdfFormat = attr.mime("document-format", "application/pdf");

test("printer attributes describe the printer", async () => {
  const p = await start("attrs");
  try {
    const m = await ipp(p, message(p, Op.getPrinterAttributes));
    assert.equal(m.code, Status.ok);
    assert.equal(str(findIn(m, Group.printer, "printer-name")), "Test");
    assert.deepEqual(strs(findIn(m, Group.printer, "ipp-versions-supported")), [
      "1.1",
      "2.0",
    ]);
    assert.equal(findIn(m, Group.printer, "media-col-database"), undefined);
    const db = await ipp(
      p,
      message(p, Op.getPrinterAttributes, [
        attr.keyword("requested-attributes", "media-col-database"),
      ]),
    );
    assert.ok(findIn(db, Group.printer, "media-col-database"));
  } finally {
    await p.close();
  }
});

test("Print-Job stores the PDF unchanged as 0001.pdf and emits job:completed", async () => {
  const p = await start("print");
  try {
    const done = new Promise((ok) => p.jobs.once("job:completed", ok));
    const m = await ipp(
      p,
      message(p, Op.printJob, [pdfFormat]),
      pdf.subarray(0, 100),
      pdf.subarray(100),
    );
    assert.equal(m.code, Status.ok);
    assert.equal(jobId(m), 1);
    assert.deepEqual(await done, {
      jobId: 1,
      pdfPath: join(p.spool.dir, "0001.pdf"),
      format: "application/pdf",
      pageCount: 2,
    });
    assert.deepEqual(await readFile(join(p.spool.dir, "0001.pdf")), pdf);
    const attrs = await ipp(
      p,
      message(p, Op.getJobAttributes, [attr.integer("job-id", 1)]),
    );
    assert.equal(
      num(findIn(attrs, Group.job, "job-state")),
      JobState.completed,
    );
  } finally {
    await p.close();
  }
});

test("content that does not match the declared format aborts the job", async () => {
  const p = await start("mismatch");
  try {
    const m = await ipp(
      p,
      message(p, Op.printJob, [pdfFormat]),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]),
    );
    const rec = await settle(p, jobId(m));
    assert.equal(rec.state, JobState.aborted);
    assert.ok(rec.reasons.includes("document-format-error"));
    assert.deepEqual(
      (await readdir(p.spool.dir)).filter((f) => f.endsWith(".pdf")),
      [],
    );
  } finally {
    await p.close();
  }
});

test("request errors map to IPP status codes", async () => {
  const p = await start("errors");
  try {
    const text = await ipp(
      p,
      message(p, Op.printJob, [attr.mime("document-format", "text/plain")]),
      Buffer.from("hi"),
    );
    assert.equal(text.code, Status.documentFormatNotSupported);
    const gzip = await ipp(
      p,
      message(p, Op.printJob, [attr.keyword("compression", "gzip")]),
      pdf,
    );
    assert.equal(gzip.code, Status.compressionNotSupported);
    const v3 = await ipp(p, message(p, Op.getPrinterAttributes, [], [], 3));
    assert.equal(v3.code, Status.versionNotSupported);
    const truncated = await ipp(
      p,
      message(p, Op.getPrinterAttributes).subarray(0, 12),
    );
    assert.equal(truncated.code, Status.badRequest);
    const empty = await ipp(p, message(p, Op.printJob, [pdfFormat]));
    assert.equal(empty.code, Status.badRequest);
    const missing = await ipp(
      p,
      message(p, Op.getJobAttributes, [attr.integer("job-id", 999)]),
    );
    assert.equal(missing.code, Status.notFound);
    const copies = await ipp(
      p,
      message(
        p,
        Op.validateJob,
        [attr.boolean("ipp-attribute-fidelity", true)],
        [attr.integer("copies", 1000)],
      ),
    );
    assert.equal(copies.code, Status.attributesOrValuesNotSupported);
    assert.ok(
      find(
        copies.groups.find((g) => g.tag === Group.unsupported)?.attrs ?? [],
        "copies",
      ),
    );
  } finally {
    await p.close();
  }
});

test("oversized documents are refused", async () => {
  const p = await start("large");
  try {
    const big = Buffer.alloc(200 * 1024, 0x20);
    const chunked = await ipp(p, message(p, Op.printJob, [pdfFormat]), big);
    assert.equal(chunked.code, Status.requestEntityTooLarge);
  } finally {
    await p.close();
  }
});

test("a declared oversized length is refused before the body is sent", async () => {
  const p = await start("early");
  try {
    const early = await post(p, [], {
      expect: "100-continue",
      "content-length": String(10 * 1024 * 1024),
    });
    assert.equal(early.status, 413);
  } finally {
    await p.close();
  }
});

test("Create-Job accepts one document and Close-Job starts it", async () => {
  const p = await start("create");
  try {
    const id = jobId(await ipp(p, message(p, Op.createJob)));
    const job = attr.integer("job-id", id);
    const first = await ipp(
      p,
      message(p, Op.sendDocument, [
        job,
        attr.boolean("last-document", false),
        pdfFormat,
      ]),
      pdf,
    );
    assert.equal(first.code, Status.ok);
    const second = await ipp(
      p,
      message(p, Op.sendDocument, [job, attr.boolean("last-document", false)]),
      pdf,
    );
    assert.equal(second.code, Status.multipleDocumentJobsNotSupported);
    assert.equal(
      (await ipp(p, message(p, Op.closeJob, [job]))).code,
      Status.ok,
    );
    assert.equal((await settle(p, id)).state, JobState.completed);
  } finally {
    await p.close();
  }
});

test("job numbers continue after a restart", async () => {
  const a = await start("restart");
  const first = jobId(await ipp(a, message(a, Op.printJob, [pdfFormat]), pdf));
  await settle(a, first);
  await a.close();
  const b = await start("restart");
  try {
    const second = jobId(
      await ipp(b, message(b, Op.printJob, [pdfFormat]), pdf),
    );
    assert.equal(second, first + 1);
    await settle(b, second);
    assert.deepEqual(
      (await readdir(b.spool.dir)).filter((f) => f.endsWith(".pdf")).sort(),
      ["0001.pdf", "0002.pdf"],
    );
  } finally {
    await b.close();
  }
});

test("concurrent reservations from two spool handles get distinct numbers", async () => {
  const path = join(dir, "race");
  const [x, y] = await Promise.all([Spool.open(path), Spool.open(path)]);
  const make = (id: number) => ({
    id,
    name: "n",
    user: "u",
    format: "application/pdf",
    state: JobState.pending,
    reasons: [],
    message: "",
    created: new Date().toISOString(),
    size: 0,
    settings: {
      media: { key: "k", x: 1, y: 1 },
      landscape: false,
      copies: 1,
      margin: 0,
    },
    received: false,
  });
  const recs = await Promise.all(
    Array.from({ length: 20 }, (_, i) => (i % 2 ? x : y).reserve(make)),
  );
  const ids = recs.map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual(
    ids,
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
});

test("Print-Job with copies writes collated copies and reports them", async () => {
  const p = await start("copies");
  try {
    const m = await ipp(
      p,
      message(p, Op.printJob, [pdfFormat], [attr.integer("copies", 2)]),
      pdf,
    );
    assert.equal(m.code, Status.ok);
    const rec = await settle(p, jobId(m));
    assert.equal(rec.state, JobState.completed);
    const out = await PDFDocument.load(
      await readFile(join(p.spool.dir, "0001.pdf")),
    );
    assert.equal(out.getPageCount(), 4);
    const attrs = await ipp(
      p,
      message(p, Op.getJobAttributes, [attr.integer("job-id", 1)]),
    );
    assert.equal(num(findIn(attrs, Group.job, "copies")), 2);
    assert.equal(num(findIn(attrs, Group.job, "job-impressions-completed")), 4);
  } finally {
    await p.close();
  }
});

test("job records written before copies support load with one copy", async () => {
  const a = await start("legacy");
  await settle(
    a,
    jobId(await ipp(a, message(a, Op.printJob, [pdfFormat]), pdf)),
  );
  await a.close();
  const path = join(dir, "legacy", ".work", "0001.json");
  const rec = JSON.parse(await readFile(path, "utf8")) as {
    settings: Record<string, unknown>;
  };
  delete rec.settings.copies;
  delete rec.settings.margin;
  await writeFile(path, JSON.stringify(rec));
  const b = await start("legacy");
  try {
    const attrs = await ipp(
      b,
      message(b, Op.getJobAttributes, [attr.integer("job-id", 1)]),
    );
    assert.equal(attrs.code, Status.ok);
    assert.equal(num(findIn(attrs, Group.job, "copies")), 1);
  } finally {
    await b.close();
  }
});
