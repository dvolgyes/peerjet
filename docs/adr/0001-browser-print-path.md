# ADR 0001: The web station prints from an off-screen iframe

## Context

The web print station receives PDF bytes from a sender over a data channel. The operator must see the browser print
dialog for that PDF, and then confirm, retry or decline (`PLAN.md`, Folio rules). The page runs under a strict CSP
(`default-src 'none'`, as in peer-file-send ADR 0004), so every way to show a PDF must pass that policy. A web page
cannot print without the dialog, and it cannot learn whether the printer printed.

Spike S1 (2026-12-13) tested four variants on a page with the peer-file-send policy plus `frame-src blob:`. The page
fetched a PDF as bytes and made a `blob:` URL. In each variant the print preview showed the PDF page: an off-screen
iframe with `print()`, a `display:none` iframe with `print()`, a visible iframe with `print()`, and a new tab with the
browser PDF viewer. The owner ran the variants in Chrome; Chrome 159 loaded all frames with no CSP violation. Firefox is
not tested yet; increment 6 tests it with the real station page.

## Decision

- When a file arrives, the station makes a `blob:` URL from the bytes and loads it in an iframe that is placed off
  screen (fixed position, outside the viewport, with a normal size). The iframe is not `display:none`, because some PDF
  viewers do not render in a frame without layout.
- The Print button calls `focus()` and `print()` on the iframe window inside the click handler, so the dialog opens at
  once.
- The CSP adds only `frame-src blob:`.
- The station never takes the result from the dialog. After the dialog closes, the operator chooses Printed, Retry or
  Decline, and only that choice goes to the sender.
- If `print()` throws, the station opens the `blob:` URL in a new tab, and the operator prints from the browser PDF
  viewer.
- The station revokes the `blob:` URL and removes the iframe when the operator decides or the file is withdrawn.

## Consequences

- No PDF renderer goes into the page; the browser's own viewer renders and prints the file. The station shows the
  browser's rendering, so output can differ between browsers.
- A hostile PDF reaches the browser PDF viewer. The viewer is sandboxed by the browser; the station limits size and page
  count before it loads the file (`PLAN.md`, security table).
- "Printed" means that the operator confirmed it, not that paper came out.
- The page must hold each queued file in memory until the decision, within the held-byte limit.

## Alternatives Considered

- `display:none` iframe: it worked in S1, but it depends on the viewer rendering without layout, which is not
  guaranteed.
- Visible iframe: it worked, and it is a candidate for the preview in the Review stage; it is not needed for printing.
- New tab only: it worked, but it adds a step and leaves the station page; it stays as the fallback.
- pdf.js in the page, drawing to canvas and printing the page: it gives the same rendering in all browsers, but it adds
  a large dependency, a worker and more CSP sources, and it prints rasterized pages.
