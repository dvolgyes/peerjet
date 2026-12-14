/** Session peers in their own processes and the relay hub, for the e2e tests. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Relays } from "peer-file-send/p2p/config.js";
import { RelayHub } from "peer-file-send/testing/hub.js";

export const wait = 45_000;
const fixture = fileURLToPath(new URL("peer.fixture.js", import.meta.url));

export async function relays(t: TestContext): Promise<Relays> {
  const hub = await RelayHub.start();
  t.after(() => hub.close());
  return {
    tracker: hub.urls("tracker"),
    nostr: hub.urls("nostr"),
    mqtt: hub.urls("mqtt"),
  };
}

export async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + wait;
  while (!check()) {
    assert.ok(Date.now() < deadline, `${what}: no change in ${wait} ms`);
    // oxlint-disable-next-line no-await-in-loop
    await sleep(20);
  }
}

export interface Peer {
  readonly send: (line: string) => void;
  readonly all: (verb: string) => string[][];
  /** Ends the process at once, as a crash or a closed laptop lid does. */
  readonly kill: () => void;
}

export async function peer(
  t: TestContext,
  net: Relays,
  role: string,
  arg: string,
): Promise<Peer> {
  const child = spawn(
    process.execPath,
    [fixture, role, JSON.stringify(net), arg],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exited = once(child, "exit");
  const events: string[][] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.startsWith("@ ")) events.push(line.slice(2).split(" "));
    else process.stderr.write(`${line}\n`);
  });
  t.after(async () => {
    child.stdin.end();
    await Promise.race([exited, sleep(5000, undefined, { ref: false })]);
    child.kill();
  });
  const all = (verb: string) =>
    events.filter(([v]) => v === verb).map(([, ...rest]) => rest);
  await until(() => all("ready").length > 0, `${role} ready`);
  return {
    send: (line) => child.stdin.write(`${line}\n`),
    all,
    kill: () => child.kill("SIGKILL"),
  };
}

export function code(station: Peer): string {
  const [[id = ""] = []] = station.all("address");
  return id;
}

export function state(sender: Peer, file: string): string | undefined {
  return sender.all("state").findLast(([f]) => f === file)?.[1];
}
