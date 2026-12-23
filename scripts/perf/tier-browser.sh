#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Browser half of the viewer#234 tier baseline, for each tier log staged under
# /perf/ (stage-site.sh <site> <logs>/tier*.log, served by any static server,
# for example `apps/player/node_modules/.bin/vite preview --outDir <site>`):
#
#   fixed:    the 3000 ticks `gource-rs bench` runs (last 300 on their own),
#             at 10 s per day as there,
#             with a 1x1 readPixels after each so the GPU's share is counted;
#   realtime: 60 s of normal playback from the start (fps, dropped frames).
#
#   scripts/perf/tier-browser.sh <base-url> <out-dir> [gpu] [tier ...]
#
# gpu is a browser-bench.mjs --gpu value (default: "default", Chrome's own
# choice: ANGLE Metal on macOS, ANGLE GL on Linux). A tier whose log the page
# cannot load is recorded with its error and the suite goes on. QUIET_LOAD
# (wait-quiet.sh) starts each run on a quiet machine.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
base="$1"; mkdir -p "$2"; out="$(cd "$2" && pwd)"; gpu="${3:-default}"
shift 2; [[ $# -gt 0 ]] && shift
tiers=("$@")
[[ ${#tiers[@]} -gt 0 ]] || tiers=(100k 300k 1m 3m)
# Gource's own speed (10 s per day), as `gource-rs bench` plays: the player
# otherwise picks a speed from the commit count (gource-core pace.rs), so a
# bigger tier would cover less of its history in the same ticks.
bench() { "$here/wait-quiet.sh"; node "$here/browser-bench.mjs" --base "$base" --gpu "$gpu" --options seconds-per-day=10 "$@"; }
{
  for t in "${tiers[@]}"; do
    echo "### fixed tier$t $gpu"
    bench --log "/perf/tier$t.log" --mode fixed --frames 3000 --tail 300 --finish \
      --json "$out/browser-$t-fixed-$gpu.json" || echo "(failed)"
    echo "### realtime tier$t $gpu"
    bench --log "/perf/tier$t.log" --mode realtime --seconds 60 \
      --json "$out/browser-$t-realtime-$gpu.json" || echo "(failed)"
  done
} 2>&1 | tee -a "$out/browser-$gpu.txt"
