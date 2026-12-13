/** Diagnostic logger; writes to stderr so stdout stays free for the printer URI. */
export interface Log {
  info(msg: string): void;
  warn(msg: string): void;
  debug(msg: string): void;
}

function write(level: string, msg: string): void {
  process.stderr.write(`${new Date().toISOString()} ${level} ${msg}\n`);
}

/** Return a stderr logger; `debug` messages appear only when `verbose` is set. */
export function stderrLog(verbose: boolean): Log {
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
