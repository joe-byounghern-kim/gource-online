#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# The size tiers of viewer#234: synthetic logs at 100k, 300k, 1M and 3M files
# with the same commit shape at every size, written as tier<name>.log.
#
#   scripts/perf/gen-tier-logs.sh <logs-dir> [100k|300k|1m|3m ...]
#
# Shape (gen-stress-log.py, seed 7): files spread over files/38 directories
# up to five levels deep; 0.12 commits per file, so every adding commit adds
# 10 files (the first 85 % of commits) and the rest modify or delete 1-12;
# one user per 200 files, so each user makes ~24 commits; all of it over
# 5 days, which Gource's default speed (10 s per day) plays in 50 s, i.e.
# 3000 frames at 1/60 s. Only the size changes between tiers, so a bigger
# tier also plays proportionally more commits per frame. 100k is the same
# file count as stress.log but not the same bytes (stress.log keeps 500
# users).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$1"; shift
tiers=("$@")
[[ ${#tiers[@]} -gt 0 ]] || tiers=(100k 300k 1m 3m)
mkdir -p "$out"
for t in "${tiers[@]}"; do
  case $t in
    100k) files=100000 ;;
    300k) files=300000 ;;
    1m) files=1000000 ;;
    3m) files=3000000 ;;
    *) echo "unknown tier $t (100k, 300k, 1m, 3m)" >&2; exit 2 ;;
  esac
  python3 "$here/gen-stress-log.py" --files "$files" --commits $((files * 12 / 100)) \
    --users $((files / 200)) --days 5 --seed 7 > "$out/tier$t.log"
  echo "tier$t.log $(wc -c < "$out/tier$t.log" | tr -d ' ') bytes, $(wc -l < "$out/tier$t.log" | tr -d ' ') lines"
done
