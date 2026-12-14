import type { Page } from "@playwright/test";

declare global {
  interface Window {
    readonly prints?: string[];
  }
}

/**
 * Replaces the print dialog of the station's print frames with a record of the calls, so that a test can see each
 * print without a dialog. The page code does not change: only the frame's window, as the page sees it.
 */
export async function record(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const list: string[] = [];
    Object.defineProperty(window, "prints", { value: list });
    const real = Object.getOwnPropertyDescriptor(
      HTMLIFrameElement.prototype,
      "contentWindow",
    );
    Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
      get(this: HTMLIFrameElement) {
        if (!this.classList.contains("sheet"))
          return real?.get?.call(this) ?? null;
        return { focus() {}, print: () => list.push(this.title) };
      },
    });
  });
}

/** The titles of the frames that printed, in order. */
export function prints(page: Page): Promise<string[]> {
  return page.evaluate(() => [...(window.prints ?? [])]);
}
