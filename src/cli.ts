import { readFileSync } from "node:fs";

import { Command } from "commander";

/** Return the version of the package.json next to the `dist/` directory. */
function packageVersion(): string {
  const url = new URL("../package.json", import.meta.url);
  const data: unknown = JSON.parse(readFileSync(url, "utf8"));
  if (
    typeof data === "object" &&
    data !== null &&
    "version" in data &&
    typeof data.version === "string"
  ) {
    return data.version;
  }
  throw new Error(`${url.pathname} has no string "version" field`);
}

/** Build the command-line program of peerjet. */
export function program(): Command {
  return new Command("peerjet")
    .description("Run the peerjet commands.")
    .version(packageVersion());
}
