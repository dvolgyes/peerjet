import { expect } from "@playwright/test";
import { offline as test } from "peer-file-send/testing/fixtures.js";

test.skip(
  ({ browserName }) => browserName !== "chromium",
  "only Chromium has a fake camera",
);
test.use({
  permissions: ["camera"],
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
  },
});

for (const path of ["./", "./send/"])
  test(`the scanner of ${path} reads the camera`, async ({ page }) => {
    await page.goto(path);
    if (path === "./")
      await page.getByRole("button", { name: /Send to a printer/ }).click();
    await page.locator("#scan-start").click();
    await expect(page.locator("#scan-status")).toHaveText(
      "Point the camera at the QR code of the station.",
    );
    await page.waitForTimeout(3000);
    await expect(page.locator("#scan-status")).toHaveText(
      "Point the camera at the QR code of the station.",
    );
  });
