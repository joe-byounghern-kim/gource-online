#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Markdown tables of a viewer#234 tier run (tier-native.sh, tier-browser.sh).

    scripts/perf/tier-summary.py <out-dir> [gpu]

Native: the fastest run of each tier by frame mean (on a shared host the
least disturbed one; instructions per frame, which load does not move, show
whether runs did the same work). Browser: "CPU" is the
page's own time per tick (simulation + frame building + WebGL submit);
"with GPU" adds the wait for a 1x1 readPixels after the tick, i.e. until the
GPU process has executed the frame. p95 values are nearest-rank, so they are
measured frames.
"""

import glob
import json
import math
import os
import sys

TIERS = ["100k", "300k", "1m", "3m"]
MIB = 1048576


def p95(values):
    s = sorted(values)
    if not s:
        return float("nan")
    return s[max(1, math.ceil(len(s) * 95 / 100)) - 1]


def mean(values):
    return sum(values) / len(values) if values else float("nan")


def fps(ms):
    return 1000.0 / ms if ms > 0 else float("inf")


def native(out):
    rows = []
    for t in TIERS:
        runs = [json.load(open(f)) for f in sorted(glob.glob(os.path.join(out, f"native-{t}-*.json")))]
        if not runs:
            continue
        runs.sort(key=lambda r: r["phases"]["frame"]["mean_ms"])
        r = runs[0]
        instr = r.get("instructions")
        instr = f"{instr / r['run']['frames'] / 1e6:,.0f} M" if instr else "—"
        f, tail = r["phases"]["frame"], r["tail"]
        rss = r.get("max_rss_bytes")
        rss = f"{rss / MIB:,.0f} MiB" if rss else "—"
        rows.append(
            f"| {t} | {r['peak']['files']:,} | {r['peak']['dirs']:,} | {r['log']['load_ms'] / 1000:.2f} s "
            f"| {f['mean_ms']:.1f} / {f['p95_ms']:.1f} | {tail['frame']['mean_ms']:.1f} / {tail['frame']['p95_ms']:.1f} "
            f"| {tail['update']['p95_ms']:.1f} / {tail['extract_view']['p95_ms']:.1f} / {tail['build']['p95_ms']:.1f} "
            f"| {rss} | {instr} | {len(runs)} |"
        )
    if not rows:
        return
    print("Native (`gource-rs bench`, 3000 frames at 1/60 s, 1280x720)\n")
    print("| Tier | Peak files | Peak dirs | Load | Frame ms mean / p95 | Last 300 ms mean / p95 "
          "| Last 300 p95 update / extract / build | Peak RSS | Instructions/frame | Runs |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    print("\n".join(rows))
    print()


def browser(out, gpu):
    fixed_rows, rt_rows = [], []
    renderer = None
    for t in TIERS:
        path = os.path.join(out, f"browser-{t}-fixed-{gpu}.json")
        if os.path.exists(path):
            r = json.load(open(path))
            renderer = renderer or r.get("renderer")
            if "error" in r:
                load = r.get("load", {})
                mem = load.get("wasm_memory_bytes")
                fixed_rows.append(
                    f"| {t} | failed after {load.get('failed_after_ms', 0) / 1000:.1f} s: {r['error'][:80]}"
                    f"{f' (wasm {mem / MIB:,.0f} MiB)' if mem else ''} | | | | | | |"
                )
            else:
                fx, s = r["fixed"], r["fixed"]["series"]
                cpu = [a + b + c for a, b, c in zip(s["sim"], s["build"], s["gpu"])]
                full = [c + w for c, w in zip(cpu, s["wait"])]
                n = fx["tail"]["frames"] or 300
                fixed_rows.append(
                    f"| {t} | {fx['peak']['files']:,} | {r['load']['first_frame_ms'] / 1000:.2f} s "
                    f"| {r['load']['log_complete_ms'] / 1000:.2f} s | {mean(cpu):.1f} / {p95(cpu):.1f} "
                    f"| {mean(full):.1f} / {p95(full):.1f} | {mean(full[-n:]):.1f} / {p95(full[-n:]):.1f} "
                    f"(p95 = {fps(p95(full[-n:])):.1f} fps) | {fx['uploaded_bytes']['mean'] / MIB:.1f} MiB "
                    f"| {(fx['wasm_memory_bytes'] or 0) / MIB:,.0f} MiB |"
                )
        path = os.path.join(out, f"browser-{t}-realtime-{gpu}.json")
        if os.path.exists(path):
            r = json.load(open(path))
            if "error" in r:
                rt_rows.append(f"| {t} | failed: {r['error'][:80]} | | | |")
            else:
                rt = r["realtime"]
                rt_rows.append(
                    f"| {t} | {rt['fps']:.1f} | {rt['frames_over_20_7ms']} | {rt['interval']['p95']:.1f} "
                    f"| {rt['cpu_frame']['mean']:.1f} / {rt['cpu_frame']['p95']:.1f} | {rt['end']['files']:,} |"
                )
    if fixed_rows:
        print(f"Browser, fixed dt (`browser-bench.mjs --mode fixed --finish`, gpu `{gpu}`, {renderer})\n")
        print("| Tier | Peak files | First frame | Log complete | CPU ms mean / p95 | With GPU ms mean / p95 "
              "| Last 300 with GPU mean / p95 | Uploads/frame, all ticks | Wasm memory at the end |")
        print("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
        print("\n".join(fixed_rows))
        print()
    if rt_rows:
        print(f"Browser, real time (60 s from the start, gpu `{gpu}`)\n")
        print("| Tier | fps | Intervals > 20.7 ms | Interval p95 ms | CPU ms mean / p95 | Files at 60 s |")
        print("|---|---:|---:|---:|---:|---:|")
        print("\n".join(rt_rows))
        print()


def main():
    out = sys.argv[1]
    gpu = sys.argv[2] if len(sys.argv) > 2 else "default"
    native(out)
    browser(out, gpu)


if __name__ == "__main__":
    main()
