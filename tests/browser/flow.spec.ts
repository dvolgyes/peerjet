import { writeFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { offline as test } from "peer-file-send/testing/fixtures.js";
import { huge, pdf, png } from "./files.ts";
import { cut } from "./cut.ts";
import { late } from "./late.ts";
import { prints, record } from "./print.ts";

async function station(page: Page): Promise<string> {
  await record(page);
  await page.goto("./");
  await page.getByRole("button", { name: /Open a print station/ }).click();
  await expect(page.locator("#station-state")).toHaveText("Listening");
  const words = await page.locator("#station-words li").allTextContents();
  expect(words).toHaveLength(10);
  return words.join("-");
}

async function connect(page: Page, words: string, at = "./"): Promise<void> {
  await page.goto(`${at}#${words}`);
  await expect(page.locator("#sender-state")).toHaveText("Connected", {
    timeout: 30_000,
  });
  await expect(page.locator("#sender-title")).toHaveText("Print station");
}

function row(page: Page, name: string) {
  return page.locator(".item", { hasText: name });
}

test("two senders send files, and the station prints one and declines one", async ({
  context,
}) => {
  test.setTimeout(90_000);
  const desk = await context.newPage();
  const words = await station(desk);
  const first = await context.newPage();
  const second = await context.newPage();
  await first.goto("./");
  await first
    .getByRole("textbox", { name: "Station words or code" })
    .fill(words.replaceAll("-", " "));
  await first.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(first.locator("#sender-state")).toHaveText("Connected", {
    timeout: 30_000,
  });
  await connect(second, words, "./send/");

  await first.locator("#pick").setInputFiles([
    { name: "report.pdf", mimeType: "application/pdf", buffer: await pdf(2) },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi") },
  ]);
  await expect(row(first, "notes.txt")).toContainText("Not sent");
  await expect(first.locator("#send")).toHaveText("Send 1 file");
  await row(first, "report.pdf")
    .getByRole("textbox", { name: "Message for the station" })
    .fill("<b>Two</b> copies, please");
  await first.locator("#send").click();
  await second
    .locator("#pick")
    .setInputFiles([
      { name: "photo.png", mimeType: "image/png", buffer: png(40, 30) },
    ]);
  await second.locator("#send").click();

  const report = row(desk, "report.pdf");
  await expect(report).toContainText("2 pages, ready to print", {
    timeout: 30_000,
  });
  await expect(report.locator(".note")).toHaveText("<b>Two</b> copies, please");
  await expect(row(first, "report.pdf")).toContainText("At the station");
  await report.getByRole("button", { name: "Print", exact: true }).click();
  expect(await prints(desk)).toEqual(["report.pdf"]);
  await report.getByRole("button", { name: "Printed" }).click();
  await expect(row(first, "report.pdf")).toContainText("Printed");

  const photo = row(desk, "photo.png");
  await expect(photo).toContainText("1 page, ready to print", {
    timeout: 30_000,
  });
  await expect(photo.locator("img.thumb")).toBeVisible();
  await photo.getByRole("button", { name: "Decline" }).click();
  await expect(row(second, "photo.png")).toContainText("Declined");
  await expect(desk.locator("iframe.sheet")).toHaveCount(0);
});

test("after a reload, the station warns before it prints a file whose print started here", async ({
  context,
}) => {
  test.setTimeout(120_000);
  const data = await pdf(1);
  const desk = await context.newPage();
  const send = async (words: string) => {
    const sender = await context.newPage();
    await connect(sender, words, "./send/");
    await sender
      .locator("#pick")
      .setInputFiles([
        { name: "report.pdf", mimeType: "application/pdf", buffer: data },
      ]);
    await sender.locator("#send").click();
    const held = row(desk, "report.pdf");
    await expect(held).toContainText("ready to print", { timeout: 30_000 });
    return held;
  };
  const first = await send(await station(desk));
  await expect(first.locator(".warning")).toHaveCount(0);
  await first.getByRole("button", { name: "Print", exact: true }).click();
  await first.getByRole("button", { name: "Printed" }).click();

  await desk.reload();
  await desk.getByRole("button", { name: /Open a print station/ }).click();
  await expect(desk.locator("#station-state")).toHaveText("Listening");
  const words = await desk.locator("#station-words li").allTextContents();
  const again = await send(words.join("-"));
  await expect(again.locator(".warning")).toContainText(
    "A print of this file started here at",
  );
  expect(await prints(desk)).toEqual([]);
});

test("an image over the pixel limit fails at the station, and the station never shows it", async ({
  context,
}) => {
  test.setTimeout(60_000);
  const desk = await context.newPage();
  const words = await station(desk);
  const sender = await context.newPage();
  await connect(sender, words, "./send/");
  await sender
    .locator("#pick")
    .setInputFiles([
      { name: "huge.png", mimeType: "image/png", buffer: huge(30_000, 30_000) },
    ]);
  await sender.locator("#send").click();
  const held = row(desk, "huge.png");
  await expect(held).toContainText(
    "Failed: PNG is larger than 10000 × 10000 pixels",
    {
      timeout: 30_000,
    },
  );
  await expect(held.locator("img")).toHaveCount(0);
  await expect(row(sender, "huge.png")).toContainText("Failed");
});

test("a file over its size limit shows its reason at the station and at its sender", async ({
  context,
}, info) => {
  test.setTimeout(60_000);
  const path = info.outputPath("big.png");
  const big = Buffer.alloc(64_000_001);
  png(1, 1).copy(big);
  await writeFile(path, big);
  const desk = await context.newPage();
  const words = await station(desk);
  const sender = await context.newPage();
  await connect(sender, words, "./send/");
  await sender.locator("#pick").setInputFiles(path);
  await sender.locator("#send").click();
  const reason = "The PNG is larger than 64 MB";
  await expect(row(sender, "big.png")).toContainText(`Refused: ${reason}`, {
    timeout: 30_000,
  });
  const shown = row(desk, "big.png");
  await expect(shown).toContainText(`Not printed: ${reason}`);
  await expect(shown.getByRole("button")).toHaveCount(0);
});

test("a kept station reopens with the same code after its key is entered", async ({
  context,
}) => {
  const desk = await context.newPage();
  const words = await station(desk);
  await desk.getByText("Keep this code").click();
  await desk.getByLabel("Keep the code in this page's address").check();
  const key = await desk.locator("#keep-key").inputValue();
  expect(key).not.toBe("");
  const kept = desk.url();
  expect(new URL(kept).hash).toBe(`#station=${words}`);
  await desk.close();

  const again = await context.newPage();
  await again.goto(kept);
  await again.getByRole("textbox", { name: "Station key" }).fill("not a key");
  await again.getByRole("button", { name: "Open the station" }).click();
  await expect(again.locator("#unlock-error")).toHaveText(
    "This is not a station key.",
  );
  await again.getByRole("textbox", { name: "Station key" }).fill(key);
  await again.getByRole("button", { name: "Open the station" }).click();
  await expect(again.locator("#station-state")).toHaveText("Listening");
  expect(
    (await again.locator("#station-words li").allTextContents()).join("-"),
  ).toBe(words);
});

test("a sender's file arrives when the station's file channel reports open late", async ({
  context,
}) => {
  const desk = await context.newPage();
  await late(desk, 500);
  const words = await station(desk);
  const phone = await context.newPage();
  await connect(phone, words);
  await phone
    .locator("#pick")
    .setInputFiles([
      { name: "photo.png", mimeType: "image/png", buffer: png(40, 30) },
    ]);
  await phone.locator("#send").click();
  await expect(row(desk, "photo.png")).toContainText("1 page, ready to print");
  await expect(row(phone, "photo.png")).toContainText("At the station");
});

test("a file whose channel closes fails at the sender, and the next file arrives", async ({
  context,
}) => {
  const desk = await context.newPage();
  const words = await station(desk);
  const phone = await context.newPage();
  await cut(phone);
  await connect(phone, words);
  await phone.locator("#pick").setInputFiles([
    { name: "first.png", mimeType: "image/png", buffer: png(40, 30) },
    { name: "second.png", mimeType: "image/png", buffer: png(30, 20) },
  ]);
  await phone.locator("#send").click();
  await expect(row(phone, "first.png")).toContainText("Failed");
  await expect(row(desk, "second.png")).toContainText("1 page, ready to print");
  await expect(row(phone, "second.png")).toContainText("At the station");
});

async function below(page: Page, selector: string): Promise<number> {
  return page.evaluate(
    (s) =>
      Math.max(
        document.documentElement.scrollHeight,
        ...[...document.querySelectorAll(s)].map(
          (e) => e.getBoundingClientRect().bottom,
        ),
      ) - innerHeight,
    selector,
  );
}

for (const [screen, size] of [
  ["a desktop", { width: 1280, height: 800 }],
  ["a phone", { width: 390, height: 700 }],
] as const) {
  test(`the station and a sender with two files fit on ${screen} screen`, async ({
    context,
  }) => {
    const desk = await context.newPage();
    await desk.setViewportSize(size);
    const words = await station(desk);
    expect(
      await below(
        desk,
        "#station-qr, #station-words li, #copy-link, #queue-empty",
      ),
    ).toBeLessThanOrEqual(0);
    const phone = await context.newPage();
    await phone.setViewportSize(size);
    await connect(phone, words);
    await phone.locator("#pick").setInputFiles([
      { name: "a.pdf", mimeType: "application/pdf", buffer: await pdf(1) },
      { name: "b.png", mimeType: "image/png", buffer: png(40, 30) },
    ]);
    await expect(phone.locator("#send")).toBeVisible();
    expect(await below(phone, "#send")).toBeLessThanOrEqual(0);
  });
}
