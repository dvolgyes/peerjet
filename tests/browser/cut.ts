import type { Page } from "@playwright/test";

/** Closes the first file channel of `page` right after it sends its first binary part, as a dropped connection does. */
export async function cut(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const create: unknown = Reflect.get(
      RTCPeerConnection.prototype,
      "createDataChannel",
    );
    if (typeof create !== "function") return;
    let done = false;
    RTCPeerConnection.prototype.createDataChannel = function (
      this: RTCPeerConnection,
      label: string,
      init?: RTCDataChannelInit,
    ): RTCDataChannel {
      const real: unknown = Reflect.apply(create, this, [label, init]);
      if (!(real instanceof RTCDataChannel))
        throw new Error("createDataChannel gave no channel");
      if (label !== "sf-data" || done) return real;
      done = true;
      const send: unknown = Reflect.get(real, "send");
      if (typeof send !== "function") return real;
      Reflect.set(real, "send", (data: unknown) => {
        Reflect.apply(send, real, [data]);
        if (typeof data !== "string") real.close();
      });
      return real;
    };
  });
}
