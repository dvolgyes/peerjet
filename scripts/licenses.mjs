import { fileURLToPath } from "node:url";
import { inventory } from "peer-file-send/build/licenses.js";

/**
 * The licence inventory of the peerjet page: peerjet's own inventory, merged with the inventory of the installed
 * peer-file-send package, whose page parts (Trystero, noble, mqtt and their dependencies) the page also ships.
 * peer-file-send keeps its own lock file (its shrinkwrap), so its page packages are read from there.
 * Only `page` and `bundled` are written by hand.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const library = `${root}node_modules/peer-file-send/`;

const own = {
  root,
  lock: "package-lock.json",
  page: ["barcode-detector", "pdf-lib"],
  bundled: [
    {
      name: "DM Sans fonts",
      license: "OFL-1.1",
      use: ["page"],
      text: "fonts/OFL.txt",
    },
    {
      name: "zxing-cpp, compiled into zxing_reader.wasm",
      license: "Apache-2.0",
      use: ["page"],
      text: "licenses/zxing-cpp.txt",
    },
  ],
};

const shared = {
  root: library,
  lock: "npm-shrinkwrap.json",
  page: ["@noble/secp256k1", "@trystero-p2p/core", "mqtt"],
  bundled: [
    {
      name: "Trystero relay adapters, in peer-file-send",
      license: "MIT",
      use: ["page"],
      text: "licenses/trystero.txt",
      from: "dist/src/vendor/trystero/LICENSE",
    },
    {
      name: "QR Code generator library, Project Nayuki, in peer-file-send",
      license: "MIT",
      use: ["page"],
    },
    {
      name: "BIP39 English word list, bitcoin/bips, in peer-file-send",
      license: "MIT",
      use: ["page"],
    },
  ],
};

const key = (part) => `${part.name}@${part.version}`;

/**
 * The merged inventory: the peer-file-send entry runs on the page too, and each of its indirect packages that the
 * page ships links to its licence text. A page package of peer-file-send that peerjet's lock file does not list
 * under peer-file-send stops the build, because then the two inventories disagree.
 */
export async function licenses() {
  const mine = await inventory(own);
  const theirs = await inventory(shared);
  const texts = new Map();
  for (const direct of theirs.notice.direct)
    if (direct.use.includes("page"))
      for (const part of [direct, ...direct.indirect])
        if (part.text !== undefined) texts.set(key(part), part.text);
  const pfs = theirs.notice.project;
  const found = new Set();
  const direct = mine.notice.direct.map((entry) => {
    if (entry.name !== pfs.name) return entry;
    if (entry.version !== pfs.version)
      throw new Error(
        `peer-file-send is ${entry.version} in the lock file, but ${pfs.version} is installed`,
      );
    return {
      ...entry,
      use: ["command line", "page"],
      text: pfs.text,
      indirect: entry.indirect.map((part) => {
        const text = texts.get(key(part));
        if (text === undefined) return part;
        found.add(key(part));
        return { ...part, text };
      }),
    };
  });
  const lost = [...texts.keys()].filter((name) => !found.has(name));
  if (lost.length > 0)
    throw new Error(
      `peerjet's lock file lacks these page packages of peer-file-send: ${lost.join(", ")}`,
    );
  return {
    notice: {
      ...mine.notice,
      direct,
      bundled: [...mine.notice.bundled, ...theirs.notice.bundled],
    },
    copies: { ...theirs.copies, ...mine.copies },
  };
}
