# Implementation handoff — IPP-to-PDF

## 1. Objective

Build a small TypeScript/Node.js npm package that acts as a virtual network printer. Users print from ordinary Windows,
macOS and Linux applications (including Microsoft Word, browsers and Office). The service receives the rendered print
job over IPP and produces a PDF on disk.

```text
Application → OS print system → IPP server → PDF converter → spool/0001.pdf
```

The OS renders the source document; the server does not need to understand DOCX, XLSX or other application file formats.
Future versions will forward PDFs over the network; the MVP only stores them locally.

## 2. Runtime and CLI

- TypeScript, strict mode; compiled JavaScript targeting Node.js 22+.
- Publish as an npm CLI with a `bin` entry and shebang. No global installation or native compilation required.
- Proposed package name: `ipp-to-pdf` (verify npm availability before publishing).

```sh
npx ipp-to-pdf
npx ipp-to-pdf --host 127.0.0.1 --port 8631 --spool ./spool
npx ipp-to-pdf --formats pdf --debug
```

Defaults: `127.0.0.1:8631`, endpoint `/ipp/print`, printer name `Virtual PDF Printer`, spool `./spool`, formats
`pdf,pwg,jpeg`. Create the directory if missing. Support `--name`, `--host`, `--port`, `--spool`, `--formats`, `--debug`
and `--help`. Print the actual printer URI on startup. Binding to a LAN interface is explicit; support
`--advertise-host` if the listening address is not a usable printer URI. Use trusted networks only for this
unauthenticated MVP.

## 3. Base libraries

| Library | Purpose |
| -- | -- |
| Node built-ins (`http`, `fs`, `stream`, `events`, `util.parseArgs`) | HTTP transport, streaming, storage, CLI |
| [`ipp-encoder`](https://github.com/watson/ipp-encoder) or a tested RFC-compatible codec | Binary IPP encoding/decoding; verify collections, repeated values and payload offsets |
| [`ipp-printer`](https://github.com/watson/ipp-printer) | Reference implementation; do not assume its IPP 1.1 server is sufficient for modern clients |
| [`pdf-lib`](https://github.com/Hopding/pdf-lib) | PDF parsing, page-count checks and optional merging |
| [`pdfkit`](https://pdfkit.org/) + [`pngjs`](https://github.com/pngjs/pngjs) | JPEG embedding and raster-page-to-PDF generation |
| [`bonjour-service`](https://github.com/onlxltd/bonjour-service) | Optional DNS-SD/mDNS discovery for LAN printers |
| TypeScript, `@types/node`, `node:test` | Build and tests |

Prefer pure JavaScript runtime dependencies. Implement a small PWG Raster decoder against the specification or reuse a
proven compatible decoder. A native helper is a fallback, not an initial dependency. Do not introduce Ghostscript, a
CUPS server, a database, Electron or custom printer drivers unless tests establish a need. Pin and review dependencies
and licenses.

## 4. Minimum IPP implementation

Implement RFC 8010/8011 binary IPP over HTTP POST (`application/ipp`), supporting IPP 1.1 and 2.0 requests. Treat the
PWG IPP Everywhere profile as the interoperability target, not a certification claim.

| Operation | Code |
| -- | -- |
| Print-Job | 0x0002 |
| Validate-Job | 0x0004 |
| Create-Job | 0x0005 |
| Send-Document | 0x0006 |
| Cancel-Job | 0x0008 |
| Get-Job-Attributes | 0x0009 |
| Get-Jobs | 0x000A |
| Get-Printer-Attributes | 0x000B |

Support both direct submission and Create-Job/Send-Document with `last-document=true`. A single document per job is
sufficient initially; advertise this and reject unsupported multi-document sequences correctly. Implement proper typed
attribute groups, collections, repeated values, request IDs, requested-attributes filtering, IPP status codes and
unsupported-attribute responses. Handle HTTP chunked uploads, `Expect: 100-continue`, disconnects and size limits. Parse
the attribute terminator structurally; never search for a raw `0x03` byte in the payload.

Provide a coherent capability profile, including:

- Stable printer name, UUID, URI, make/model, supported IPP versions/operations, charset/language,
  authentication/security and uptime.
- Printer state/reasons, job acceptance and queue count; job ID, URI, name, state/reasons and completion status.
- Document formats/default, supported compression, A4 and Letter media (including correctly typed `media-col-database`,
  defaults and ready media), 300 DPI, color/grayscale, one-sided, one copy.
- Matching PWG raster resolution/type/sheet-back attributes where applicable; required IPP Everywhere attributes from
  the normative specification, not just this abbreviated list.
- Advertise only supported features. Reject or substitute unsupported job options according to IPP fidelity rules; do
  not silently claim unsupported layout, copies, duplex or finishing behavior.

Implement explicit URI registration first. Optional discovery should advertise `_ipp._tcp` and appropriate TXT
records/subtypes, consistent with actual capabilities. Do not advertise AirPrint/Mopria certification.

## 5. Document conversion — core requirement

| Input MIME type | MVP behavior |
| -- | -- |
| `application/pdf` | Validate, then preserve original bytes and selectable text |
| `image/pwg-raster` | Decode each page and embed in a PDF at its physical page size |
| `image/jpeg` | Embed into a PDF page using the requested/default media, preserving aspect ratio |
| `image/urf` | Add if required by macOS compatibility testing |
| PostScript, PCL, XPS, other formats | Out of scope unless testing proves necessary; reject explicitly |

PDF-only mode is useful for early experiments but **not the default compatibility target**. Windows supports PDF and PWG
Raster but is not guaranteed to produce PDF for every application/printer. IPP Everywhere requires PWG Raster, and JPEG
for color printers. Do not advertise a format until its converter works. Raster-derived PDFs are image-based, not
searchable.

PWG decoder: parse page headers and compressed scanlines, including repeated rows, supported RGB/grayscale pixel
encodings, row padding, resolution and multiple pages. Validate dimensions, lengths and arithmetic before allocating;
reject unsupported encodings. Choose advertised raster types that match the decoder and satisfy the target
interoperability profile. Convert one page at a time using PNG/PDFKit or equivalent, preserving orientation and page
size (points = pixels × 72 / DPI). Test real OS-generated fixtures, not just synthetic headers.

Check declared MIME type against the actual stream; reject malformed or unsupported data. Only autodetect when the
declared format permits it. No Office automation, OCR or server-side source-document rendering.

## 6. Spool, job lifecycle and output

```text
spool/
  0001.pdf
  0002.pdf
  .work/       # private input/temporary output and durable job metadata
```

- Allocate a persistent, increasing number per accepted job, zero-padded to at least four digits; recover after restart
  and never overwrite an existing PDF. Failed/cancelled jobs may leave gaps. Use exclusive reservations/locking to avoid
  concurrent collisions.
- Stream input to private temporary files; acknowledge successful submission only after durable spooling. Convert
  asynchronously with a bounded queue. Map internal states to standard IPP job states (pending, processing, completed,
  canceled, aborted); expose them through queries.
- Validate resulting PDF and page count; flush and atomically publish the completed file from the same filesystem. No
  partial PDFs in the public spool. Clean temporary data on success/failure/cancellation; recover or explicitly mark
  interrupted jobs on restart.
- Initial limits: 100 MiB input, 500 pages, 120-second conversion deadline, two workers, bounded decoded
  pixels/memory/output size and total spool quota. Enforce during parsing/conversion; use terminable workers for
  CPU-heavy tasks. No document content in logs.
- Separate output from protocol/conversion. Expose a `job:completed` event with `{ jobId, pdfPath, format, pageCount }`
  only after successful publication. An eventual network delivery adapter can consume this event; no email, HTTP upload
  or external integration in MVP.

## 7. Implementation order and acceptance criteria

1. Build CLI, codec, capabilities, job state and spool; verify PDF-only submissions with `ipptool` and log actual client
   format negotiation.
2. Add PWG Raster and JPEG conversion; enable default compatibility profile. Add URF only if needed. Complete capability
   negotiation and error handling.
3. Test native printing end-to-end. Document installation/removal and exact tested OS versions in the README.

The MVP is done when:

- `npx` starts the service; native printer registration works without custom drivers on the tested Windows, macOS and
  Linux versions.
- Windows (Microsoft IPP Class Driver) prints a multi-page DOCX from Microsoft Word, plus browser and PDF jobs; macOS
  and Linux print from native apps and browsers. Validate content, page count, size, orientation and color.
- Both IPP submission paths work; PDF passthrough preserves bytes, and PWG/JPEG output opens as a valid PDF.
  Sequential/concurrent jobs create distinct numbered files, including after restart.
- Protocol tests with CUPS `ipptool` cover attributes, submission, job querying, cancellation, unsupported formats and
  malformed/truncated requests. Test failure limits, interrupted uploads and concurrent jobs; run PWG self-certification
  tests as a diagnostic, not a certification promise.

Example registration commands (verify on target builds; may require elevation):

```powershell
Add-Printer -Name "Virtual PDF Printer" -IppURL "http://127.0.0.1:8631/ipp/print"
```

```sh
# macOS / Linux with CUPS
lpadmin -p VirtualPDF -E -v ipp://127.0.0.1:8631/ipp/print -m everywhere
```

## 8. References and open risks

- [RFC 8010 — IPP encoding and transport](https://www.rfc-editor.org/rfc/rfc8010) and
  [RFC 8011 — model and semantics](https://www.rfc-editor.org/rfc/rfc8011).
- [PWG IPP guide](https://www.pwg.org/ipp/ippguide.html), [IPP Everywhere](https://www.pwg.org/ipp/everywhere.html),
  [PWG standards (5100.14 / 5102.4)](https://www.pwg.org/standards.html).
- [Microsoft modern printing / supported PDLs](https://learn.microsoft.com/en-us/windows/modern-print/windows-protected-print-mode/more-information-on-windows-protected-print-mode-for-enterprises-and-developers),
  [Windows IPP printer setup](https://learn.microsoft.com/en-us/universal-print/fundamentals/universal-print-connector-with-ipp).

The primary unresolved risk is real native-driver interoperability, particularly Windows PDF-only negotiation, localhost
registration and macOS raster requirements. This document is a design, not a tested implementation. Do not claim
cross-platform support until the acceptance tests pass. Public network exposure, TLS/authentication, tenancy and
downstream delivery are deliberately deferred.
