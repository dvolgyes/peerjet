import type { Page } from "@playwright/test";

/**
 * Makes the file channels of `page` report "open" `delay` ms after they open, while their messages still arrive, as
 * Chromium can do on a busy page: a side that sends before its channel reports "open" loses the message.
 */
export async function late(page: Page, delay: number): Promise<void> {
  await page.addInitScript((wait) => {
    const create: unknown = Reflect.get(
      RTCPeerConnection.prototype,
      "createDataChannel",
    );
    if (typeof create !== "function") return;
    RTCPeerConnection.prototype.createDataChannel = function (
      this: RTCPeerConnection,
      label: string,
      init?: RTCDataChannelInit,
    ): RTCDataChannel {
      const real: unknown = Reflect.apply(create, this, [label, init]);
      if (!(real instanceof RTCDataChannel))
        throw new Error("createDataChannel gave no channel");
      if (label !== "sf-data") return real;
      let early = true;
      let opened: unknown = null;
      const channel = new Proxy(real, {
        get(target, key) {
          if (key === "readyState")
            return early && target.readyState === "open"
              ? "connecting"
              : target.readyState;
          if (key === "onopen") return opened;
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
        set(target, key, value: unknown) {
          if (key !== "onopen") return Reflect.set(target, key, value);
          opened = value;
          return true;
        },
      });
      real.addEventListener("open", () =>
        setTimeout(() => {
          early = false;
          if (typeof opened === "function")
            Reflect.apply(opened, channel, [new Event("open")]);
        }, wait),
      );
      return channel;
    };
  }, delay);
}
