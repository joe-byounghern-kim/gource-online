#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Wait until the host's 1-minute load average is below QUIET_LOAD (if set),
# checking every 30 s, so a benchmark on a shared machine starts while it is
# quiet. Gives up after QUIET_WAIT seconds (default 7200) and goes on.
#
#   QUIET_LOAD=3 scripts/perf/wait-quiet.sh
set -euo pipefail
[[ -n ${QUIET_LOAD:-} ]] || exit 0
deadline=$((SECONDS + ${QUIET_WAIT:-7200}))
load() { python3 -c 'import os; print(os.getloadavg()[0])'; }
while python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) >= float(sys.argv[2]) else 1)' "$(load)" "$QUIET_LOAD"; do
  if ((SECONDS >= deadline)); then
    echo "wait-quiet: load still $(load) after ${QUIET_WAIT:-7200} s, going on" >&2
    exit 0
  fi
  sleep 30
done
