# peerjet

PeerJet is a virtual IPP printer. Applications print to it like to a network printer, and it saves each job as a
numbered PDF file. This is a proof of concept.

## Usage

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

## Quick start with CUPS (Linux)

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

## Registration

These commands are not tested on Windows or macOS; they can require administrator rights.

```powershell
Add-Printer -Name "Virtual PDF Printer" -IppURL "http://127.0.0.1:8631/ipp/print"
```

```sh
lpadmin -p VirtualPDF -E -v ipp://127.0.0.1:8631/ipp/print -m everywhere
```

## Test status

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

## Known limitations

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

## Development

```sh
npm ci
pre-commit install
npm test
npm run coverage
npm run lint
npm run knip
```

`tsc` compiles `src/` to `dist/`, and `node --test` runs the compiled `*.test.js` files. The package does not ship the
test files.

`npm run build:web` builds the station and sender page into `site/`. `npm run test:browser` builds it and runs the
Playwright tests in Chromium and Firefox against a local relay hub. Install the browsers once with
`npx playwright install chromium firefox`.

The release workflow deploys `site/` of the release tag to GitHub Pages, after the GitHub release. A push to `main` does
not change the page. To deploy a release again, run the Pages workflow by hand and pick its tag under "Use workflow
from". Set these once: Settings → Pages → Source to "GitHub Actions", and, in Settings → Environments → `github-pages`,
a deployment tag rule `v*` if the environment allows only some branches.

## Release

The `version` field in `package.json` is the single source of the version. A pushed tag `v<version>` starts the release
workflow. `./build.sh` stops if a tracked file has changes or `npm audit` finds an advisory. Then it sets the next patch
version, or the version that you give (`./build.sh 0.2.0`), commits it, and makes the tag. It pushes nothing:

```sh
./build.sh
git push && git push origin v<version>
```

A version is `MAJOR.MINOR.PATCH` in digits only, such as `1.4.2`. The release workflow ignores other tags and rejects
other versions.

The release workflow runs CI, checks that the tag names the package version, builds the package tarball with `npm pack`,
and creates a GitHub release with it.

The npm job runs only when the repository variable `NPM_PUBLISH` is `true`, in the GitHub environment `npm`. It
publishes the tarball of the GitHub release with provenance. npm tries trusted publishing (OIDC) first and uses the
`NPM_TOKEN` secret only when that fails.

1. First release: make a granular npm access token that can publish new packages. Store it as the secret `NPM_TOKEN` of
   the environment `npm`, set `NPM_PUBLISH` to `true`, and release.
2. On npmjs.com, in the settings of the package `peerjet`, add a trusted publisher: GitHub Actions, repository
   `dvolgyes/peerjet`, workflow `release.yml`, environment `npm`. npm does not check the entry when you save it.
3. Delete the `NPM_TOKEN` secret and revoke the token, so that the next release can publish only with OIDC. Release
   within 2 days of step 2: a trusted publisher with no successful publish in that time expires.
4. When that release is on npm, set the publishing access of the package to "Require two-factor authentication and
   disallow tokens".
