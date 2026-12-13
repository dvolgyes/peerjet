import assert from "node:assert/strict";
import { test } from "node:test";

import { attr, find, num, str, strs } from "./attrs.js";
import type { Attribute } from "./codec.js";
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
  },
  { accepting: true, processing: false, queued: 0, started: new Date(0) },
  new Date(0),
);

function printer(name: string): Attribute {
  const a = find(attrs, name);
  assert.ok(a, `${name} must be present`);
  return a;
}

test("copies within copies-supported are applied, others are unsupported", () => {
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

test("the output bin is face-down so clients keep the page order", () => {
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

test("the default color mode is color", () => {
  assert.equal(str(printer("print-color-mode-default")), "color");
});

test("each media size is offered with standard margins and borderless", () => {
  const db = printer("media-col-database").values;
  const margins = db.map((v) =>
    num(find(v.data as Attribute[], "media-top-margin")),
  );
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
  const def = printer("media-col-default").values[0]?.data as Attribute[];
  assert.equal(num(find(def, "media-top-margin")), 423);
});

test("media-col margins select the printable area", () => {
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
