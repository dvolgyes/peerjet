import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { hostname } from "node:os";

import { decode, encode, type Message } from "./ipp/codec.js";
import { Group, Status } from "./ipp/constants.js";
import { type Body, type Context, handle } from "./ipp/operations.js";
import { attr } from "./ipp/attrs.js";
import { icons, type Media, mediaList } from "./ipp/printer.js";
import { conform } from "./ipp/strings.js";
import { advertise, instance, localHost, wildcard } from "./dnssd.js";
import { iconPng } from "./icon.js";
import { type Completed, Jobs } from "./jobs.js";
import type { Log } from "./log.js";
import { Spool } from "./spool.js";

export interface ServerOptions {
  name: string;
  host: string;
  port: number;
  advertiseHost?: string;
  /** Announce the printer over DNS-SD; `host` must then be a wildcard address. */
  advertise?: boolean;
  spool: string;
  formats: readonly string[];
  log: Log;
  maxBytes?: number;
  deadlineMs?: number;
  defaultMedia?: Media;
}

/** A running printer: its URI, its job table and a way to stop it. */
export interface Printer {
  uri: string;
  jobs: Jobs;
  spool: Spool;
  /** Stop serving, then wait for the job record writes that have started. */
  close(): Promise<void>;
}

const path = "/ipp/print";
const maxHeader = 1 << 20;

function trace(error: unknown): string {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

function printerUri(o: ServerOptions, port: number): string {
  let host = o.advertiseHost ?? o.host;
  if (!o.advertiseHost && wildcard(host)) {
    host = o.advertise ? localHost() : hostname();
    o.log.warn(
      `listening on all interfaces; advertising host name ${host} (use --advertise-host to change)`,
    );
  }
  if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
  return `ipp://${host}:${port}${path}`;
}

/** Iterate what is left of `it`; leaving a loop early keeps `it` open for the next loop. */
function rest(it: AsyncIterator<Buffer>): AsyncIterable<Buffer> {
  return { [Symbol.asyncIterator]: () => ({ next: () => it.next() }) };
}

function makeBody(
  first: Buffer,
  it: AsyncIterator<Buffer>,
): Body & { drain(limit: number): Promise<void> } {
  const pending: Buffer[] = first.length > 0 ? [first] : [];
  const chunks = rest({
    next: async () => {
      const c = pending.shift();
      return c === undefined ? it.next() : { done: false, value: c };
    },
  });
  return {
    async empty() {
      for await (const c of chunks) {
        if (c.length > 0) {
          pending.unshift(c);
          return false;
        }
      }
      return true;
    },
    data: chunks,
    async drain(limit: number) {
      let n = 0;
      for await (const c of chunks) {
        n += c.length;
        if (n > limit) throw new Error("request body exceeds the limit");
      }
    },
  };
}

function badRequest(
  buf: Buffer,
  message: string,
  status: number = Status.badRequest,
): Message {
  return {
    major: 2,
    minor: 0,
    code: status,
    id: buf.length >= 8 ? buf.readInt32BE(4) : 0,
    groups: [
      {
        tag: Group.operation,
        attrs: [
          attr.charset("attributes-charset", "utf-8"),
          attr.language("attributes-natural-language", "en"),
          attr.text("status-message", message),
        ],
      },
    ],
  };
}

function send(res: ServerResponse, msg: Message): void {
  const out = encode(conform(msg));
  res.writeHead(200, {
    "Content-Type": "application/ipp",
    "Content-Length": out.length,
  });
  res.end(out);
}

async function serveIpp(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const it = req[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let buf = Buffer.alloc(0);
  let d = decode(buf);
  if (d.kind === "more") {
    for await (const c of rest(it)) {
      buf = Buffer.concat([buf, c]);
      d = decode(buf);
      if (d.kind !== "more" || buf.length > maxHeader) break;
    }
  }
  if (d.kind === "error") {
    ctx.log.info(`malformed IPP request: ${d.reason}`);
    send(res, badRequest(buf, `Malformed request: ${d.reason}.`));
    req.destroy();
    return;
  }
  if (d.kind === "more" && buf.length > maxHeader) {
    send(
      res,
      badRequest(
        buf,
        "Attributes are too large.",
        Status.requestEntityTooLarge,
      ),
    );
    req.destroy();
    return;
  }
  if (d.kind === "more") {
    send(res, badRequest(buf, "Truncated request."));
    return;
  }
  const body = makeBody(buf.subarray(d.offset), it);
  const ipp = d.msg;
  const out = await handle(ctx, ipp, body).catch((error: unknown) => {
    ctx.log.warn(`request ${ipp.id} failed: ${trace(error)}`);
    return {
      ...badRequest(buf, "Internal error.", Status.internalError),
      major: ipp.major,
      minor: ipp.minor,
    };
  });
  send(res, out);
  await body.drain(ctx.maxBytes).catch(() => req.destroy());
}

/** Rendered icons by path; each renders on its first request. */
type Pictures = Map<string, Buffer>;

function picture(pictures: Pictures, at: string): Buffer | undefined {
  const icon = icons.find((i) => i.path === at);
  if (!icon) return undefined;
  const png = pictures.get(at) ?? iconPng(icon.size);
  pictures.set(at, png);
  return png;
}

async function onRequest(
  ctx: Context,
  pictures: Pictures,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`${ctx.cfg.name}\n${ctx.cfg.uri}\n`);
    return;
  }
  const png =
    req.method === "GET" ? picture(pictures, url.pathname) : undefined;
  if (png) {
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": png.length,
    });
    res.end(png);
    return;
  }
  if (url.pathname !== path && !url.pathname.startsWith(`${path}/`)) {
    res.writeHead(404).end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST" }).end();
    return;
  }
  if (
    req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
    "application/ipp"
  ) {
    res.writeHead(400).end();
    return;
  }
  ctx.log.debug(
    `POST ${url.pathname} from ${req.socket.remoteAddress} (${req.headers["user-agent"] ?? "no agent"})`,
  );
  try {
    await serveIpp(ctx, req, res);
  } catch (error) {
    ctx.log.warn(`request failed: ${trace(error)}`);
    if (!res.headersSent)
      send(
        res,
        badRequest(Buffer.alloc(0), "Internal error.", Status.internalError),
      );
    req.destroy();
  }
}

/** Open the spool, recover stored jobs and start the IPP server. */
export async function startPrinter(o: ServerOptions): Promise<Printer> {
  const maxBytes = o.maxBytes ?? 100 * 1024 * 1024;
  const spool = await Spool.open(o.spool);
  const jobs = new Jobs(
    spool,
    {
      formats: o.formats,
      workers: 2,
      deadlineMs: o.deadlineMs ?? 120_000,
      openTimeoutMs: 60_000,
      limits: {
        maxPages: 500,
        maxPageBytes: 256 * 1024 * 1024,
        maxOutputPages: 10_000,
      },
      history: 100,
    },
    o.log,
  );
  jobs.on("job:completed", (c: Completed) => {
    o.log.info(
      `job ${c.jobId}: ${c.pageCount} page(s) from ${c.format} -> ${c.pdfPath}`,
    );
  });
  await jobs.recover();
  const ctxRef: { ctx?: Context } = {};
  const pictures: Pictures = new Map();
  const server: Server = createServer((req, res) => {
    void onRequest(ctxRef.ctx!, pictures, req, res);
  });
  server.on("checkContinue", (req, res) => {
    const length = Number(req.headers["content-length"] ?? 0);
    if (length > maxBytes + maxHeader) {
      res.writeHead(413, { Connection: "close" }).end();
      return;
    }
    res.writeContinue();
    void onRequest(ctxRef.ctx!, pictures, req, res);
  });
  await new Promise<void>((ok, err) => {
    server.once("error", err);
    server.listen(o.port, o.host, () => {
      server.off("error", err);
      ok();
    });
  });
  const bound = server.address();
  if (bound === null || typeof bound === "string")
    throw new Error("server is not listening on a TCP port");
  const port = bound.port;
  const uri = printerUri(o, port);
  const cfg = {
    name: o.name,
    uri,
    formats: o.formats,
    defaultMedia: o.defaultMedia ?? mediaList[0]!,
  };
  const dnsSdName = o.advertise ? instance(o.name) : undefined;
  const advert =
    dnsSdName === undefined
      ? undefined
      : advertise({ ...cfg, dnsSdName }, port, o.host === "::", o.log);
  ctxRef.ctx = {
    cfg: { ...cfg, ...(dnsSdName === undefined ? {} : { dnsSdName }) },
    jobs,
    started: new Date(),
    log: o.log,
    maxBytes,
  };
  return {
    uri,
    jobs,
    spool,
    close: async () => {
      await advert?.close();
      await new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      });
      await spool.settle();
    },
  };
}
