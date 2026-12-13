#!/usr/bin/env bash
# Print through the CUPS queue and wait for the new PDF in the spool.
# Usage: scripts/test-print.sh [file...]   (no file: prints a short text page)
# Environment: PEERJET_QUEUE (VirtualPDF), PEERJET_SPOOL (<repo>/spool).
set -euo pipefail
cd "$(dirname "$0")/.."
shopt -s nullglob

queue="${PEERJET_QUEUE:-VirtualPDF}"
spool="${PEERJET_SPOOL:-$PWD/spool}"

count() {
  local files=("$spool"/*.pdf)
  echo "${#files[@]}"
}

before=$(count)
if [ $# -gt 0 ]; then
  lp -d "$queue" "$@"
else
  printf 'PeerJet test page\n\nPrinted %s\n' "$(date)" | lp -d "$queue" -t "PeerJet test page"
fi

for _ in $(seq 60); do
  if [ "$(count)" -gt "$before" ]; then
    files=("$spool"/*.pdf)
    newest="${files[-1]}"
    echo "$newest"
    command -v pdfinfo >/dev/null && pdfinfo "$newest" | grep -E '^(Pages|Page size):' >&2
    exit 0
  fi
  sleep 0.5
done

echo "test-print: no new PDF in $spool after 30 s" >&2
lpstat -p "$queue" -o "$queue" >&2 || true
exit 1
