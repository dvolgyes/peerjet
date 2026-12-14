#!/usr/bin/env bash
# Runs TLC on every configuration: JobSpool must pass, and each Bug_* mutant must break its property.
set -euo pipefail
cd "$(dirname "$0")"
jar=${TLA2TOOLS:-$HOME/.local/share/tlaplus/tla2tools.jar}
name=$(basename "$(mktemp -d /tmp/peerjet-tla.XXXXXX)")
work=/tmp/$name
trap 'rm -rf "/tmp/$name"' EXIT
cp JobSpool.tla "$work"/
declare -A breaks=(
	[JobSpool]=""
	[Bug_unsettled]=CloseWaits
	[Bug_unordered]=FinalStays
	[Bug_unsealed]=PdfOnlyCompleted
	[Bug_orphan]=PdfOnlyCompleted
	[Bug_untidy]=NoLeftovers
	[Bug_late]=NoLeftovers
)
status=0
for cfg in JobSpool Bug_unsettled Bug_unordered Bug_unsealed Bug_orphan Bug_untidy Bug_late; do
	log=$work/$cfg.log
	if java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -deadlock \
		-metadir "$work/meta-$cfg" -config "$PWD/$cfg.cfg" "$work/JobSpool.tla" >"$log" 2>&1; then
		got=""
	else
		got=$(grep -oE "(Invariant|Action property|Temporal properties) [A-Za-z]* ?(is|were) violated" "$log" |
			head -1 | awk '{print ($1 == "Temporal") ? "temporal" : ($1 == "Action" ? $3 : $2)}')
		got=${got:-error}
	fi
	want=${breaks[$cfg]}
	if [[ $got == "$want" ]]; then
		echo "ok   $cfg (${got:-passed})" >&2
	else
		echo "FAIL $cfg (got ${got:-passed}, want ${want:-passed})" >&2
		tail -60 "$log" >&2
		status=1
	fi
done
exit "$status"
