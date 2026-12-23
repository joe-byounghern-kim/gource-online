#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Native half of the viewer#234 tier baseline: `gource-rs bench` on each tier
# log (gen-tier-logs.sh), 3000 frames at 1/60 s with the last 300 frames (the
# settled end, after every file exists) summarised on their own, plus the
# process's peak resident memory (and, on macOS, instructions retired) from
# /usr/bin/time and the 1-minute load average when the run ended.
#
#   scripts/perf/tier-native.sh <logs-dir> <out-dir> <gource-rs> [runs] [tier ...]
#
# Writes <out-dir>/native-<tier>-<run>.json: the bench report with
# "max_rss_bytes", "instructions" and "load_average" added. Runs of one tier alternate with nothing else, so
# pass runs >= 3 and read the median (tier-summary.py does). On a shared
# host set QUIET_LOAD (wait-quiet.sh) to start each run on a quiet machine.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
logs="$(cd "$1" && pwd)"; out="$2"; bin="$3"; runs="${4:-1}"
shift 3; [[ $# -gt 0 ]] && shift
tiers=("$@")
[[ ${#tiers[@]} -gt 0 ]] || tiers=(100k 300k 1m 3m)
mkdir -p "$out"
case "$(uname -s)" in
  Darwin) timeflag=-l ;;
  *) timeflag=-v ;;
esac
for t in "${tiers[@]}"; do
  log="$logs/tier$t.log"
  [[ -f $log ]] || { echo "missing $log (gen-tier-logs.sh)" >&2; exit 2; }
  for i in $(seq "$runs"); do
    json="$out/native-$t-$i.json"
    "$here/wait-quiet.sh"
    /usr/bin/time "$timeflag" "$bin" bench "$log" --frames 3000 --tail 300 --json \
      > "$json.tmp" 2> "$out/native-$t-$i.time"
    python3 - "$json.tmp" "$out/native-$t-$i.time" > "$json" <<'PY'
import json, os, re, sys
report = json.load(open(sys.argv[1]))
text = open(sys.argv[2]).read()
m = re.search(r"(\d+)\s+maximum resident set size", text)  # macOS: bytes
if m:
    rss = int(m.group(1))
else:
    m = re.search(r"Maximum resident set size \(kbytes\): (\d+)", text)  # GNU time
    rss = int(m.group(1)) * 1024 if m else None
report["max_rss_bytes"] = rss
# macOS also counts the process's retired instructions, which host load
# does not move (A/B comparisons on a shared machine).
m = re.search(r"(\d+)\s+instructions retired", text)
report["instructions"] = int(m.group(1)) if m else None
report["load_average"] = os.getloadavg()[0]
print(json.dumps(report, indent=2))
PY
    rm "$json.tmp"
    python3 -c '
import json, sys
r = json.load(open(sys.argv[1])); p = r["phases"]["frame"]; t = r["tail"]["frame"]
print("{:>5} run {}: load {:.0f} ms, frame mean {:.2f} p95 {:.2f}, "
      "last 300 mean {:.2f} p95 {:.2f} ms, peak {} files, "
      "rss {:.0f} MiB".format(sys.argv[2], sys.argv[3], r["log"]["load_ms"],
                               p["mean_ms"], p["p95_ms"], t["mean_ms"],
                               t["p95_ms"], r["peak"]["files"],
                               r["max_rss_bytes"] / 1048576))' "$json" "$t" "$i"
  done
done
