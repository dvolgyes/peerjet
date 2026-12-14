#!/usr/bin/env bash
# Runs TLC on every configuration: each model must pass, and each mutant must break its property.
set -euo pipefail
cd "$(dirname "$0")"
jar=${TLA2TOOLS:-$HOME/.local/share/tlaplus/tla2tools.jar}
name=$(basename "$(mktemp -d /tmp/peerjet-tla.XXXXXX)")
work=/tmp/$name
trap 'rm -rf "/tmp/$name"' EXIT
cp JobSpool.tla StationLink.tla "$work"/
runs=(
	"JobSpool JobSpool -"
	"Bug_unsettled JobSpool CloseWaits"
	"Bug_unordered JobSpool FinalStays"
	"Bug_unsealed JobSpool PdfOnlyCompleted"
	"Bug_orphan JobSpool PdfOnlyCompleted"
	"Bug_untidy JobSpool NoLeftovers"
	"Bug_late JobSpool NoLeftovers"
	"StationLink StationLink -"
	"StationLink_two StationLink -"
	"StationLink_localcancel StationLink CancelHolds"
	"StationLink_burst StationLink NoRefusal"
	"StationLink_silent StationLink Settles"
	"StationLink_ignore StationLink NoWait"
	"StationLink_forget StationLink NoReprint"
)
status=0
for run in "${runs[@]}"; do
	read -r cfg module want <<<"$run"
	[[ $want == - ]] && want=""
	log=$work/$cfg.log
	if java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -deadlock \
		-metadir "$work/meta-$cfg" -config "$PWD/$cfg.cfg" "$work/$module.tla" >"$log" 2>&1; then
		got=""
	else
		got=$(grep -oE "(Invariant|Action property|Temporal property) [A-Za-z]+ (is|was) violated" "$log" |
			head -1 | awk '{print ($1 == "Invariant") ? $2 : $3}')
		got=${got:-error}
	fi
	if [[ $got == "$want" ]]; then
		echo "ok   $cfg (${got:-passed})" >&2
	else
		echo "FAIL $cfg (got ${got:-passed}, want ${want:-passed})" >&2
		tail -60 "$log" >&2
		status=1
	fi
done
exit "$status"
