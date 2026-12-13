import assert from "node:assert/strict";
import { test } from "node:test";

import { attr, find } from "./attrs.js";
import type { Message } from "./codec.js";
import { Group, Status, Tag } from "./constants.js";
import { conform, safe } from "./strings.js";

const octets = (s: string) => Buffer.byteLength(s, "utf8");

await test("name values lose C0 controls and DEL (PWG 5100.14 section 8.1)", () => {
  assert.equal(safe("a\u0000b\u0007c\td\ne\rf\u007fg", "name"), "abcdefg");
});

await test("text values keep CR, LF and HT only (PWG 5100.14 section 8.3)", () => {
  assert.equal(safe("a\u0000b\tc\nd\re\u001bf\u007f", "text"), "ab\tc\nd\ref");
});

await test("truncation composes characters and drops partial ones (PWG 5100.14 section 13.1)", () => {
  assert.equal(safe("Héllo¡", "text", 6), "Héllo");
});

await test("truncation keeps whole grapheme clusters within the octet limit", () => {
  const flag = "\u{1f1ed}\u{1f1fa}";
  const out = safe(flag.repeat(40), "name");
  assert.equal(out, flag.repeat(31));
  assert.ok(octets(out) <= 255);
  const long = safe("é".repeat(600), "text");
  assert.equal(long, "é".repeat(511));
});

await test("conform filters name and text values in every group and collection", () => {
  const msg: Message = {
    major: 2,
    minor: 0,
    code: Status.ok,
    id: 1,
    groups: [
      {
        tag: Group.operation,
        attrs: [attr.text("status-message", "bad\u0007 news\n")],
      },
      {
        tag: Group.job,
        attrs: [
          attr.name("job-name", "x".repeat(300)),
          attr.keyword("job-state-reasons", "none"),
          {
            name: "job-originating-user-name",
            values: [
              {
                tag: Tag.nameWithLanguage,
                data: { lang: "en", text: "u\u001fser" },
              },
            ],
          },
          attr.collection("c", [attr.name("n", "in\u007fner")]),
        ],
      },
    ],
  };
  const out = conform(msg);
  const [op, job] = out.groups;
  assert.equal(
    find(op!.attrs, "status-message")!.values[0]!.data,
    "bad news\n",
  );
  const name = find(job!.attrs, "job-name")!.values[0]!.data;
  assert.equal(name, "x".repeat(255));
  assert.deepEqual(
    find(job!.attrs, "job-originating-user-name")!.values[0]!.data,
    { lang: "en", text: "user" },
  );
  assert.deepEqual(find(job!.attrs, "c")!.values[0]!.data, [
    attr.name("n", "inner"),
  ]);
  assert.deepEqual(
    find(job!.attrs, "job-state-reasons"),
    attr.keyword("job-state-reasons", "none"),
  );
  assert.equal(
    find(msg.groups[1]!.attrs, "job-name")!.values[0]!.data,
    "x".repeat(300),
  );
});
