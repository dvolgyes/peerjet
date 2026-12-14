/**
 * The CUPS commands of the CLI station. Each runs through `spawn` with an argument array and no shell, in the C locale so
 * that its output does not depend on the user's language.
 */

import { spawn } from "node:child_process";
import type { Result } from "./result.js";

type Env = NodeJS.ProcessEnv;

interface Run {
  readonly status: number | null;
  readonly out: string;
  readonly err: string;
}

function run(
  command: string,
  args: readonly string[],
  env: Env,
): Promise<Result<Run>> {
  return new Promise((done) => {
    const child = spawn(command, args, {
      env: { ...env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => {
      out += s;
    });
    child.stderr.setEncoding("utf8").on("data", (s: string) => {
      err += s;
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      done({
        ok: false,
        error:
          error.code === "ENOENT"
            ? `${command} was not found; the station prints through CUPS`
            : error.message,
      }),
    );
    child.on("close", (status) =>
      done({ ok: true, value: { status, out, err } }),
    );
  });
}

/** The CUPS destinations, from `lpstat -e`. */
export async function printers(
  env: Env = process.env,
): Promise<Result<string[]>> {
  const r = await run("lpstat", ["-e"], env);
  if (!r.ok) return r;
  if (r.value.status !== 0)
    return { ok: false, error: r.value.err.trim() || "lpstat -e failed" };
  return {
    ok: true,
    value: r.value.out
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  };
}

/** The system default printer, from `lpstat -d`; undefined when there is none. */
export async function fallback(
  env: Env = process.env,
): Promise<string | undefined> {
  const r = await run("lpstat", ["-d"], env);
  if (!r.ok || r.value.status !== 0) return undefined;
  return /^system default destination: (\S+)$/m.exec(r.value.out)?.[1];
}

export interface Job {
  readonly printer: string;
  readonly file: string;
  /** The job name in the printer queue. */
  readonly title: string;
}

/** Sends `file` to `printer` with `lp`; the result says what lp said when it refused. */
export async function print(
  job: Job,
  env: Env = process.env,
): Promise<Result<undefined>> {
  const r = await run(
    "lp",
    ["-d", job.printer, "-t", job.title, "--", job.file],
    env,
  );
  if (!r.ok) return r;
  if (r.value.status !== 0)
    return {
      ok: false,
      error: r.value.err.trim() || `lp ended with status ${r.value.status}`,
    };
  return { ok: true, value: undefined };
}
