import assert from "node:assert/strict";
import { test } from "node:test";

import { attr, bool, find, num, str, strs } from "./attrs.js";
import type { Attribute, Data } from "./codec.js";
import { mediaList, printerAttributes } from "./printer.js";
import { checkTemplate } from "./template.js";

const a4 = mediaList[0]!;

function check(...job: Attribute[]) {
  return checkTemplate(job, a4);
}

function sizeCol(margin: number): Attribute {
  return attr.collection("media-col", [
    attr.collection("media-size", [
      attr.integer("x-dimension", a4.x),
      attr.integer("y-dimension", a4.y),
    ]),
    attr.integer("media-bottom-margin", margin),
    attr.integer("media-left-margin", margin),
    attr.integer("media-right-margin", margin),
    attr.integer("media-top-margin", margin),
  ]);
}

const attrs = printerAttributes(
  {
    name: "Test",
    uri: "ipp://127.0.0.1:8631/ipp/print",
    formats: ["application/pdf"],
    defaultMedia: a4,
    maxBytes: 256_000_000,
  },
  {
    accepting: true,
    processing: false,
    queued: 0,
    started: new Date(0),
    free: 40,
  },
  new Date(0),
);

function members(d: Data | undefined): Attribute[] {
  assert.ok(Array.isArray(d), "value must be a collection");
  return d;
}

function printer(name: string): Attribute {
  const a = find(attrs, name);
  assert.ok(a, `${name} must be present`);
  return a;
}

await test("copies within copies-supported are applied, others are unsupported", () => {
  assert.deepEqual(printer("copies-supported").values[0]?.data, {
    lower: 1,
    upper: 999,
  });
  const two = check(attr.integer("copies", 2));
  assert.equal(two.settings.copies, 2);
  assert.deepEqual(two.unsupported, []);
  assert.equal(check().settings.copies, 1);
  for (const n of [0, 1000]) {
    const r = check(attr.integer("copies", n));
    assert.equal(r.settings.copies, 1);
    assert.equal(r.unsupported.length, 1, `copies ${n}`);
  }
});

await test("the output bin is face-down so clients keep the page order", () => {
  assert.equal(str(printer("output-bin-default")), "face-down");
  assert.deepEqual(strs(printer("output-bin-supported")), ["face-down"]);
  assert.deepEqual(
    check(attr.keyword("output-bin", "face-down")).unsupported,
    [],
  );
  assert.equal(
    check(attr.keyword("output-bin", "face-up")).unsupported.length,
    1,
  );
});

await test("the printer reports IPP Everywhere as a logical device (PWG 5100.14 section 7.1)", () => {
  assert.deepEqual(strs(printer("ipp-features-supported")), [
    "ipp-everywhere",
    "ipp-everywhere-server",
  ]);
});

await test("the default color mode is color", () => {
  assert.equal(str(printer("print-color-mode-default")), "color");
});

await test("each media size is offered with standard margins and borderless", () => {
  const db = printer("media-col-database").values;
  const margins = db.map((v) => num(find(members(v.data), "media-top-margin")));
  assert.equal(db.length, mediaList.length * 2);
  assert.deepEqual(
    margins.toSorted((x, y) => (x ?? 0) - (y ?? 0)),
    [0, 0, 423, 423],
  );
  for (const side of ["bottom", "left", "right", "top"])
    assert.deepEqual(
      printer(`media-${side}-margin-supported`).values.map((v) => v.data),
      [0, 423],
    );
  const def = members(printer("media-col-default").values[0]?.data);
  assert.equal(num(find(def, "media-top-margin")), 423);
});

await test("media-col margins select the printable area", () => {
  assert.equal(check().settings.margin, 423);
  assert.equal(check(attr.keyword("media", a4.key)).settings.margin, 423);
  const bordered = check(sizeCol(423));
  assert.deepEqual(bordered.unsupported, []);
  assert.equal(bordered.settings.margin, 423);
  const borderless = check(sizeCol(0));
  assert.deepEqual(borderless.unsupported, []);
  assert.equal(borderless.settings.margin, 0);
  assert.equal(check(sizeCol(500)).unsupported.length, 1);
});

await test("page-ranges select ascending input pages; misordered ranges are a bad request", () => {
  assert.equal(bool(printer("page-ranges-supported")), true);
  const ok = check(
    attr.range("page-ranges", { lower: 1, upper: 3 }, { lower: 5, upper: 5 }),
  );
  assert.deepEqual(ok.unsupported, []);
  assert.deepEqual(ok.settings.pages, [
    { lower: 1, upper: 3 },
    { lower: 5, upper: 5 },
  ]);
  assert.equal(check().settings.pages, undefined);
  for (const bad of [
    [
      { lower: 4, upper: 6 },
      { lower: 1, upper: 2 },
    ],
    [
      { lower: 1, upper: 3 },
      { lower: 3, upper: 4 },
    ],
  ])
    assert.match(
      check(attr.range("page-ranges", ...bad)).invalid ?? "",
      /page-ranges/,
    );
  for (const bad of [
    { lower: 0, upper: 2 },
    { lower: 3, upper: 2 },
  ])
    assert.equal(check(attr.range("page-ranges", bad)).unsupported.length, 1);
  assert.equal(check(attr.integer("page-ranges", 1)).unsupported.length, 1);
});

await test("print-color-mode monochrome is applied, auto prints in color", () => {
  assert.equal(check().settings.color, "color");
  assert.equal(
    check(attr.keyword("print-color-mode", "auto")).settings.color,
    "color",
  );
  const mono = check(attr.keyword("print-color-mode", "monochrome"));
  assert.deepEqual(mono.unsupported, []);
  assert.equal(mono.settings.color, "monochrome");
  assert.equal(
    check(attr.keyword("print-color-mode", "bi-level")).unsupported.length,
    1,
  );
});

await test("multiple-document-handling selects collated or uncollated copies", () => {
  assert.equal(
    str(printer("multiple-document-handling-default")),
    "separate-documents-collated-copies",
  );
  assert.deepEqual(strs(printer("multiple-document-handling-supported")), [
    "separate-documents-uncollated-copies",
    "separate-documents-collated-copies",
  ]);
  assert.equal(check().settings.collate, true);
  const r = check(
    attr.keyword(
      "multiple-document-handling",
      "separate-documents-uncollated-copies",
    ),
  );
  assert.deepEqual(r.unsupported, []);
  assert.equal(r.settings.collate, false);
  assert.equal(
    check(attr.keyword("multiple-document-handling", "single-document"))
      .unsupported.length,
    1,
  );
});

await test("two-sided printing is accepted and recorded", () => {
  assert.deepEqual(strs(printer("sides-supported")), [
    "one-sided",
    "two-sided-long-edge",
    "two-sided-short-edge",
  ]);
  assert.equal(check().settings.sides, "one-sided");
  const r = check(attr.keyword("sides", "two-sided-short-edge"));
  assert.deepEqual(r.unsupported, []);
  assert.equal(r.settings.sides, "two-sided-short-edge");
  assert.equal(check(attr.keyword("sides", "both")).unsupported.length, 1);
});

function override(...list: Attribute[]): Attribute[] {
  return list;
}

function pages(lower: number, upper: number): Attribute {
  return attr.range("pages", { lower, upper });
}

await test("overrides change the color mode of selected pages", () => {
  assert.deepEqual(strs(printer("overrides-supported")), [
    "pages",
    "document-numbers",
    "print-color-mode",
  ]);
  const mono = attr.keyword("print-color-mode", "monochrome");
  const r = check(
    attr.collection(
      "overrides",
      override(pages(1, 1), mono),
      override(
        pages(3, 4),
        attr.range("document-numbers", { lower: 1, upper: 1 }),
        mono,
      ),
    ),
  );
  assert.deepEqual(r.unsupported, []);
  assert.deepEqual(r.settings.overrides, [
    { pages: [{ lower: 1, upper: 1 }], color: "monochrome" },
    {
      pages: [{ lower: 3, upper: 4 }],
      documents: [{ lower: 1, upper: 1 }],
      color: "monochrome",
    },
  ]);
  const overlap = check(
    attr.collection(
      "overrides",
      override(pages(1, 2), mono),
      override(pages(2, 3), mono),
    ),
  );
  assert.match(overlap.invalid ?? "", /overrides/);
  assert.match(
    check(attr.collection("overrides", override(mono))).invalid ?? "",
    /pages/,
  );
  assert.equal(
    check(
      attr.collection(
        "overrides",
        override(pages(1, 1), attr.keyword("media", a4.key)),
      ),
    ).unsupported.length,
    1,
  );
});

await test("printer information attributes describe icons, supplies and preferences", () => {
  assert.deepEqual(strs(printer("printer-get-attributes-supported")), [
    "document-format",
  ]);
  assert.equal(bool(printer("preferred-attributes-supported")), false);
  assert.deepEqual(strs(printer("printer-icons")), [
    "http://127.0.0.1:8631/icon-sm.png",
    "http://127.0.0.1:8631/icon.png",
    "http://127.0.0.1:8631/icon-lg.png",
  ]);
  const supply = printer("printer-supply").values.flatMap((v) =>
    Buffer.isBuffer(v.data) ? [v.data.toString("latin1")] : [],
  );
  assert.deepEqual(supply, [
    "index=1;class=supplyThatIsConsumed;type=other;unit=percent;maxcapacity=100;level=40;colorantname=unknown;",
  ]);
  assert.deepEqual(strs(printer("printer-supply-description")), [
    "Spool disk space",
  ]);
  assert.equal(
    str(printer("printer-supply-info-uri")),
    "http://127.0.0.1:8631/",
  );
  for (const name of ["page-ranges", "multiple-document-handling", "overrides"])
    assert.ok(
      strs(printer("job-creation-attributes-supported")).includes(name),
      name,
    );
});

await test("print-scaling is advertised with all PWG 5100.16 values and applied", () => {
  const supported = strs(find(attrs, "print-scaling-supported"));
  assert.deepEqual(supported.toSorted(), [
    "auto",
    "auto-fit",
    "fill",
    "fit",
    "none",
  ]);
  assert.equal(str(find(attrs, "print-scaling-default")), "auto");
  assert.ok(
    strs(find(attrs, "job-creation-attributes-supported")).includes(
      "print-scaling",
    ),
  );
  assert.equal(check().settings.scaling, "auto");
  const fill = check(attr.keyword("print-scaling", "fill"));
  assert.equal(fill.settings.scaling, "fill");
  assert.equal(fill.unsupported.length, 0);
  const bad = check(attr.keyword("print-scaling", "stretch"));
  assert.equal(bad.settings.scaling, "auto");
  assert.equal(bad.unsupported.length, 1);
});

await test("orientation-requested portrait, landscape and none are recorded; absent means automatic", () => {
  assert.deepEqual(
    find(attrs, "orientation-requested-supported")?.values.map((v) => v.data),
    [3, 4, 7],
  );
  assert.equal(check().settings.orientation, undefined);
  for (const o of [3, 4, 7]) {
    const r = check(attr.enum("orientation-requested", o));
    assert.equal(r.settings.orientation, o);
    assert.equal(r.unsupported.length, 0);
  }
  const bad = check(attr.enum("orientation-requested", 5));
  assert.equal(bad.settings.orientation, undefined);
  assert.equal(bad.unsupported.length, 1);
});

await test("printer-dns-sd-name is reported only when the printer is advertised", () => {
  const status = {
    accepting: true,
    processing: false,
    queued: 0,
    started: new Date(0),
    free: 40,
  };
  const base = {
    name: "Test",
    uri: "ipp://127.0.0.1:8631/ipp/print",
    formats: ["application/pdf"],
    defaultMedia: a4,
    maxBytes: 256_000_000,
  };
  assert.equal(find(attrs, "printer-dns-sd-name"), undefined);
  const named = printerAttributes(
    { ...base, dnsSdName: "Test" },
    status,
    new Date(0),
  );
  assert.equal(str(find(named, "printer-dns-sd-name")), "Test");
});
