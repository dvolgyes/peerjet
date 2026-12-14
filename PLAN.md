# peerjet plan — shared printers over peer-to-peer links

## Context

peerjet is now a Node IPP printer that writes PDFs to a spool folder. The owner wants to share printers instead: a
**print station** (a device with printer access) shows a code and a QR code, and **senders** connect with that code and
send files to print. The transport comes from the `peer-file-send` package (pfs): Trystero signaling over trackers,
Nostr and MQTT, a room ID or word phrase with a slow derivation, QR codes, and a negotiated data channel with an
acknowledgement window and a chained digest. The visual design comes from the untracked `folio/` folder ("Folio · Print
station").

Four products, one protocol:

| Product | Runtime | Role | Stage |
| -- | -- | -- | -- |
| Web print station | Browser (static page) | Station: shows the code, accepts many senders at once, operator approves each print in the browser print dialog | **Now** |
| Web sender | Browser (same page, opened by link or QR) | Sender: picks files, sends, sees each outcome | **Now** |
| CLI print station | Node, `npx peerjet station` | Station: code and QR in the terminal, can reuse a code, prints with no popup, `--printer` picks the printer | Later |
| IPP bridge | Node, `npx peerjet ipp` | Sender: an IPP printer for the OS; each job goes to a station | Later |

This document is the reference plan for all stages; update it when a decision changes.

## Owner decisions (2026-12-13)

| # | Topic | Decision |
| -- | -- | -- |
| 8 | Reuse of pfs | pfs is reorganized so that it exports its primitives; pfs itself and peerjet import them from the `peer-file-send` package. No separate core project. |
| 9 | When bytes move | On arrival: the station accepts each offer within limits and holds the file; the operator previews and decides later. |
| 10 | Design | Since 2026-12-14: the "Ticket + CMYK" design of the owner's local design guide (not in git): two ticket cards with a perforated stub, and a CMYK dot mark. It replaces Folio. Page mechanics (CSP, import map, scanner, help) from pfs. |
| 11 | Code lifetime | Ephemeral in the web page. Since 2026-12-14 only the CLI keeps a code (decision 28). |
| 12 | Where the kept code goes | Until 2026-12-14 the URL fragment `#station=CODE`; since decision 28 such a link opens the home view with a message. Sender links keep the plain pfs form `#CODE`; since 2026-12-14 they open the `send/` page, and the root page still accepts them. |
| 15 | Fake stations | The station code is derived from the station key (ADR 0002); a sender talks only to the peer whose verified Trystero `userId` gives its code. |
| 16 | Where a kept key lives | In a key file that the CLI reads (decision 28). No recovery words. |
| 17 | Test relay hub (2026-12-14) | pfs exports it as `peer-file-send/testing/hub.js`. |
| 18 | pfs web parts (2026-12-14) | pfs exports all its page parts, the page build, the licence inventory and the test helpers in one release, before increment 6. |
| 19 | Hub packages (2026-12-14) | `ws` and `mqtt-packet` are regular pfs dependencies, not optional peers. |
| 20 | Shipped shrinkwrap (2026-12-14) | pfs publishes a shrinkwrap with only the runtime tree; the repository keeps the full file. |
| 24 | peerjet shrinkwrap (2026-12-14) | peerjet also publishes a runtime shrinkwrap and pins its direct dependencies to exact versions. The repository keeps `package-lock.json`; the release writes the shrinkwrap from it (`scripts/shrinkwrap.mjs`). An install takes all 8 WebRTC platform builds and keeps the pfs packages nested: npm installs every entry of a shipped shrinkwrap and nothing else, so a cut file gives 0 builds (tested in pfs). |
| 26 | Published PDF (2026-12-14) | Publishing `NNNN.pdf` commits the job. Cancel-Job is refused once publishing starts; recovery completes an unfinished job whose PDF exists (`tla/JobSpool.tla`). |
| 27 | Reprint guard (2026-12-14) | A station reload must not bring a printed file back to the operator without a warning. The station tab keeps the operator's decisions and the SHA-256 of each file whose print started, for 1 hour, in session storage; the queue answers re-offers from the decisions, and the page warns before a second print of the same file. The sender never sends a hash, and the station never prints from a stored file. |
| 28 | Kept code (2026-12-14) | The web page has no "Keep this code" option and no key field: each web station has a new code. Only the CLI station keeps a code, with its key file. |
| 29 | Silent CLI printing (2026-12-14) | The CLI station prints each received file with `lp` at once, with no operator question. Anyone who has the code can print; the controls are the key-bound code, `--per-minute` (default 10; the station declines a file over it), the converter limits and the stderr job log. "Printed" means that CUPS accepted the job, not that paper came out. |

Earlier open questions 6 (`orientation-requested` for PDF/PWG) and 7 (TLA+ timing) stay open; 7 is placed in the release
increment below.

## Architecture

**Dependency direction.** `peer-file-send` (primitives) ← `peerjet/src/core` (protocol, queue, conversion; no DOM, no
`node:`) ← runtime shells (`src/web`, `src/cli`, `src/ipp`).

**pfs reorganization (in `../peer-file-send`, its own commits and tests).**

- `package.json` `exports`: `./core/*` and `./p2p/*` (compiled JS plus `.d.ts`), and the scanner module if it separates
  cleanly from `src/web/main.ts`.
- `appId` becomes a parameter of `open()` and `roomName()` callers; the derivation salts stay, so pfs rooms and IDs do
  not change.
- `src/p2p/session.ts` splits into a multi-peer `room.ts` (join, per-peer `hello` with a version and an app role,
  per-peer control send, rejoin with backoff, relay errors) and the existing pair lock as pfs policy on top of it.
- `transfer.ts`, `wire.ts`, `digest.ts`, `id.ts`, `phrase.ts`, `qr.ts`, `text.ts`, `name.ts`, `config.ts`,
  `signaling.ts` are exported unchanged.
- Check: every pfs unit, e2e and browser test passes with no behaviour change.
- peerjet installs `peer-file-send` from npm (`^0.3.1`) and needs no pfs checkout next to it.

**peerjet layout after the redesign.**

```text
src/core/     protocol.ts   station protocol v1 and validators
              queue.ts      station state machine (senders, files, decisions), pure
src/convert/  pdf.ts jpeg.ts png.ts pwg.ts media.ts pages.ts   bytes in, bytes out; shared by web, CLI and IPP
src/pdf/      writer.ts     writes to a byte sink instead of a FileHandle
src/link/     station.ts sender.ts   runtime-neutral sessions over the pfs room and transfer
src/web/      index.html main.ts station.ts sender.ts print.ts style.css fonts/   (Folio design)
src/cli/      cli.ts (subcommands `station`, `ipp`)   lp.ts (CUPS lp/lpstat)
src/ipp/ server.ts jobs.ts spool.ts dnssd.ts   existing IPP printer; new sink "send to station"
docs/adr/     ADRs, written in the increment that makes the decision (0001 print path, 0002 station key and code)
PLAN.md
```

**Station protocol v1** (`appId` `github.com/dvolgyes/peerjet`, so pfs and peerjet rooms never meet). Control messages
on the pfs control action (JSON, 8 KiB limit, validator before use):

- `hello {version, role: station|sender, name?, token?}`: the station sends its display name; a sender sends a random
  128-bit `token` that stays the same across its reconnects. A sender greets only the peer whose verified `userId` gives
  its code (ADR 0002), so no other peer gets its token or its files.
- `offer {file, name, bytes, kind, note?}`: sender to station, one per file; `file` is a sender-local number that the
  sender never reuses; `kind` is `pdf`, `jpeg` or `png`; `note` is an optional message of at most 300 UTF-16 units that
  the station shows next to the file. A station that does not know `note` drops it, so the field needs no new protocol
  version.
- `accept {file}` / `refuse {file, reason}`: the station accepts within its limits (decision 9) and refuses with a
  reason otherwise. A refused offer leaves no record, so the sender can offer the file again later.
- `held {file}`: the answer to a new offer of a file that the station holds and the operator has not decided yet.
- `cancel {file}`: the sender withdraws a file before the decision; the station answers with `result` `declined`, so
  every accepted file gets exactly one result.
- `result {file, outcome: printed|declined|failed, reason?}`: after the operator decides (web) or after `lp` returns
  (CLI). "Printed" means the operator confirmed the submission, not physical output.
- `busy`: the station has its maximum number of senders.

Bytes: one file at a time per sender, on the pfs negotiated data channel of that peer's connection, with the pfs window,
`end {bytes, digest}` and `done`. A transfer that a disconnect breaks starts again from zero, so the offer has no
`transfer` value; the station frees its bytes when the connection ends, or when a new connection with the same token
arrives. In one station life, the station never prints the same `(token, file)` twice; after a reconnect the sender
offers its unfinished files again and the station answers from its record with `held` or `result` (Folio rule "Never
replay a print request automatically"). The sender offers these files one at a time, like new files. A station that
reloads with the same key keeps only the decisions that its tab stored in the last hour (decision 27): it answers a file
with a stored decision from it, and it accepts any other file as new, so the sender sends it again and the operator sees
it again. If the print of that file started before the reload, the page shows when, and asks the operator to check the
printer first. The tab clears the marks when it closes, and each mark leaves 1 hour after it was made. The station
answers a cancel of a file that it does not know with a `declined` result and keeps no record of it. A file whose bytes
went out can only be cancelled by the station, because the station may hold it; the sender declines a file by itself
only if no byte of it went out.

**Station limits (defaults, configurable):** 8 senders, 20 queued files per sender, 256 MB per PDF, 64 MB per JPEG or
PNG, 10000 × 10000 pixels per image, 1000 pages per PDF, 512 MB held in total, 500 files per sender in the life of the
station (so offer and cancel cannot grow the record without bound). MB means 1 000 000 bytes. The IPP printer uses the
same file, pixel and page limits. Above a limit the station refuses with a reason that the sender shows, and the station
page shows the file as "Not printed" with the same reason (the last 20 such files). The queue checks bytes; the
converter checks pages and pixels.

**Web station (Folio stages Connect, Select, Review, Confirm, Results).**

- Connect: station name, QR, toggle "10 words" or "128-bit code" (both derived from the station key, ADR 0002), Copy
  code, state "Listening".
- No long-term mode (decision 28): the key exists only in memory, and each page load makes a new code. The page removes
  the fragment after reading, as in pfs. An old `#station=CODE` link opens the home view and says that only the command
  line keeps a station code.
- A warning when another peer announces the station role.
- Queue: per file the name (bold), sender name marked "not verified", size, pages, and a preview.
- Print: the click opens the browser print dialog for the converted PDF. After the dialog closes the operator chooses
  Printed, Retry or Decline; the result goes to the sender.
- History: file, time, outcome; in memory only.
- Conversion runs in the station: PDF is checked (pdf-lib, page and size limits) and passed on; JPEG goes through the
  existing `jpeg.ts`; PNG through pdf-lib `embedPng`.

**Web sender.** Scan QR or "Enter code manually" (pfs scanner and parser), connect, multi-file picker (PDF strongly
preferred; JPEG and PNG accepted), Send (count), per-file state (sending, waiting for the operator, Printed, Declined,
Failed), stays connected until every file has a result, "Send more" reconnects to the same station.

**CLI station (later).** `peerjet station [--key FILE] [--new-key FILE] [--printer NAME] [--list-printers] [limits]`.
Prints the code, the words and a terminal QR (pfs `qr.terminal`); the same `--key` file recreates the station in a later
run (ADR 0002; refused if other users can read it; never a key in an argument). Each accepted file goes to
`lp -d PRINTER -- FILE` through `spawn` without a shell; `--printer` must be a name from `lpstat -e`, the default is the
system default printer. No popup, so each job is logged to stderr and the limits also apply per minute.

**IPP bridge (later).** The existing IPP server with a second sink: `peerjet ipp --station CODE` offers each converted
job PDF to the station as a sender; the IPP job state follows the result (printed → completed, declined → canceled,
failed → aborted). The spool sink stays as `--spool DIR` for local use and tests.

## Unknowns to test first (spikes; each ends in an ADR or a PLAN.md note)

- **S1, browser print of a received PDF (decides the print path).** Prediction: a hidden `iframe` with a `blob:` PDF URL
  and `contentWindow.print()` inside the click opens the print dialog in Chromium and Firefox under a CSP that adds only
  `frame-src blob:`. Falsified by: no dialog, a CSP violation that needs more, or a print of the empty frame. Fallback:
  open the blob in a new tab with the browser PDF viewer, and the operator prints there. Check: Chromium through Chrome
  automation, Firefox by the owner by hand (the dialog is not testable headless).

  Result (2026-12-13): a test page with the pfs CSP plus `frame-src blob:` fetched a PDF as bytes and made a `blob:`
  URL. Chrome 159 loaded the PDF in all frames with no CSP violation. The owner clicked each variant in Chrome: an
  off-screen iframe, a `display:none` iframe and a visible iframe, each with `print()`, and a new tab. Each variant
  showed the PDF page in the print preview. Verdict: the prediction holds for Chrome; the decision is in
  [ADR 0001](docs/adr/0001-browser-print-path.md). Firefox is not tested yet, and the test did not record whether
  `afterprint` fired; increment 6 tests Firefox with the real page.

- **S2, many senders in one room (decides the session shape).** Prediction: with the pfs relay hub, one station and 4
  werift senders each get their own connection and data channel id 2 to the station, and transfer in parallel. Trystero
  rooms are a full mesh, so senders also connect to each other; measure the connection count and confirm that a sender
  can ignore non-station peers. Falsified by: channel id clashes, a sender that blocks another, or a mesh cost that
  breaks 8 senders. Fallback: a short handoff from the public room to a private room per sender.

  Result (2026-12-13, all peers in one Node process, pfs relay hub, `strategy()` and `wire()` of pfs, 4 MiB per sender):

  - webrtc-node, 4 senders: 4/4 in 0.6 s. 8 senders, 3 runs: 8/8 each; 23 of 24 transfers ended within 1.4 s, one sender
    joined late and ended at 12.5 s. No channel clash: each connection has its own channel id 2.
  - The mesh is real: after 15 s each sender had 2 to 8 peers, the station included. Senders must ignore non-station
    peers, and senders that know the code can see each other's addresses (security table row "Sender → sender").
  - werift: 1 sender 6/6 runs and 2 senders 3/3 runs passed. With 4 or 8 senders, 1 to 5 senders per run never got the
    station `hello` within 60 s, with low CPU use (7.5 s CPU in 60 s); every sender whose channel opened delivered all
    bytes. So the connection setup fails, not the transfer.
  - Verdict: the prediction holds for webrtc-node, which is the target for Node; browsers are checked in increment 6.
    The werift limit is open: test it again in increment 5 with one process per peer, before werift is offered for a
    station.

- **S3, pfs modules in the peerjet page.** Prediction: the peerjet page imports `peer-file-send` core and p2p modules,
  Trystero, mqtt and noble through one hashed import map, as pfs ADR 0004 does. Result so far: the exported modules and
  their types resolve from another package (increment 2). The page part is checked in increment 6, when the peerjet page
  exists.

## Security (Deliberate; reviewed again at each increment)

| Boundary | Threat | Control | Check that fails without it |
| -- | -- | -- | -- |
| Code holder → printer | Unwanted prints (CLI prints with no popup) | Code secrecy as pfs ADR 0002; per-file and per-minute limits; stderr job log | Offers over each limit are refused |
| Sender → station | Hostile or huge PDF/image, or a file that is not its offered kind | Size, page and held-byte limits before and during receive; the leading bytes must give the offered kind (the sender's own check only saves a transfer); pdf-lib checks; PNG pixel limit and bounded inflate; conversion off the UI thread; the page shows an image only after its conversion succeeded | Oversized offer, extra bytes, random bytes offered as a PDF, 1001-page PDF, malformed PDF, a PNG over the pixel limit (no `img` on the page) or that inflates beyond its size |
| Sender → station | Replay or double print after reconnect | `(token, file)` record | Re-offer after reconnect gets the old result, no second print |
| Sender → sender | A sender poses as the station and receives other senders' files | Key-bound code (ADR 0002): a sender talks only to the peer whose verified `userId` gives its code; station warns on a second station claim | A peer with another key that announces `role: station` gets no `hello`, token or file |
| Sender → sender | IP exposure and messages in the full mesh | Senders ignore non-station peers; stated limit | A sender's message to another sender has no effect |
| Station key | Key theft from the page, the address, the process list or a file | Key only in memory (web) or a file of mode 0600 (CLI); never in the address or an argument | The web page has no key field; a group-readable key file is refused |
| Peer → UI / terminal | Markup or escapes in names and notes | `textContent` only; pfs `text.ts`; note length limit | Names with HTML and ANSI escapes; a note with HTML shows as text; an over-long note refuses the offer |
| Kept code | Bookmark or synced history leaks the code | The web page keeps no code (decision 28); the CLI keeps it in its key file | The fragment is gone after load |
| CLI → OS | Command injection through printer or file name | `spawn` with an argument array, `--`, printer name from `lpstat` | Printer name `x;rm`, file name `-o foo` |
| IPP bridge | Remote use of the local printer | Binds `127.0.0.1` by default (as now) | — |
| Crypto | ID lengths, derivations, a long-lived code, the key-to-code derivation | pfs ADR 0002 unchanged except `appId` and the kept-code lifetime; ADR 0002 code derivation over Trystero's verified `userId` | Open for specialist review; a release needs your decision, as in pfs |

## Increments

Each ends with `pre-commit run --all` and one commit per repository; nothing is pushed or published without a request.

00. **Plan in the repository** (done): this `PLAN.md`. Open: whether `folio/` goes into the repository as
    `docs/design/folio/`.

01. **Spikes S1, S2, S3** with ADR 0003 (print path) and notes in PLAN.md. Stop and report if S1 or S2 is falsified.

02. **pfs reorganization** (repository `../peer-file-send`): exports, `appId` parameter, `room.ts` plus pair policy.
    Check: the full pfs test suite passes unchanged. Result (done, pfs commit 8b8e622): `room.ts`
    `join({id, app, relays, stun, polyfill?, watch?, limit, events})` takes the application ID and reports joins, leaves
    and raw control messages per peer. It also sends to one peer, and rejoins with backoff while released
    (`hold`/`release`). The `hello` stays out of the room: each application validates and greets with its own protocol,
    so the session sends the pfs `hello` and keeps the pfs `appId`. The exports are `peer-file-send/core/*.js` and
    `peer-file-send/p2p/*.js`, with `.d.ts` files (`declaration` is now on). A TypeScript probe with
    `skipLibCheck: false` resolved the types through the exports. The scanner split waits for increment 6, which is the
    first to need it. Checks: pfs pre-commit, unit 96/96, e2e 44/44 (4 new room tests, 1 new exports test), and browser
    134 passed. 3 Firefox browser tests failed, with or without the change: public relays did not answer, and Firefox
    logged each failed socket as a console error.

03. **Protocol and queue** (`src/core`): validators and the pure station state machine. Check: unit tests for limits,
    cancel, refuse, `busy`, reconnect without double print. Result (done): `protocol.ts` (`control()` validator,
    `token()`) and `queue.ts` (`Station`: `receive`, `arrived`, `decide`, `leave`, `waiting`; each returns the messages
    to send and does no I/O). Changes to the protocol above: `kind` in place of `type` (which names the message), no
    `transfer`, a new `held`, `cancel` answered with a result, and a per-sender record limit. Checks: 13 new unit tests
    (93 in total); four deliberate faults in the built queue (no release on leave, a second decision, no `busy`, no
    release on decision) each made a test fail.

04. **Bytes-based conversion:** `pdf/writer.ts` and `convert/*` take and return bytes; no `node:` import in them; PNG
    via pdf-lib. Check: the existing 80 tests pass; a browser test converts a JPEG and a PNG. Result (done): the writer
    and the converters write to a `Sink` (`pdf/sink.ts`: `memory()` for the pages, `emit`); `convert/file.ts` is the
    Node sink and creates the file only at the first write. `convertPdf`, `convertJpeg` and the new `convertPng` take
    the document bytes; `convertPwg` stays a Node file stream for the IPP printer. `mediaSlack` moved to
    `convert/media.ts`. The import graph from `png.js`, `jpeg.js` and `pdf.js` has no `node:` module. PNG controls:
    width × height × 4 within the page byte limit before decoding, and a bounded inflate (`DecompressionStream`, at most
    twice the raw image size) because the pdf-lib decoder has no bound. Checks: 98 tests (5 new); eight deliberate
    faults in the built code each made a test fail. The browser test moves to increment 6, which sets up Playwright.
    Open for increment 5: the station needs `defaults` and `mediaList`, and `ipp/printer.ts` imports `node:crypto`.

05. **Sessions** (`src/link`): station and sender over the pfs room, with the station key and code of ADR 0002 (pfs
    room: an identity option and the verified `userId` on each join). Check: Node e2e through the pfs relay hub with 1
    station and 3 senders in parallel, byte-equal files, every result delivered, a ninth sender gets `busy`; a peer with
    another key that announces `role: station` gets no `hello` and no file, and the station warns. Result (done):
    `core/code.ts` derives the code and the words from the user ID (ADR 0002, corrected to the 1662-word pfs list and
    about 85.6 bits). `link/station.ts` greets each peer, holds the room while it has peers, receives each accepted file
    into memory with the pfs transfer and its digest chain, and reports a broken transfer as `failed` (`Station.failed`;
    `arrived` now returns the held item). `link/sender.ts` treats only the peer whose verified user ID gives the address
    as the station, sends nothing to other peers, offers one file at a time, and offers its unfinished files again after
    a reconnect. Checks: `link/link.test.ts` in `npm test` runs each peer in its own process (`link/peer.fixture.ts`), 8
    to 42 s; 24 of 24 runs passed with 6 runs in parallel; 4 deliberate faults in the built sessions each made it fail.
    Deviation: the busy check uses a limit of 2 senders and a third sender, not 9 senders. Finding: several WebRTC peers
    in one Node process stall each other under load. With webrtc-node, four peers that connect at the same time in one
    process get Trystero handshake timeouts after 10 s, and a live link drops and reconnects; with 6 such runs in
    parallel, the connection setup between the sender and the station hung in both Trystero peers (both "answering") and
    two sender rejoins did not clear it, so about 1 in 6 to 12 runs failed. werift in one process also failed (1 of 6
    runs) and left a process that did not exit. One process per peer under the same load formed the full mesh in 18 of
    18 runs with no drop (joins took 3 to 10 s). The sessions get no join event for a hung setup, so they cannot repair
    it; a station or sender in a browser or a CLI is one peer per process. Dependencies: peerjet uses `peer-file-send`
    as `file:../peer-file-send`, and the e2e test imports the relay hub from the sibling checkout
    (`../peer-file-send/dist/tests/relay-hub`); the pfs transition (section below) removed both. Moved to increment 6:
    the station page needs `defaults` and `mediaList` for conversion, and `ipp/printer.ts` imports `node:crypto`.

06. **Web pages** (Folio design, DM Sans self-hosted with its licence). Check: Playwright in Chromium and Firefox with
    one station page and two sender pages; `print()` replaced by a recorder; kept-code URL with the key field; a CSP
    violation or console error fails the test. The pages use the pfs exports with the app name `peerjet`.
    `peer-file-send/build/web.js` makes the page: `build()` in library mode, with the extra CSP source `frame-src blob:`
    for the print frame. `build/licenses.js` makes the licence list, and `build/serve.js` serves the page in the tests.
    The page imports `web/*.js` for the scanner, the QR drawing, the theme, help, install and progress. The tests use
    the `testing/fixtures.js` Playwright fixtures and `testing/bridge.js`. Result (done): `src/web/` has the home,
    station and sender views; conversion runs in a module worker with the vendored pdf-lib build, because module workers
    ignore the import map. `scripts/web.mjs` stages only the modules that the page and the worker import and calls the
    pfs `build()`; the CSP adds `frame-src blob:` and `img-src blob:`. The npm package leaves out `dist/web` and the
    test fixture. Checks: 8 Playwright tests in each browser (page, licences, PNG/JPEG/broken-PDF conversion, two
    senders with print and decline, kept code with a wrong and a right key, a late file channel, a closed file channel).
    The tests found two session defects, now fixed with a test each: the station sent `accept` before its file channel
    was open, so its `done` reply was lost and the sender stayed at "Sending" (2 to 4 of 40 Chromium runs); and a sender
    whose send ended `closed` or `failed` stayed at "Sending" and kept the dead channel. After the fixes: the two-sender
    test 40/40 in Chromium, the suite 3 times 54/54, `npm test` 114/114. Limits: the tests replace `print()` with a
    recorder, so the print dialog is not tested; Safari is not tested (since 2026-12-14 the suite also runs in WebKit);
    `folio/` is still not in the repository.

07. **Pages deployment** workflow (pinned actions), when you ask to push. Result (done, not yet run on GitHub):
    `pages.yml` builds `site/` from a release tag and deploys it; the release workflow calls it after the GitHub
    release, and a run by hand takes a tag. A push to `main` does not change the page. Only the deploy job has
    `pages: write` and `id-token: write`. CI has a browser job. The release npm job gives `NPM_TOKEN` to npm, which uses
    trusted publishing first, and publishes the release tarball with provenance; `build.sh` makes the version commit and
    tag. Checks: actionlint, the workflow schema, and zizmor (offline; 3 low findings remain, none above low).
    `build.sh` in a throwaway clone refused a changed file and the version `1.2`, and tagged `v0.1.1`.

    The npm job runs only when the repository variable `NPM_PUBLISH` is `true`, in the GitHub environment `npm`. It
    publishes the tarball of the GitHub release with provenance. npm tries trusted publishing (OIDC) first and uses the
    `NPM_TOKEN` secret only when that fails.

    1. First release: make a granular npm access token that can publish new packages. Store it as the secret `NPM_TOKEN`
       of the environment `npm`, set `NPM_PUBLISH` to `true`, and release.
    2. On npmjs.com, in the settings of the package `peerjet`, add a trusted publisher: GitHub Actions, repository
       `dvolgyes/peerjet`, workflow `release.yml`, environment `npm`. npm does not check the entry when you save it.
    3. Delete the `NPM_TOKEN` secret and revoke the token, so that the next release can publish only with OIDC. Release
       within 2 days of step 2: a trusted publisher with no successful publish in that time expires.
    4. When that release is on npm, set the publishing access of the package to "Require two-factor authentication and
       disallow tokens".

    Pages, set once: Settings → Pages → Source to "GitHub Actions", and, in Settings → Environments → `github-pages`, a
    deployment tag rule `v*` if the environment allows only some branches. To deploy a release again, run the Pages
    workflow by hand and pick its tag under "Use workflow from".

08. **CLI station** (done, 2026-12-14): `peerjet station` with terminal QR, `--key` and `--new-key`, `lp`, `--printer`,
    `--list-printers`, `--per-minute` and silent printing (decision 29). Files print one at a time; each is converted in
    a new worker thread with a heap limit and a 120 s time limit. The first SIGINT or SIGTERM lets the running print
    finish, fails the waiting files, leaves the room and exits with 0; a second signal exits at once. Check:
    `station/station.test.ts` runs the CLI with a fake `lp` and `lpstat` on `PATH` (print, forged file, per-minute
    limit, Ctrl+C during a print, SIGTERM and the same code from the key file, unknown printer, printer list), and one
    real print went through CUPS to the queue `VirtualPDF`, which points at the peerjet IPP spool.

09. **IPP bridge** (later): `peerjet ipp --station CODE`. Check: `ipptool` print-job → CLI station → fake `lp`; the IPP
    job state follows the result.

10. **Release preparation:** README with limits and accepted risks, your decision on the security review. The IPP job
    spool and the station protocol have their models: `tla/check.sh` runs `tla/JobSpool.tla`, `tla/StationLink.tla` and
    their mutants.

    `tla/StationLink.tla` (2026-12-14) models senders, one station, dropped connections, broken transfers and station
    restarts (the page reloads with the same key and keeps the stored decisions), with the size, file and sender limits
    left out. Its properties: no refusal from the protocol itself; a sender shows only an outcome that the station gave,
    or a cancel of a file that the station never had; such a cancelled file is never printed; one transfer at a time on
    a line; a file arrives once in a station life; the station watchdog fires only on a line that a fault broke; a
    printed file never comes back to the operator, also after a restart (`NoReprint`); and every file ends (`Settles`).
    TLC checks 1 sender with 2 files and 2 faults (about 116 000 states, 10 s) and 2 senders with 1 file each and 2
    faults (about 360 000 states, 40 s); 2 senders with 2 files each did not finish in 14 min (4.5 million states, no
    error). The model found 4 defects in the code, and each is now a mutant that `check.sh` must see fail: `localcancel`
    (after a dropped connection the sender showed "Cancelled" for a file that the station held and could print), `burst`
    (after a restart the sender offered every held file at once and its next file was refused), `ignore` (the sender
    ignored the accept of a held file, so the station waited 30 s and failed it) and `silent` (the station did not
    answer a cancel of a file that it did not know, so the file never ended). A fifth mutant, `forget`, is a restart
    without the stored decisions (decision 27): it breaks `NoReprint`. `link/link.test.ts` checks the restart, a restart
    with a stored decision, the cancel during a restart, a sender killed during a transfer (the station frees its place,
    about 10 s later, and takes the next sender) and a station killed during a transfer (the sender queues the file
    again). The `localcancel` race needs a connection that drops between the last byte and `done`; only the model checks
    it.

## pfs transition (done, 2026-12-14)

peerjet keeps no copy of pfs code and uses only released pfs versions. pfs 0.3.0 exports `core/check.js`, `web/*.js`,
`build/web.js`, `build/licenses.js`, `build/serve.js` and `testing/*.js`. Each app on the origin has its own storage
keys, cache and licence list. pfs 0.3.1 turns off the built-in werift STUN server, so an empty STUN list contacts no
server. It also publishes a shrinkwrap with only the runtime tree: with 0.2.0 and 0.3.0, every install took 1.5 GB of
pfs development tools. peerjet `src/core/protocol.ts` takes its value checks from `peer-file-send/core/check.js`.
`src/link/net.ts` picks the `relays`, `stun` and `polyfill` fields of the pfs room options. `src/link/link.test.ts`
takes the relay hub from `peer-file-send/testing/hub.js`. `.npmrc` no longer has `install-links`. Checks: pfs unit
112/112, e2e 46/46 and browser 150 passed (4 skipped). A pfs package test installs the packed package through a loopback
registry and allows no extraneous package. The published 0.3.0 was identical to a pack of its tag. A fresh peerjet clone
with no pfs checkout next to it passed `npm ci` and `npm test` (106/106). `npm audit signatures` passed.

## Verification

- `npm test` in both repositories after each increment; pfs `test:e2e` and `test:browser` after increment 2.
- Node e2e with the pfs relay hub (no public relays) for sessions, CLI station and IPP bridge.
- Playwright (Chromium, Firefox) for both pages; the real print dialog by hand in Chromium (Chrome automation) and
  Firefox (owner).
- Manual: one phone sender to one desktop station through the public relays.
- Limits: the browser suite runs in Playwright's WebKit on Linux, not in Safari on macOS or iOS; public relays and NAT
  not reproducible in tests; physical print output not verifiable.

## Critical files

- peerjet: new `PLAN.md`, `docs/adr/*`, `src/core/*`, `src/link/*`, `src/web/*`, `src/cli/*`; changed
  `src/pdf/writer.ts`, `src/convert/*`, `src/server.ts`, `src/cli.ts`, `package.json`, `README.md`, `scripts/run.sh`.
- pfs: `package.json` (`exports`), `src/p2p/session.ts` → `room.ts` plus pair policy, `src/core/id.ts` (`appId`),
  `src/web/main.ts` (scanner split, done in 0.3.0).
- Reused as is: pfs `src/core/{transfer,digest,id,phrase,qr,text,name,check}.ts`,
  `src/p2p/{wire,signaling,config,watch}.ts`, `src/testing/*`, `src/build/*`, `src/web/*`; peerjet
  `src/convert/{media,jpeg,pdf,pages}.ts`, `src/ipp/*`.
