#!/usr/bin/env bash
# Build PeerJet and run the printer in the foreground. Stop it with Ctrl+C.
# Environment: PEERJET_PORT (8631), PEERJET_SPOOL (<repo>/spool). Extra arguments go to peerjet.
set -euo pipefail
cd "$(dirname "$0")/.."

port="${PEERJET_PORT:-8631}"
spool="${PEERJET_SPOOL:-$PWD/spool}"

[ -d node_modules ] || npm ci
npm run --silent build

echo "run: spool directory $spool" >&2
exec node dist/bin.js --port "$port" --spool "$spool" "$@"
