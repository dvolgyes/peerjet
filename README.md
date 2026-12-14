# peerjet

<!-- markdown-link-check-disable -->

<p>
<a href="https://github.com/dvolgyes/peerjet/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/dvolgyes/peerjet/actions/workflows/ci.yml/badge.svg"></a>
<a href="https://www.npmjs.com/package/peerjet"><img alt="npm" src="https://img.shields.io/npm/v/peerjet"></a>
<a href="LICENSE"><img alt="License: BSD-3-Clause" src="https://img.shields.io/badge/license-BSD--3--Clause-blue"></a>
</p>

**Open it in the browser: <https://dvolgyes.github.io/peerjet/>**

<!-- markdown-link-check-enable -->

PeerJet shares a printer through the browser, with no account, no install and no server of its own. The computer next to
the printer opens a print station; phones and other computers send PDF, PNG and JPEG files to it. The files go directly
between the browsers over an encrypted WebRTC connection, and the station previews each file before it prints. This is a
proof of concept.

## Use

1. On the computer with the printer, choose "Open a print station", or bookmark its `print-station/` page.
2. On the other device, scan the QR code, open the link, or type the 10 words.
3. Pick files and send them. The station prints or declines each file, and the sender sees the result.

Public relays only introduce the browsers to each other; strict NATs on both sides can block the connection. Limits: 8
senders and 20 files each; PDF up to 256 MB and 1000 pages; images up to 64 MB and 10000 × 10000 px. Tested in Chromium,
Firefox and WebKit (the Safari engine, on Linux), not in Safari itself.

## Command line: print station

```sh
npx peerjet station --new-key station.key   # later runs: --key station.key keeps the same code
```

The station writes the sender link to stdout and shows its QR code and words on stderr. It prints each received file
with `lp` at once, with no question, so anyone with the code can print. `--per-minute` (default 10) limits this, and
`--printer` chooses a CUPS printer (`--list-printers`). Ctrl+C lets the running print finish, then stops.

## Command line: virtual IPP printer

```sh
npx peerjet --spool ./spool   # writes the printer URI: ipp://127.0.0.1:8631/ipp/print
```

Applications print to it as to a network printer, and each PDF, PWG raster or JPEG job becomes `spool/0001.pdf`,
`spool/0002.pdf` and so on. `npx peerjet --help` lists the options. On Linux, `scripts/install.sh` adds a CUPS queue,
and `scripts/test-print.sh` prints a test page. There is no TLS and no authentication, so keep the default `127.0.0.1`
listen address. Design and status: [PLAN.md](PLAN.md).
