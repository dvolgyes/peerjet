import assert from "node:assert/strict";
import { test } from "node:test";

import { attr, find } from "./attrs.js";
import type { Message } from "./codec.js";
import { Group, Status, Tag } from "./constants.js";
import { conform, mime, safe, uri } from "./strings.js";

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

await test("long URIs lose their query, then path components (PWG 5100.14 section 13.2)", () => {
  const base = "ipp://printer.example.com/ipp";
  assert.equal(uri(`${base}/really-long-name`, 32), base);
  assert.equal(uri(`${base}?query-string`, 32), base);
  assert.equal(uri(`${base}/a/b?q=1#frag`, 32), `${base}/a`);
  assert.equal(uri(`${base}/x`, 32), `${base}/x`);
  assert.equal(uri(`ipp://${"h".repeat(40)}/ipp`, 32), undefined);
});

await test("long MIME types lose their parameters or are discarded (PWG 5100.14 section 13.3)", () => {
  assert.equal(mime("text/plain;charset=utf-8", 16), "text/plain");
  assert.equal(
    mime("text/plain;charset=utf-8", 24),
    "text/plain;charset=utf-8",
  );
  assert.equal(mime(`text/${"x".repeat(20)};a=b`, 16), undefined);
});

await test("conform shortens URI and MIME values and drops discarded ones", () => {
  const long = `ipp://h/${"p".repeat(1100)}/x`;
  const msg: Message = {
    major: 2,
    minor: 0,
    code: Status.okIgnoredOrSubstituted,
    id: 1,
    groups: [
      {
        tag: Group.unsupported,
        attrs: [
          attr.uri("job-more-info", long, "ipp://h/ok"),
          attr.mime("document-format", `a/b;${"c".repeat(300)}`),
          attr.mime("x-format", `a/${"b".repeat(300)}`),
        ],
      },
    ],
  };
  const g = conform(msg).groups[0]!.attrs;
  assert.deepEqual(
    find(g, "job-more-info")?.values.map((v) => v.data),
    ["ipp://h", "ipp://h/ok"],
  );
  assert.equal(find(g, "document-format")?.values[0]?.data, "a/b");
  assert.equal(find(g, "x-format"), undefined);
});
