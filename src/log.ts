/** Diagnostic logger; writes to stderr so stdout stays free for the printer URI. */
export interface Log {
  info(msg: string): void;
  warn(msg: string): void;
  debug(msg: string): void;
}

/** Return a stderr logger; `debug` messages appear only when `verbose` is set. */
export function stderrLog(verbose: boolean): Log {
  const write = (level: string, msg: string) => {
    process.stderr.write(`${new Date().toISOString()} ${level} ${msg}\n`);
  };
  return {
    info: (m) => write("info", m),
    warn: (m) => write("warn", m),
    debug: (m) => {
      if (verbose) write("debug", m);
    },
  };
}

/** Logger that discards everything, for tests. */
export const silentLog: Log = {
  info: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
};
