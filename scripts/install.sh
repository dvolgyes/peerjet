#!/usr/bin/env bash
# Register the running PeerJet printer as a CUPS queue (needs sudo).
# Start scripts/run.sh in another terminal first.
# Environment: PEERJET_PORT (8631), PEERJET_QUEUE (VirtualPDF).
set -euo pipefail

port="${PEERJET_PORT:-8631}"
queue="${PEERJET_QUEUE:-VirtualPDF}"
uri="ipp://127.0.0.1:$port/ipp/print"

if ! curl -fs --max-time 3 "http://127.0.0.1:$port/" >/dev/null; then
  echo "install: no PeerJet server answers on port $port." >&2
  echo "install: start it first in another terminal: scripts/run.sh" >&2
  exit 1
fi

sudo lpadmin -p "$queue" -E -v "$uri" -m everywhere
lpstat -p "$queue"
echo "install: queue $queue prints to $uri" >&2
echo "install: test it with scripts/test-print.sh" >&2
