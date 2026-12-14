import { expect, type Page } from "@playwright/test";
import { offline as test } from "peer-file-send/testing/fixtures.js";
import { pdf } from "./files.ts";

interface Lock extends EventTarget {
  released: boolean;
  release: () => Promise<void>;
}

declare global {
  interface Window {
    locks: Lock[];
  }
}

/** A screen wake lock that records its locks in `window.locks`, so that a test can see and drop them. */
function fake(): void {
  const locks: Lock[] = [];
  Object.assign(window, { locks });
  Object.defineProperty(navigator, "wakeLock", {
    configurable: true,
    value: {
      request: (type: string) => {
        const lock = Object.assign(new EventTarget(), {
          type,
          released: false,
          release: () => {
            if (!lock.released) {
              lock.released = true;
              lock.dispatchEvent(new Event("release"));
            }
            return Promise.resolve();
          },
        });
        locks.push(lock);
        return Promise.resolve(lock);
      },
    },
  });
}

function held(page: Page): Promise<number> {
  return page.evaluate(() => window.locks.filter((l) => !l.released).length);
}

function asked(page: Page): Promise<number> {
  return page.evaluate(() => window.locks.length);
}

test("the station keeps the screen on, and asks again after the browser drops the lock", async ({
  context,
}) => {
  await context.addInitScript(fake);
  const desk = await context.newPage();
  await desk.goto("./");
  await desk.getByRole("button", { name: /Open a print station/ }).click();
  await expect(desk.locator("#station-state")).toHaveText("Listening");
  await expect.poll(() => held(desk)).toBe(1);
  await expect(desk.locator("#station .awake")).toBeVisible();

  await desk.evaluate(() => window.locks.at(-1)?.release());
  await expect(desk.locator("#station .awake")).toBeHidden();
  await desk.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect.poll(() => held(desk)).toBe(1);
  expect(await asked(desk)).toBe(2);
  await expect(desk.locator("#station .awake")).toBeVisible();
});

test("a sender keeps the screen on while its file is open, and lets it go after the result", async ({
  context,
}) => {
  test.setTimeout(90_000);
  await context.addInitScript(fake);
  const desk = await context.newPage();
  await desk.goto("./");
  await desk.getByRole("button", { name: /Open a print station/ }).click();
  await expect(desk.locator("#station-state")).toHaveText("Listening");
  const words = (
    await desk.locator("#station-words li").allTextContents()
  ).join("-");

  const sender = await context.newPage();
  await sender.goto(`./#${words}`);
  await expect(sender.locator("#sender-state")).toHaveText("Connected", {
    timeout: 30_000,
  });
  expect(await asked(sender)).toBe(0);
  await sender
    .locator("#pick")
    .setInputFiles([
      { name: "report.pdf", mimeType: "application/pdf", buffer: await pdf(1) },
    ]);
  await sender.locator("#send").click();
  const row = sender.locator(".item", { hasText: "report.pdf" });
  await expect(row).toContainText("At the station", { timeout: 30_000 });
  expect(await held(sender)).toBe(1);

  const item = desk.locator(".item", { hasText: "report.pdf" });
  await expect(item).toContainText("ready to print", { timeout: 30_000 });
  await item.getByRole("button", { name: "Decline" }).click();
  await expect(row).toContainText("Declined");
  await expect.poll(() => held(sender)).toBe(0);
});
