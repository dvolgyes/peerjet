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
