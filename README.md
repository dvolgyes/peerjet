# peerjet

<!-- markdown-link-check-disable -->

<p>
<a href="https://github.com/dvolgyes/peerjet/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/dvolgyes/peerjet/actions/workflows/ci.yml/badge.svg"></a>
<a href="https://www.npmjs.com/package/peerjet"><img alt="npm" src="https://img.shields.io/npm/v/peerjet"></a>
<a href="package.json"><img alt="Node ≥22.14" src="https://img.shields.io/badge/node-%E2%89%A522.14-blue"></a>
<a href="LICENSE"><img alt="License: BSD-3-Clause" src="https://img.shields.io/badge/license-BSD--3--Clause-blue"></a>
</p>

**Use it in the browser: <https://dvolgyes.github.io/peerjet/>**

<!-- markdown-link-check-enable -->

PeerJet shares a printer through the browser. A device that can print opens a print station page; phones and other
computers open the same page as senders and send files to it. The files go peer to peer between the browsers. This is a
proof of concept.

PeerJet also has an optional command line for power users: today it is a virtual IPP printer (below).

## Browser print station

The page is static and needs no account or server of its own. GitHub Pages serves it from each release.

1. On the device with the printer, open the page and choose "Open a print station". The station shows a QR code, its
   code as words, and a link. The `print-station/` page of the site opens a station at once, so it can be a bookmark.
2. On a phone or another computer, scan the QR code, open the link, or type the code. The link opens the `send/` page of
   the site; that page without a code asks for one. Pick PDF, PNG or JPEG files and send them. The page does not send
   other files.
3. The station holds each file and shows a preview. The operator prints it in the browser print dialog, or declines it.
   Each sender sees the result of each of its files.

Public relays (BitTorrent trackers, Nostr, MQTT) only introduce the browsers to each other. The files go over a WebRTC
data channel, which DTLS encrypts. There is no TURN relay, so two devices behind strict NATs may not connect.

The station code comes from a station key (ADR 0002). A sender sends files only to the peer that holds the key of its
code, so another sender who knows the code cannot pose as the station. A station is temporary by default. "Keep this
code" keeps the code in the page address and the key in your password manager, so the same station opens again.

A station takes 8 senders and 20 files per sender. A PDF may have 256 MB and 1000 pages; a JPEG or PNG may have 64 MB
and 10000 × 10000 pixels (1 MB = 1 000 000 bytes). The station page shows each refused file with its reason. The page
tests run in Chromium and Firefox; Safari is not tested.

## Command line: virtual IPP printer

The command line is the secondary product. The virtual printer takes print jobs from local applications without a person
who checks each job first, and it parses each PDF, PWG raster or JPEG document in a long-running service. So a fault in
the document handling has a larger effect there than in the browser station, where the browser sandboxes the page and
the operator previews each file. A command-line print station and an IPP bridge to a browser station are planned
([PLAN.md](PLAN.md)).

PeerJet as a virtual IPP printer: applications print to it like to a network printer, and it saves each job as a
numbered PDF file.

### Usage

```sh
npx peerjet --spool ./spool
```

The command writes the printer URI, `ipp://127.0.0.1:8631/ipp/print`, to stdout. Logs go to stderr.

| Option | Default | Meaning |
| -- | -- | -- |
| `--name <name>` | `Virtual PDF Printer` | Printer name: 1 to 127 octets, no control characters |
| `--host <address>` | `127.0.0.1` | Listen address |
| `--port <port>` | `8631` | TCP port |
| `--spool <dir>` | `./spool` | Output directory |
| `--formats <list>` | `pdf,pwg,jpeg` | Accepted and advertised input formats |
| `--advertise-host <host>` | listen address | Host name in the printer URI |
| `--advertise` | off | Announce the printer over DNS-SD (mDNS); needs `--host 0.0.0.0` or `--host ::` |
| `--debug` | off | Log each IPP request |

Each completed job becomes `spool/0001.pdf`, `spool/0002.pdf` and so on. A job number is never used twice, also after a
restart. Canceled and failed jobs use a number but make no file, so gaps can occur. The service never overwrites an
existing PDF. `spool/.work/` holds job records and spooled input; do not edit it while the service runs.

Input formats:

- `application/pdf`: the service checks the PDF and stores the original bytes unchanged when the job changes no page.
- `image/pwg-raster`: 8-bit gray, RGB and CMYK, and 1-bit black, become image-only PDF pages.
- `image/jpeg`: the image is centered on the requested media (A4 by default). The Exif Orientation tag turns or mirrors
  the image, as a camera recorded it. `print-scaling` sets the size: `auto`, the default, prints an image that is
  smaller than the page at the size its JFIF or Exif resolution gives (72 pixels per inch without one), and fits a
  larger image inside the margins. `fit`, `fill`, `none` and `auto-fit` work as PWG 5100.16 defines them. Without
  `orientation-requested`, the page is landscape when the image, as shown, is wider than it is tall.
  `orientation-requested` portrait (3) and none (7) give a portrait page, and landscape (4) a landscape page. An
  embedded ICC colour profile goes into the PDF with the image, so a viewer shows the colours the profile defines.

PDF and raster pages go onto the requested media as `print-scaling` defines (PWG 5100.16). A page within 1 mm of the
media size keeps its own size, unless the job asks for `ipp-attribute-fidelity` and margins. An unscaled page is
centered on the media; with `none`, the media edge crops a page that is larger than the media. The page shape sets the
media orientation, and `orientation-requested` has no effect on these formats. The appearances of printable annotations
move into the page content of a moved page, and links move with the content.

Raster and JPEG output is image-based, so the text in it is not searchable.

### Quick start with CUPS (Linux)

Terminal 1, keep it open:

```sh
scripts/run.sh
```

Terminal 2:

```sh
scripts/install.sh          # once; asks for the sudo password
scripts/test-print.sh       # prints a text page, shows the new PDF path
scripts/test-print.sh a.pdf # prints a file
scripts/uninstall.sh        # removes the queue
```

After `install.sh`, the `VirtualPDF` printer also shows in the print dialog of desktop applications. Keep the server
running while you print. If a job does not arrive, `lpstat -p VirtualPDF -o` shows the queue state, and
`cupsenable VirtualPDF` restarts a stopped queue. `PEERJET_PORT`, `PEERJET_SPOOL` and `PEERJET_QUEUE` change the
defaults.

### Registration

These commands are not tested on Windows or macOS; they can require administrator rights.

```powershell
Add-Printer -Name "Virtual PDF Printer" -IppURL "http://127.0.0.1:8631/ipp/print"
```

```sh
lpadmin -p VirtualPDF -E -v ipp://127.0.0.1:8631/ipp/print -m everywhere
```

### Test status

| Client | Status |
| -- | -- |
| CUPS 2.4 `ipptool`: `ipp-1.1.test` (includes Cancel-Job), `ipp-2.0.test`, `print-job`, `create-job`, `validate-job`, `get-jobs`, `get-job-attributes`, `print-job-media-col` | Tested on Linux, all pass |
| CUPS 2.4 `ipptool`: `ipp-everywhere.test` | 31 of 32 pass. The failing check expects `overrides-supported` to contain `document-number`; PWG 5100.6 names the member `document-numbers`, and the CUPS reference printer `ippeveprinter` fails the same check |
| CUPS 2.4 `ipptool`: `ipp-2.1.test`, `ipp-2.2.test` | Fail: the IPP/2.1 and IPP/2.2 operations and attributes are not implemented (job hold and release, priority, job sheets, Set-Job-Attributes, event notifications, multiple-document jobs, number-up) |
| `driverless` (cups-filters) PPD generation | Tested on Linux |
| Ghostscript-made PWG raster (gray, RGB, CMYK, 1-bit) and JPEG | Tested on Linux, output checked with `pdfinfo` and `mutool` |
| Linux CUPS queue (`lpadmin -m everywhere`) | Tested on Linux with `lp`: page ranges, copies, collation, two-sided and monochrome |
| Windows (Microsoft IPP Class Driver) | Not tested |
| macOS | Not tested |

### Known limitations

- `--advertise` announces `_ipp._tcp` with the `_print` subtype and the PWG 5100.14 TXT keys. It does not announce
  `_printer._tcp` with port 0 or a LOC record, which PWG 5100.14 requires. The address records name every network
  address of the host, so the server must listen on all of them. When the service name is already in use, the mDNS
  library writes an error to stdout, and PeerJet logs a warning.
- No TLS and no authentication: keep the default `127.0.0.1` listen address.
- One document per job; A4 and Letter only.
- An encrypted PDF is stored unchanged, so copies, page ranges and monochrome do not apply to it. The job state message
  names the settings that were not applied.
- No `image/urf` (Apple raster); macOS may need it.
- Conversions run in the service process, two at a time, with a 120 s deadline per job.
