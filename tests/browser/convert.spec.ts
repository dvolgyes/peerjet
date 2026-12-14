import { expect } from "@playwright/test";
import { offline as test } from "peer-file-send/testing/fixtures.js";

type Result = { kind: string; head?: string; pages?: number; message?: string };

for (const kind of ["png", "jpeg"] as const)
  test(`the worker converts a ${kind.toUpperCase()} image to a one-page PDF`, async ({
    page,
  }) => {
    await page.goto("./");
    const got = await page.evaluate(async (type): Promise<Result> => {
      const base = document.baseURI;
      const { convert, limits } = await import(
        new URL("src/web/convert.js", base).href
      );
      const { a4, defaults } = await import(
        new URL("src/convert/settings.js", base).href
      );
      const canvas = new OffscreenCanvas(120, 80);
      const draw = canvas.getContext("2d");
      if (draw === null) throw new Error("no 2d context");
      draw.fillStyle = "#593ee2";
      draw.fillRect(0, 0, 120, 80);
      const blob = await canvas.convertToBlob({ type: `image/${type}` });
      const data = new Uint8Array(await blob.arrayBuffer());
      const reply = await convert(
        { kind: type, data, settings: { ...defaults, media: a4 }, limits },
        30_000,
      );
      return reply.kind === "ok"
        ? {
            kind: reply.kind,
            head: new TextDecoder().decode(reply.pdf.subarray(0, 5)),
            pages: reply.pages,
          }
        : reply;
    }, kind);
    expect(got).toEqual({ kind: "ok", head: "%PDF-", pages: 1 });
  });

test("the worker reports a broken PDF as an error", async ({ page }) => {
  await page.goto("./");
  const got = await page.evaluate(async (): Promise<Result> => {
    const base = document.baseURI;
    const { convert, limits } = await import(
      new URL("src/web/convert.js", base).href
    );
    const { a4, defaults } = await import(
      new URL("src/convert/settings.js", base).href
    );
    const data = new TextEncoder().encode("%PDF-1.7\nnot a document");
    return convert(
      { kind: "pdf", data, settings: { ...defaults, media: a4 }, limits },
      30_000,
    );
  });
  expect(got.kind).toBe("error");
});
