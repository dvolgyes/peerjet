import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setInterval } from "node:timers/promises";

import { PDFDocument } from "pdf-lib";

import { attr, find, findIn, num, str, strs } from "./ipp/attrs.js";
import { type Attribute, decode, encode, type Message } from "./ipp/codec.js";
import { Group, JobState, Op, Status } from "./ipp/constants.js";
import { defaults } from "./ipp/template.js";
import { isTerminal } from "./jobs.js";
import { silentLog } from "./log.js";
import { type Printer, startPrinter } from "./server.js";
import { Spool } from "./spool.js";

let dir = "";
let pdf: Buffer;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "peerjet-server-"));
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  doc.addPage([595, 842]);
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
  let tries = 0;
  for await (const _ of setInterval(10)) {
    const rec = p.jobs.get(id);
    if (rec && isTerminal(rec.state)) return rec;
    if (++tries >= 500) break;
  }
  throw new Error(`job ${id} did not finish`);
}

function draft(id: number) {
  return {
    id,
    name: "n",
    user: "u",
    format: "application/pdf",
    state: JobState.pending,
    reasons: [],
    message: "",
    created: new Date().toISOString(),
    size: 0,
    settings: { ...defaults, media: { key: "k", x: 1, y: 1 } },
    received: false,
  };
}

function jobId(m: Message): number {
  const id = num(findIn(m, Group.job, "job-id"));
  assert.ok(id !== undefined, "response must carry job-id");
  return id;
}

const pdfFormat = attr.mime("document-format", "application/pdf");

void test("printer attributes describe the printer", async () => {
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

void test("Print-Job stores the PDF unchanged as 0001.pdf and emits job:completed", async () => {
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

void test("content that does not match the declared format aborts the job", async () => {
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

void test("request errors map to IPP status codes", async () => {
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

void test("oversized documents are refused", async () => {
  const p = await start("large");
  try {
    const big = Buffer.alloc(200 * 1024, 0x20);
    const chunked = await ipp(p, message(p, Op.printJob, [pdfFormat]), big);
    assert.equal(chunked.code, Status.requestEntityTooLarge);
  } finally {
    await p.close();
  }
});

void test("a declared oversized length is refused before the body is sent", async () => {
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

void test("Create-Job accepts one document and Close-Job starts it", async () => {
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

void test("job numbers continue after a restart", async () => {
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
      (await readdir(b.spool.dir)).filter((f) => f.endsWith(".pdf")).toSorted(),
      ["0001.pdf", "0002.pdf"],
    );
  } finally {
    await b.close();
  }
});

void test("concurrent reservations from two spool handles get distinct numbers", async () => {
  const path = join(dir, "race");
  const [x, y] = await Promise.all([Spool.open(path), Spool.open(path)]);
  const recs = await Promise.all(
    Array.from({ length: 20 }, (_, i) => (i % 2 ? x : y).reserve(draft)),
  );
  const ids = recs.map((r) => r.id).toSorted((a, b) => a - b);
  assert.deepEqual(
    ids,
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
});

void test("Print-Job with copies writes collated copies and reports them", async () => {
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

void test("job records written before copies support load with one copy", async () => {
  const a = await start("legacy");
  await settle(
    a,
    jobId(await ipp(a, message(a, Op.printJob, [pdfFormat]), pdf)),
  );
  await a.close();
  const path = join(dir, "legacy", ".work", "0001.json");
  const rec: unknown = JSON.parse(await readFile(path, "utf8"));
  assert.ok(
    typeof rec === "object" &&
      rec !== null &&
      "settings" in rec &&
      typeof rec.settings === "object" &&
      rec.settings !== null,
  );
  Reflect.deleteProperty(rec.settings, "copies");
  Reflect.deleteProperty(rec.settings, "margin");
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

void test("a stored job from before orientation support keeps its page orientation", async () => {
  const a = await start("legacy");
  const print = async () =>
    settle(a, jobId(await ipp(a, message(a, Op.printJob, [pdfFormat]), pdf)));
  await print();
  await print();
  await a.close();
  await Promise.all(
    [true, false].map(async (landscape, i) => {
      const path = join(dir, "legacy", ".work", `000${i + 1}.json`);
      const rec: unknown = JSON.parse(await readFile(path, "utf8"));
      assert.ok(
        typeof rec === "object" &&
          rec !== null &&
          "settings" in rec &&
          typeof rec.settings === "object" &&
          rec.settings !== null,
      );
      Reflect.deleteProperty(rec.settings, "orientation");
      Reflect.set(rec.settings, "landscape", landscape);
      await writeFile(path, JSON.stringify(rec));
    }),
  );
  const b = await start("legacy");
  try {
    const orientation = async (id: number) =>
      num(
        findIn(
          await ipp(
            b,
            message(b, Op.getJobAttributes, [attr.integer("job-id", id)]),
          ),
          Group.job,
          "orientation-requested",
        ),
      );
    assert.equal(await orientation(1), 4);
    assert.equal(await orientation(2), 3);
  } finally {
    await b.close();
  }
});

void test("a corrupt job record is skipped and the other jobs load", async () => {
  const a = await start("corrupt");
  const print = async () =>
    settle(a, jobId(await ipp(a, message(a, Op.printJob, [pdfFormat]), pdf)));
  await print();
  await print();
  await a.close();
  await writeFile(join(dir, "corrupt", ".work", "0002.json"), "{not json");
  const b = await start("corrupt");
  try {
    const status = async (id: number) =>
      (
        await ipp(
          b,
          message(b, Op.getJobAttributes, [attr.integer("job-id", id)]),
        )
      ).code;
    assert.equal(await status(1), Status.ok);
    assert.equal(await status(2), Status.notFound);
  } finally {
    await b.close();
  }
});

void test("close waits for the job record writes that started before it", async () => {
  const p = await start("drain");
  const saved = p.spool.save(draft(7)).then(() => "saved");
  await p.close();
  assert.equal(
    await Promise.race([saved, Promise.resolve("pending")]),
    "saved",
  );
});

void test("Cancel-Job is refused once the PDF is being published, and the job completes", async () => {
  const p = await start("seal");
  try {
    const gate = new EventEmitter();
    const reached = new Promise<number>((ok) => {
      const publish = p.spool.publish.bind(p.spool);
      p.spool.publish = async (id) => {
        ok(id);
        await once(gate, "open");
        return publish(id);
      };
    });
    await ipp(p, message(p, Op.printJob, [pdfFormat]), pdf);
    const id = await reached;
    const refused = await ipp(
      p,
      message(p, Op.cancelJob, [attr.integer("job-id", id)]),
    );
    gate.emit("open");
    assert.equal(refused.code, Status.notPossible);
    const rec = await settle(p, id);
    assert.equal(rec.state, JobState.completed);
  } finally {
    await p.close();
  }
});

void test("recovery completes a job whose PDF was published before the restart", async () => {
  const a = await start("adopt");
  await a.close();
  const rec = {
    ...draft(1),
    state: JobState.processing,
    received: true,
    size: pdf.length,
  };
  await writeFile(join(a.spool.work, "0001.json"), JSON.stringify(rec));
  await writeFile(a.spool.inputPath(1), pdf);
  await writeFile(a.spool.pdfPath(1), pdf);
  const b = await start("adopt");
  try {
    const got = await settle(b, 1);
    assert.equal(got.state, JobState.completed);
    assert.equal(got.pdf, b.spool.pdfPath(1));
    assert.deepEqual(await readdir(b.spool.work), ["0001.json"]);
  } finally {
    await b.close();
  }
});

void test("recovery removes the private files that a finished job left behind", async () => {
  const a = await start("tidy");
  await a.close();
  const rec = { ...draft(1), state: JobState.canceled, received: true };
  await writeFile(join(a.spool.work, "0001.json"), JSON.stringify(rec));
  await writeFile(a.spool.inputPath(1), pdf);
  await writeFile(a.spool.outputPath(1), pdf);
  const b = await start("tidy");
  try {
    assert.deepEqual(await readdir(b.spool.work), ["0001.json"]);
  } finally {
    await b.close();
  }
});

void test("a job canceled during its Send-Document upload keeps no document", async () => {
  const p = await start("late");
  try {
    const id = jobId(await ipp(p, message(p, Op.createJob)));
    const job = attr.integer("job-id", id);
    const url = new URL(p.uri.replace(/^ipp:/, "http:"));
    const req = httpRequest({
      host: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: { "content-type": "application/ipp" },
    });
    const answer = new Promise<Message | undefined>((ok, fail) => {
      req.on("error", fail);
      req.on("response", (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => {
          const d = decode(Buffer.concat(parts));
          ok(d.kind === "ok" ? d.msg : undefined);
        });
      });
    });
    req.write(
      message(p, Op.sendDocument, [
        job,
        attr.boolean("last-document", true),
        pdfFormat,
      ]),
    );
    req.write(pdf.subarray(0, 100));
    let tries = 0;
    for await (const _ of setInterval(10)) {
      const names = await readdir(p.spool.work);
      if (names.some((n) => n.endsWith(".in")) || ++tries >= 300) break;
    }
    const canceled = await ipp(p, message(p, Op.cancelJob, [job]));
    assert.equal(canceled.code, Status.ok);
    req.end(pdf.subarray(100));
    const sent = await answer;
    assert.equal(sent?.code, Status.notPossible);
    const rec = p.jobs.get(id);
    assert.equal(rec?.state, JobState.canceled);
    assert.equal(rec?.message, "Canceled.");
    await p.spool.settle();
    assert.deepEqual(
      (await readdir(p.spool.work)).filter((n) => !n.endsWith(".json")),
      ["next"],
    );
  } finally {
    await p.close();
  }
});

void test("a job-name with controls is filtered and truncated at a character boundary", async () => {
  const p = await start("names");
  try {
    const name = attr.name("job-name", `bell\u0007name${"é".repeat(200)}`);
    const id = jobId(
      await ipp(p, message(p, Op.printJob, [pdfFormat, name]), pdf),
    );
    const m = await ipp(
      p,
      message(p, Op.getJobAttributes, [attr.integer("job-id", id)]),
    );
    assert.equal(
      str(findIn(m, Group.job, "job-name")),
      `bellname${"é".repeat(123)}`,
    );
  } finally {
    await p.close();
  }
});

void test("names are cleaned when a job is created, and my-jobs still finds the job", async () => {
  const p = await start("intake");
  const user = "eve\u001b[1m";
  const as = (code: number, op: Attribute[]) =>
    encode({
      major: 2,
      minor: 0,
      code,
      id: nextId++,
      groups: [
        {
          tag: Group.operation,
          attrs: [
            attr.charset("attributes-charset", "utf-8"),
            attr.language("attributes-natural-language", "en"),
            attr.uri("printer-uri", p.uri),
            attr.name("requesting-user-name", user),
            ...op,
          ],
        },
      ],
    });
  try {
    const name = attr.name("job-name", "a\u0000b\nc");
    const id = jobId(await ipp(p, as(Op.printJob, [pdfFormat, name]), pdf));
    const rec = await settle(p, id);
    assert.equal(rec.name, "abc");
    assert.equal(rec.user, "eve[1m");
    const m = await ipp(
      p,
      as(Op.getJobs, [
        attr.keyword("which-jobs", "all"),
        attr.boolean("my-jobs", true),
      ]),
    );
    assert.deepEqual(
      m.groups
        .filter((g) => g.tag === Group.job)
        .map((g) => num(find(g.attrs, "job-id"))),
      [id],
    );
  } finally {
    await p.close();
  }
});

function get(
  url: string,
): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    httpRequest(url, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          type: res.headers["content-type"] ?? "",
          body: Buffer.concat(parts),
        }),
      );
    })
      .on("error", reject)
      .end();
  });
}

void test("printer-icons point to PNG images of growing size", async () => {
  const p = await start("icons");
  try {
    const m = await ipp(p, message(p, Op.getPrinterAttributes));
    const uris = strs(findIn(m, Group.printer, "printer-icons"));
    assert.equal(uris.length, 3);
    const pngs = await Promise.all(uris.map((u) => get(u)));
    for (const [i, r] of pngs.entries()) {
      assert.equal(r.status, 200, uris[i]);
      assert.equal(r.type, "image/png");
      assert.deepEqual(
        r.body.subarray(0, 8),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
    }
    assert.deepEqual(
      pngs.map((r) => r.body.readUInt32BE(16)),
      [48, 128, 512],
    );
  } finally {
    await p.close();
  }
});

void test("Get-Printer-Attributes rejects an unsupported document-format and reports spool space", async () => {
  const p = await start("format");
  try {
    const text = await ipp(
      p,
      message(p, Op.getPrinterAttributes, [
        attr.mime("document-format", "text/plain"),
      ]),
    );
    assert.equal(text.code, Status.documentFormatNotSupported);
    const m = await ipp(p, message(p, Op.getPrinterAttributes, [pdfFormat]));
    assert.equal(m.code, Status.ok);
    const supply = findIn(m, Group.printer, "printer-supply")?.values[0]?.data;
    assert.ok(Buffer.isBuffer(supply), "printer-supply is an octetString");
    const level = /level=(\d+);/.exec(supply.toString("latin1"));
    assert.ok(level && Number(level[1]) <= 100, "level is a percentage");
  } finally {
    await p.close();
  }
});

void test("overlapping page-ranges are a bad request", async () => {
  const p = await start("ranges");
  try {
    const m = await ipp(
      p,
      message(
        p,
        Op.validateJob,
        [],
        [
          attr.range(
            "page-ranges",
            { lower: 1, upper: 3 },
            { lower: 2, upper: 4 },
          ),
        ],
      ),
    );
    assert.equal(m.code, Status.badRequest);
  } finally {
    await p.close();
  }
});

void test("Print-Job applies page-ranges, uncollated two-sided copies and gray, and reports them", async () => {
  const p = await start("template");
  try {
    const m = await ipp(
      p,
      message(
        p,
        Op.printJob,
        [pdfFormat],
        [
          attr.integer("copies", 3),
          attr.range("page-ranges", { lower: 2, upper: 2 }),
          attr.keyword(
            "multiple-document-handling",
            "separate-documents-uncollated-copies",
          ),
          attr.keyword("sides", "two-sided-long-edge"),
          attr.keyword("print-color-mode", "monochrome"),
        ],
      ),
      pdf,
    );
    assert.equal(m.code, Status.ok);
    assert.equal((await settle(p, jobId(m))).state, JobState.completed);
    const out = await PDFDocument.load(
      await readFile(join(p.spool.dir, "0001.pdf")),
    );
    assert.equal(out.getPageCount(), 3);
    const job = await ipp(
      p,
      message(p, Op.getJobAttributes, [attr.integer("job-id", 1)]),
    );
    const at = (n: string) => findIn(job, Group.job, n);
    assert.equal(str(at("sides")), "two-sided-long-edge");
    assert.equal(str(at("print-color-mode")), "monochrome");
    assert.equal(
      str(at("multiple-document-handling")),
      "separate-documents-uncollated-copies",
    );
    assert.deepEqual(at("page-ranges")?.values[0]?.data, {
      lower: 2,
      upper: 2,
    });
    assert.equal(num(at("job-impressions-completed")), 3);
    assert.equal(num(at("job-media-sheets-completed")), 3);
  } finally {
    await p.close();
  }
});
