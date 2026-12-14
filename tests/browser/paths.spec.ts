import { expect } from "@playwright/test";
import { offline as test } from "peer-file-send/testing/fixtures.js";

test("the print-station page opens a station at once", async ({ page }) => {
  await page.goto("./print-station/");
  await expect(page.locator("#station-state")).toHaveText("Listening");
  await expect(page.locator("#station-words li")).toHaveCount(10);
});

test("the send page asks only for the station", async ({ page }) => {
  await page.goto("./send/");
  await expect(
    page.getByRole("textbox", { name: "Station words or code" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Scan QR" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Open a print station/ }),
  ).toBeHidden();
});

test("the sender link of a station is the send page", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "only Chromium grants clipboard reads");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("./");
  await page.getByRole("button", { name: /Open a print station/ }).click();
  await expect(page.locator("#station-state")).toHaveText("Listening");
  const words = await page.locator("#station-words li").allTextContents();
  await page.locator("#copy-link").click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(link).pathname).toBe("/peerjet/send/");
  expect(new URL(link).hash).toBe(`#${words.join("-")}`);
});

test("the send and print-station pages open offline after one visit", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Playwright runs service workers only in Chromium",
  );
  await page.goto("./send/");
  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await page.goto("./print-station/");
  await expect(page.locator("#station-state")).toHaveText("Listening");
  await page.goto("./send/");
  await expect(
    page.getByRole("textbox", { name: "Station words or code" }),
  ).toBeVisible();
});
