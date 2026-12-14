/* oxlint-disable no-await-in-loop -- the module graph is read depth first, one file at a time */
import { createHash } from "node:crypto";
import { access, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "peer-file-send/build/web.js";
import { licenses } from "./licenses.mjs";

/**
 * Builds the peerjet page in site/ with the peer-file-send page build, from the tsc output in dist/.
 * It stages only the modules that the page (web/main.js) and the conversion worker (web/worker.js) import, and fails
 * on a node: import or on a bare specifier that the page's import map lacks. Module workers do not use the page's
 * import map, so the worker's modules may have no bare specifier: pdf-lib becomes a relative path to its
 * self-contained ES module build.
 * The pages print-station/ and send/ are copies of index.html one folder down: their relative URLs and import map
 * get "../", the CSP gets the hash of that import map, and the service worker stores them too. The scanner loads its
 * wasm file from vendor/ next to the page, so send/ gets a copy of it.
 */

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const dist = at("../dist/");
const stage = at("../dist/stage/");
const site = at("../site/");
const pdflib = at("../node_modules/pdf-lib/dist/pdf-lib.esm.min.js");
const library = at("../node_modules/peer-file-send/dist/src/");
const vendored = "lib/pdf-lib.js";

const specifiers =
  /(\b(?:import|export)\s+(?:[^"';]*?\sfrom\s*)?|\bimport\(\s*)"([^"]+)"/g;

const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/** The files that `entry` imports, directly or indirectly, relative to dist/, with each file's rewritten text. */
async function graph(entry, worker) {
  const files = new Map();
  const visit = async (file) => {
    if (files.has(file)) return;
    files.set(file, "");
    const text = await readFile(join(dist, file), "utf8");
    const out = [];
    let last = 0;
    for (const match of text.matchAll(specifiers)) {
      const [whole, head, name] = match;
      let target = name;
      if (name.startsWith("./") || name.startsWith("../")) {
        const path = relative(dist, join(dist, dirname(file), name));
        if (path.startsWith("..") || !(await exists(join(dist, path))))
          throw new Error(`${file} imports ${name}, which dist/ lacks`);
        await visit(path.replaceAll(sep, "/"));
      } else if (name === "pdf-lib") {
        target = relative(dirname(file), vendored).replaceAll(sep, "/");
        if (!target.startsWith(".")) target = `./${target}`;
      } else if (name.startsWith("node:"))
        throw new Error(
          `${file} imports ${name}; the page has no Node modules`,
        );
      else if (worker || !name.startsWith("peer-file-send/"))
        throw new Error(
          `${file} imports ${name}, which ${worker ? "a worker" : "the import map"} cannot resolve`,
        );
      else if (!(await exists(join(library, name.slice(15)))))
        throw new Error(`${file} imports ${name}, which peer-file-send lacks`);
      out.push(text.slice(last, match.index), `${head}"${target}"`);
      last = match.index + whole.length;
    }
    out.push(text.slice(last));
    files.set(file, out.join(""));
  };
  await visit(entry);
  return files;
}

/** The CSP source that allows an inline script `text`. */
const hash = (text) =>
  `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

/** `html`, the root page, as a page one folder down. */
function nest(html) {
  const map = /<script type="importmap">(.*?)<\/script>/s.exec(html)?.[1];
  if (map === undefined) throw new Error("index.html has no import map");
  const deeper = map.replaceAll('"./', '"../');
  if (!html.includes(hash(map)))
    throw new Error("the CSP of index.html lacks the import map hash");
  return html
    .replace(hash(map), hash(deeper))
    .replace(map, deeper)
    .replace(/\b(href|src)="(?![a-z]+:|#|\/|\.\.\/)/g, '$1="../');
}

const files = new Map([
  ...(await graph("web/main.js", false)),
  ...(await graph("web/worker.js", true)),
]);
await rm(stage, { recursive: true, force: true });
for (const [file, text] of files) {
  await mkdir(dirname(join(stage, file)), { recursive: true });
  await writeFile(join(stage, file), text);
}
await mkdir(join(stage, "lib"), { recursive: true });
await cp(pdflib, join(stage, vendored));
const { notice, copies } = await licenses();
await writeFile(
  join(stage, "licenses.json"),
  `${JSON.stringify(notice, null, "\t")}\n`,
);
await build({
  site,
  page: at("../src/web/"),
  assets: [
    "style.css",
    "icon.svg",
    "fonts",
    "icons",
    "licenses",
    "manifest.webmanifest",
  ],
  modules: { src: stage },
  app: "peerjet",
  library: true,
  scanner: true,
  csp: { "frame-src": ["blob:"], "img-src": ["blob:"] },
  copies,
});
const pages = ["print-station", "send"];
const html = await readFile(join(site, "index.html"), "utf8");
for (const name of pages) {
  await mkdir(join(site, name));
  await writeFile(join(site, name, "index.html"), nest(html));
}
const wasm = "send/vendor/zxing_reader.wasm";
await mkdir(join(site, "send/vendor"));
await cp(join(site, "vendor/zxing_reader.wasm"), join(site, wasm));
const worker = await readFile(join(site, "sw.js"), "utf8");
const list = /const files = (\[.*?\]);/.exec(worker);
if (list === null) throw new Error("sw.js has no file list");
const listed = JSON.stringify([
  ...JSON.parse(list[1]),
  ...pages.map((name) => `${name}/`),
  wasm,
]);
await writeFile(join(site, "sw.js"), worker.replace(list[1], listed));
process.stderr.write(`built ${site} with ${files.size} modules\n`);
