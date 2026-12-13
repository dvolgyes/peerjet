#!/usr/bin/env bash
# Remove the PeerJet CUPS queue (needs sudo). PDFs in the spool stay.
# Environment: PEERJET_QUEUE (VirtualPDF).
set -euo pipefail

queue="${PEERJET_QUEUE:-VirtualPDF}"
sudo lpadmin -x "$queue"
echo "uninstall: queue $queue removed" >&2
