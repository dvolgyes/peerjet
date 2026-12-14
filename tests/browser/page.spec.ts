import { expect } from "@playwright/test";
import { offline as test } from "peer-file-send/testing/fixtures.js";

test("the home view loads with no error and no CSP violation", async ({
  page,
}) => {
  await page.goto("./");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Print from any device.",
  );
  await expect(page.locator("#station")).toBeHidden();
  await expect(page.locator("#sender")).toBeHidden();
});

test("the help lists the licences of the page", async ({ page }) => {
  await page.goto("./");
  await page.getByRole("button", { name: "How it works" }).click();
  await expect(page.locator("#licenses")).toContainText("pdf-lib");
  await expect(page.locator("#licenses")).toContainText("peer-file-send");
});

test("the station entry refuses an empty or a wrong code and keeps it", async ({
  page,
}) => {
  await page.goto("./");
  const field = page.getByRole("textbox", { name: "Station words or code" });
  await expect(field).not.toBeFocused();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.locator("#connect-error")).toHaveText(
    "Check the words or code and try again. The station code is empty.",
  );
  await field.fill("apple banana");
  await field.press("Enter");
  await expect(page.locator("#connect-error")).toContainText(
    "Check the words or code and try again.",
  );
  await expect(field).toHaveValue("apple banana");
  await expect(field).toBeFocused();
  await expect(page.locator("#sender")).toBeHidden();
});

test("a scan without a camera returns to the entry with the reason", async ({
  page,
}) => {
  await page.goto("./");
  const field = page.getByRole("textbox", { name: "Station words or code" });
  await field.fill("kept");
  await page.evaluate(() =>
    Object.defineProperty(navigator, "mediaDevices", { value: undefined }),
  );
  await page.getByRole("button", { name: "Scan QR" }).click();
  await expect(page.locator("#connect-error")).toHaveText(
    "Camera unavailable. Enter the station words or code instead.",
  );
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("kept");
});

test("the home heading is one centered line above wide centered tickets", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("./");
  const box = async (s: string) => {
    const b = await page.locator(s).boundingBox();
    if (b === null) throw new Error(`${s} is not shown`);
    return b;
  };
  const head = await box(".home h1");
  const tickets = await box(".tickets");
  const size = await page
    .locator(".home h1")
    .evaluate((e) => Number.parseFloat(getComputedStyle(e).fontSize));
  expect(head.height).toBeLessThan(size * 1.5);
  expect(head.y + head.height).toBeLessThanOrEqual(tickets.y);
  expect(Math.abs(head.x + head.width / 2 - 640)).toBeLessThan(40);
  expect(Math.abs(tickets.x + tickets.width / 2 - 640)).toBeLessThan(2);
  expect(tickets.width).toBeGreaterThanOrEqual(750);
});
