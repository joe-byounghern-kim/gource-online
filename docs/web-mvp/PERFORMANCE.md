<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Web MVP performance

> **History.** A design record from the MVP. Mentions of `gource-server` refer to the original
> Rust clone service, which is not part of this repository; the hosted service implements the
> same API (`packages/protocol/src/api.ts`).

How fast the Rust/WebAssembly port runs in Chrome compared with the native
port (`gource-rs`) and the C++ Gource, what was changed to make it faster,
and where the remaining limits are. Measured on branch `ws-perf` (from
`web-mvp` at `0b264ef`), 2026-10-02.

## Summary

The 100k to 3M file tiers of viewer#234 (Apple M1 Pro, Chrome with ANGLE
Metal, 2026-12-17) are a separate baseline in their own section,
"Size tiers, 100k to 3M files"; the figures below are the earlier
measurements and stay as they were.

- **Per frame, the browser build is faster than the C++ Gource on the same
  machine and the same frames.** On the git/git history it spends 1.7 ms of
  main-thread CPU per frame (C++ with the GPU: 3.0 ms). With a 100 000-file
  tree it spends 14.9 ms (ANGLE GL) to 18.0 ms (ANGLE Vulkan); the C++ needs
  39 ms there (logic 15 ms + draw 24 ms).
- **Real time:** git/git plays at a locked 60 fps (0 dropped frames in 60 s,
  1.6 ms CPU per frame). Synthetic trees hold 60 fps up to **75 000 visible
  files** with ANGLE GL (Chrome's default on Linux) and somewhere between
  25 000 (60 fps, 0 dropped) and 50 000 (57 fps) with ANGLE Vulkan; at 100 000 files the page runs at 54 fps (GL) / 40 fps
  (Vulkan).
- **Changes in this workstream** (all behaviour-preserving, view hashes
  unchanged on every fixture, scenario and benchmark log): browser frame time
  at 100k files 16.8 → 14.9 ms (GL) and 22.3 → 18.0 ms (Vulkan); git/git
  2.18 → 1.73 ms. Frame building is 32–43 % faster, the simulation 5–9 %, and
  vertex uploads with ANGLE Vulkan 24 % faster.
- **Loading:** first frame 0.35–0.45 s after navigation for every log size;
  the wasm parser runs at ~230 MiB/s. A 36 MB, 150 000-commit log (the
  server's commit cap) is complete after ~1.5 s, limited by gource-server's
  on-the-fly gzip, not by the page. git/git through the clone service: first
  frame after 10.8 s cold (clone + history), 0.97 s from the cache.
- **What limits large trees now** is data volume, not code paths: ~20 MiB of
  vertex data per frame at 100k files (the same 32-byte vertex format as the
  C++), which Chrome's GPU process must copy (5.5 ms with GL, 8.6 ms with
  Vulkan, after the 3.3 / 6.4 ms the page spends handing it over), and
  memory-bound passes over 100k file records in the simulation.

## Machine and software

| | |
|---|---|
| CPU | Intel Core i7-11700KF (8 cores / 16 threads, 3.6 GHz base), 32 GB RAM |
| GPU | NVIDIA GeForce RTX 3080 Ti, 12 GB, driver 595.71.05 |
| OS | Ubuntu 24.04.5, kernel 7.0.0-34 |
| Browser | Google Chrome 154.0.8037.57, headless (`--headless=new` via Playwright), viewport 1280×720 at DPR 1 |
| Rust | 1.98.1, release profile (`opt-level = 3`, `lto = "fat"`, `codegen-units = 1`), wasm-bindgen 0.2.129 |
| C++ | Gource 0.57 from `src/`, Ubuntu 24.04 g++ (`scripts/reference/` image) |

The host is shared: a CarlaUE4 simulator used ~1.8 cores throughout and
other agents compiled in parallel. Timings are therefore medians of
repeated runs where noted, A/B comparisons alternate the builds, and native
A/B comparisons also report instruction counts (`perf stat`), which load
does not move. Run-to-run noise is about ±5 %.

Chrome's GPU flags: `--use-angle=gl --ignore-gpu-blocklist --enable-gpu`
("ANGLE GL", what Chrome uses by default on Linux) and
`--use-angle=vulkan --enable-features=Vulkan --ignore-gpu-blocklist
--enable-gpu` ("ANGLE Vulkan"). Both report the RTX 3080 Ti as the
renderer. Without cross-origin isolation `performance.now()` has 0.1 ms
resolution in the page, which is why browser timings end in tenths.

## Inputs

| Log | How it is made | Size | Commits | Played as | Peak entities |
|---|---|---|---|---|---|
| **git/git** | `git clone --bare --filter=blob:none https://github.com/git/git`, Gource's log command (`git log --reverse --raw --no-renames … --pretty=format:user:%aN%n%ct`), `gource-rs convert --from git` | 6.8 MB | 61 022 git commits with file changes = 43 312 custom-log commits (same second + author merge), 138 576 changes | `seconds-per-day=0.01`, 5000 frames = the whole history 2005–2026 | 6 076 files, 709 users, 244 dirs |
| **stress** (100k) | `scripts/perf/gen-stress-log.py` (defaults) | 6.5 MB | 12 000 over 5 days | defaults (10 s/day), 3000 frames = the whole log | 100 000 files, 473 users, 2 631 dirs |
| stress75k / stress50k | `gen-stress-log.py --files 75000` / `50000` | 5.3 / 3.7 MB | 12 000 | defaults | 75 000 / 50 000 files |
| cap150k | `gen-stress-log.py --files 60000 --users 2000 --commits 150000 --days 7300` | 36 MB | 150 000 (the server's cap) | load tests only | — |

The stress generator is deterministic (same arguments, same bytes): files
are spread over ~2 600 directories up to five levels deep, most commits add
~10 files to one directory, a few prolific users and a long tail. It is a
deliberate worst case: every file stays visible (Gource's default
`file-idle-time` is 0), and with 4 s file-name labels about 8 400 labels are
on screen at the end. The logs live in the scratch directory, not in the
repository; the commands above recreate them.

## Method

**Native (`gource-rs bench`).** Loads the whole log, then runs N frames at
dt = 1/60 s with a 1280×720 viewport, timing `Simulation::update`,
`Simulation::extract_view` and `FrameBuilder::build` separately (the build
uses a monospace glyph stand-in, no GPU). This workstream added
`--options` (Gource options as a URL query, as the page takes them) and the
peak entity counts. `scripts/perf/native-suite.sh` runs each log three
times per build, alternating builds, and reports the median run.

**Browser, fixed-dt (`browser-bench.mjs --mode fixed`).** Opens
`/?log=/perf/<log>&fixed-dt=1/60` on a local `gource-server --static-dir`,
waits until the whole log is parsed, then calls `window.__gource.app.step(1)`
N times in one page task (yielding every 120 ticks) and reads the new
`EngineStatus.last_sim_ms / last_build_ms / last_gpu_ms` after each tick.
These are exactly the frames the native bench runs (same log, dt, viewport,
seed; the final entity counts and simulation time match native). `sim` =
update + extract_view, `build` = frame building with the real canvas glyph
atlas, `gpu submit` = the WebGL calls of `draw_frame` on the main thread.
`--finish` adds a 1×1 `readPixels` after each tick, which waits for Chrome's
GPU process to execute the frame (`gl.finish()` does not block in Chrome).
For builds without `last_*` (the baseline) the per-tick value is recovered
exactly from the moving averages read just before and after the tick
(weight 0.1).

**Browser, real time (`--mode realtime`).** Normal playback for 60 s after
the log is complete: every `requestAnimationFrame` interval, the CPU time of
each frame, draw calls, vertices, uploaded bytes, JS heap and wasm memory
(new `GourceApp.memory_bytes()`). "Dropped" counts intervals over 20.7 ms
(a missed vsync at 60 Hz).

**C++ Gource (`scripts/perf/cpp-timing/`).** `instrument.py` patches a
temporary copy of `src/gource.cpp` (the repository's C++ tree is not
touched) to time `logic()` and `draw()` per frame with `steady_clock`, and
optionally `glFinish()`. The image builds on `gource-reference:0.57`. Runs
use `--output-ppm-stream /dev/null --output-framerate 60`, which makes
Gource tick at a fixed 1/60 s like the port (the frame read-back is outside
the timed region), `--viewport 1280x720`, and the first N frames. Two GL
stacks:
- *llvmpipe*: Xvfb + Mesa software GL (fair for `logic()`, `draw()` is a CPU
  rasteriser);
- *NVIDIA*: Docker CDI (`--device nvidia.com/gpu=all`), SDL's `offscreen`
  video driver with the NVIDIA EGL vendor library — real GPU rendering
  (frames verified non-blank). This worked on the second attempt (an empty
  `SDL_VIDEO_EGL_DRIVER` broke EGL loading; `docker run --init` is needed so
  `xvfb-run` gets its ready signal).
The C++ entity counts at the last frame match the port's within a few files
(frame alignment differs by a tick or two).

**Profiles.** Native: `scripts/perf/native-profile.sh` runs `perf record`
in a container with `CAP_PERFMON` (the host's `perf_event_paranoid` is 4)
and writes a flame graph. Browser: `--profile` records a CDP CPU profile at
100 µs sampling against a build that keeps the wasm name section
(`stage-site.sh --profiling`).

## Results

### Same frames: CPU time per frame (ms, mean / p95)

| | git/git (5000 frames, 0.01 s/day) | stress 100k (3000 frames) |
|---|---|---|
| **Browser, ANGLE GL** (after) | **1.73** / 2.9 (sim 1.02, build 0.46, submit 0.25) | **14.92** / 20.9 (sim 8.84, build 2.78, submit 3.29) |
| **Browser, ANGLE Vulkan** (after) | **2.00** / 5.3 (sim 1.04, build 0.48, submit 0.48) | **18.04** / 27.2 (sim 8.82, build 2.78, submit 6.44) |
| Browser, ANGLE GL (baseline) | 2.18 / 3.6 | 16.76 / 22.8 |
| Browser, ANGLE Vulkan (baseline) | 2.39 / 4.8 | 22.27 / 32.6 |
| Native Rust `gource-rs bench` (after) | 0.93 / 1.6 (update 0.66, extract 0.07, build² 0.19) | 9.61 / 13.6 (update 5.87, extract 1.98, build² 1.76) |
| Native Rust (baseline) | — (no `--options` yet) | 9.89 / 13.8 (update 6.16, extract 1.97, build² 1.76) |
| C++ Gource, NVIDIA GPU | 3.04 / 4.6 (logic 1.75, draw 1.29) | 39.10 / 60.4 (logic 15.13, draw 23.96) |
| C++ Gource, llvmpipe | 9.02 / 13.7 (logic 2.20, draw 6.82) | 88.13 / 177.8 (logic 19.06, draw 69.07)¹ |

² Native frame building uses the monospace glyph stand-in, no atlas and no GPU.

¹ This run overlapped with native benchmarks on the same host, so its
logic time is pessimistic; the NVIDIA run (quiet host) gives 15.1 ms.

GPU-side completion with a per-frame sync (`--finish` / `FINISH=1`), stress
100k: the browser's GPU process needs another 5.5 ms (GL) / 8.6 ms (Vulkan)
after the submit; the C++ `glFinish()` waits 7.0 ms. Without the sync these
overlap with the next frame's CPU work.

How to read it: per frame the wasm simulation is 1.2–1.4× the native Rust
one (sim 8.84 vs update + extract 7.85 ms at 100k files, 1.02 vs 0.74 ms on git/git), and both are far ahead of the
C++ `logic()` (15 ms), mostly thanks to the arena/quadtree structures of the
port (no `std::map`/`std::list` walks, no per-frame allocation). Frame
building in the browser costs more than the native bench because it uses
the real glyph atlas instead of the monospace stand-in.

### Real-time playback, 60 s, NVIDIA GPU

| Log | Backend | fps after (baseline) | dropped frames after (baseline) | CPU/frame mean after (baseline) |
|---|---|---|---|---|
| git/git, 0.01 s/day | GL | **60.0** (60.0) | 0 (0) | 1.63 ms (2.05) |
| git/git, 0.01 s/day | Vulkan | **60.0** (60.0) | 0 (0) | 1.72 ms (2.09) |
| stress 50k | GL | **60.0** (60.0) | 0 (0) | 7.07 ms (8.06) |
| stress 50k | Vulkan | 56.8 (54.8) | 191 (312) | 7.31 ms (8.19) |
| stress 75k | GL | **60.0** (59.1) | 2 (55) | 11.90 ms (13.17) |
| stress 75k | Vulkan | 46.5 (43.6) | 809 (981) | 10.58 ms (11.69) |
| stress 100k | GL | 54.3 (51.3) | 342 (521) | 15.69 ms (17.25) |
| stress 100k | Vulkan | 40.5 (37.6) | 1152 (1304) | 12.82 ms (14.27) |

Always 10 draw calls per frame (9 when a pass is empty), whatever the
entity count. Uploaded bytes per frame: 3.2 MiB mean on git/git, 19.6 MiB at
100k files (peak 28 MiB). JS heap does not grow during playback (−1 to
−4 MiB, GC); wasm linear memory grows with the entities only: +10 MiB over
git/git, +109 MiB to 100k files (133 MiB total), and is reused after that.
(The baseline build has no `memory_bytes()`, hence no memory column for
it.)

With Vulkan the page drops frames while its CPU time is still well under
16.7 ms (e.g. 7.3 ms at 50k files): the bottleneck is Chrome's GPU process
executing the uploads, not the page.

### Loading and time to first frame

| Log | First frame | Log complete | Notes |
|---|---|---|---|
| git/git (6.8 MB), `?log=` | 0.39 s | 0.54 s | |
| stress 100k (6.5 MB), `?log=` | 0.39 s | 0.54 s | |
| cap150k (36 MB, 150k commits), `?log=` | 0.35–0.43 s | 1.47–1.56 s | gzip-bound, see below |
| git/git via `?repo=github.com/git/git`, cold | 10.8 s | 13.4 s | clone + `git log` + streaming |
| git/git via `?repo=…`, cached | 0.97 s | 1.07 s | |

"First frame" is from navigation to the engine having commits and a frame
(wasm compile, font load and engine creation included); "complete" is when
the whole log is parsed and seeking unlocks. The wasm `LogParser`
(`scripts/perf/parse-throughput.mjs`, Node) parses the 36 MB log at
225–241 MiB/s (native `gource-rs`: 123 ms ≈ 280 MiB/s). In the page the
batches arrive at a steady ~33 MB/s while the main thread is idle (a single
127 ms long task, at start-up) — the rate of
gource-server's gzip (level 6, single stream, 1.06 s for this file). On a
real network compression pays off (8.7 MB instead of 36 MB); see the open
findings.

## Optimisations

Each one keeps the view hashes of `gource-rs simulate` (3000 frames, every
60th) identical on all 20 fixture and scenario logs plus git/git and stress
(`scripts/perf/compare-hashes.sh`), and `cargo test --workspace` (C++ golden
comparisons, render no-allocation tests) stays green.

| # | Change (commit) | Where | Effect |
|---|---|---|---|
| 1 | **ASCII glyph table** (`4d85127`) | `gource-render-webgl2/src/atlas.rs`: `GlyphAtlas::glyph`, `rasterise`, `reset` | The builder asks the atlas for each character of each label every frame; the `(size, char)` SipHash `HashMap` lookup was 5.1 % (+1.3 % hasher) of a busy browser frame. ASCII entries are now also in a direct-indexed table per font size. Browser build 4.33 → 2.78 ms at 100k files, 0.84 → 0.47 ms on git/git. |
| 2 | **4 MiB `bufferSubData` pieces** (`5219a69`) | `gource-render-webgl2/src/streams.rs`: `VertexStream::upload` | One call per stream (up to 15 MB) cost 7.8 ms per frame with ANGLE Vulkan; 4 MiB pieces 6.4 ms, GL unchanged (3.3 ms). Sweep, Vulkan / GL submit ms: 1 call 7.77 / 3.32; 0.5 MiB 5.72 / 3.96; 1 MiB 5.64 / 3.56; 2 MiB 6.13 / 3.77; 4 MiB 6.43 / 3.28. 4 MiB is the size that does not slow GL down. Also tried and rejected: orphaning (`bufferData(size)` + sub data: Vulkan 8.8, GL 10.8) and `bufferData(data)` (Vulkan 6.65, GL 9.6). |
| 3 | **Hardware square root** (`d8265f3`) | `gource-core/src/vectors.rs` (`length`, `length3`, `normalise2`, `normalise3`), `dirnode.rs` (`distance_to_parent`, `update_spline_point`), `user.rs` (3 sites) | glam's `libm` feature sends `length()` to `libm::sqrtf`, which on wasm32 is libm's *software* routine (the wasm intrinsics need a nightly cfg; x86 already uses SSE). IEEE 754 sqrt is correctly rounded, so `f32::sqrt` (one `f32.sqrt` instruction) is bit-identical: checked exhaustively for all 2³² inputs against libm's soft path, plus a unit test against glam. Browser sim 9.22 → 8.83 ms at 100k files. |
| 4 | **Dedupe before relation tests in the dir force pass** (`eb67e6a`) | `gource-core/src/dirnode.rs`: `DirTree::apply_forces` (quadtree visitor closure) | `DirForceFunctor` ran five relation tests (two ancestor-chain walks) before its seen-set check, for every leaf an item spans: 126k visits per frame at 100k files, 108k of them to multi-leaf items. Checking the seen stamp first gives the same forces in the same order. |
| 5 | **calcColour in the file loop** (`14d39a1`) | `gource-core/src/dirnode.rs`: `DirTree::dir_logic`, `colour_brightness` | The colour sums were a second pass over the node's files after the children's subtrees had evicted them from cache. Summed right after each file's logic (same floats, same order). |

Native A/B of 4 + 5 on stress (3000 frames, `perf stat`): instructions
173.7 G → 157.8 G (−9.2 %), update time −5 %; in the browser sim 10.27 →
9.24 ms together with the glyph change. The per-frame before/after of the
whole set is in the first table: browser −11 % (GL) / −19 % (Vulkan) at 100k files and −21 % / −16 % on git/git; native −3 % frame / −5 % update (median of 3 interleaved runs, stress 50k, 75k and 100k alike).

Measurement additions: `EngineStatus.last_sim_ms / last_build_ms /
last_gpu_ms` and `GourceApp.memory_bytes()` (`gource-web`: `Timings::record`,
`Engine::status`, `EngineStatus::to_json`, `GourceApp::memory_bytes`), and
`gource-rs bench --options` plus peak counts (`gource-cli/src/bench.rs`).

## Findings not fixed

| Finding | Evidence | Status |
|---|---|---|
| Vertex volume dominates large trees in the browser | 19.6 MiB/frame mean at 100k files (files 128 B/quad, glyphs 128 B/quad, same 32-byte vertex as the C++ `quadbuf_vertex`); the GPU process needs 5.5 / 8.6 ms (GL / Vulkan) per frame for it; Vulkan drops frames from 50k files at 7 ms CPU. Halving it needs either a packed vertex (colour as 4×u8: −37 %, but quantises colours before blending, a visible-parity question) or instanced quads (one instance per quad: −75 %, new shader inputs in `gource-render` and the backend). Both are restructurings of the render contract and belong with the render/parity owners. | open |
| File records are memory-bound | `perf annotate` of `dir_logic`: 31 % of its samples on the first touch of the file's arena slot (`arena.rs:135`), 17 % on the `Option` niche check; `RFile` was 272 bytes (native) then, 312 now (264 on wasm32), 100k of them do not fit in L3, and `dir_logic`, `extract_view` and the builder each stream over them. A hot/cold split of `RFile`/`Pawn` (or structure-of-arrays for position, colour and timers) would cut the traffic; it touches most of `gource-core`. | open |
| gource-server gzips logs on the fly at level 6 | 36 MB synthetic log: 1.06 s to compress (gzip −6), 0.30 s at −1 (11.4 MB instead of 8.7 MB); git/git: 0.08 s. This bounds "log complete" on fast links; on a real network the smaller transfer wins. | fixed after this report (review fixes): the pipeline writes a `<key>.log.gz` next to each log while history is read, and the log endpoint streams that stored copy instead of compressing per request |
| Full glyph-atlas re-upload on every new glyph | 59 of 5000 git/git frames re-upload the whole 4 MiB atlas (new characters in names). Cost on those frames: +0.15 ms submit (GL), +2.3 ms (Vulkan); 1 % of frames. A dirty-rectangle `texSubImage2D` would remove it; not worth the complexity now. | wontfix |
| Ancestor walks in the force visitor | After fix 4 the visitor is still ~2.2 ms per frame in the browser at 100k files (60k force applications per frame); pruning `is_parent` by `depth` would save ~0.5 ms but trusts `depth` to be consistent in every re-rooting path. | fixed after this report (review fixes): the tree is numbered depth-first once per frame and ancestor tests use the numbering, bit-identical to the walk (C++ goldens and view hashes unchanged); a 300-level chain drops from 11.1 to 0.84 ms per tick, the 100k stress log runs 7 % fewer instructions. Sibling repulsion stays O(siblings²) per parent, as in Gource |
| Status polling, DOM updates, worker batches | The viewer polls `status()` at 4 Hz and rewrites the status line (negligible); batches are transferred, not copied, and `append_batch` never shows up as a long task. | no issue |

Side note for whoever runs servers here: port 18803, assigned to this
workstream, was taken by another workstream's gource-server
(`gource-wt/flow`); these measurements used 18813–18816.

## Remaining limits

- **Largest tree at 60 fps:** about 75 000 visible files with ANGLE GL and
  25 000–50 000 with ANGLE Vulkan, on an RTX 3080 Ti and a fast desktop CPU,
  in the worst case where every file stays visible and thousands of names are
  labelled. With `--file-idle-time` (files fade out when idle) or
  `hide=filenames`, the visible count, not the repository size, is what
  matters.
- **Largest repository:** history length costs little per frame — git/git
  (21 years, 61k commits) at 0.01 s/day uses 1.7 ms. The server caps logs at
  150 000 commits; such a log loads in ~1.5 s locally.
- **Spikes:** one git/git frame takes ~40 ms in the browser (native update
  38 ms, C++ logic 96 ms on llvmpipe / 88 ms on NVIDIA): a commit that adds
  hundreds of files at once. It is Gource's behaviour (all files are created
  in one tick) and the port is faster than the C++ there too.
- **Timer resolution:** browser numbers are quantised to 0.1 ms.

## Download size

`gource_web_bg.wasm` from `scripts/build-web.sh --release` (Rust 1.98.1, wasm-bindgen 0.2.129, macOS
arm64), compressed with `gzip -9` and `brotli -q 11`. The budgets (`docs/features/README.md`, "Wasm
size") are cumulative against 8a3ecec: F1 +150 KiB gzip and F3 +60 KiB gzip, +210 KiB together, and F1
at most 400 KiB raw. The 8a3ecec build here is 56 bytes larger than the 1,558,409 bytes the budget
names, from the build directory's path in the binary.

| Build | Raw | gzip -9 | Brotli 11 |
| --- | ---: | ---: | ---: |
| 8a3ecec (budget base) | 1,558,465 | 319,067 | 250,838 |
| `web-mvp` 2c82cd7 (custom avatars version 1, decorations, recording) | 2,329,953 | 534,305 | 411,984 |
| Custom avatars version 2 (viewer#186) | 2,687,053 | 568,602 | 441,442 |
| `web-mvp` 8c325f9 (2026-12-14, beta.7 and #209) | 2,747,403 | 595,002 | 460,211 |

Version 2 over `web-mvp`: +357,100 bytes raw (348.7 KiB, within the 400 KiB raw cap), +34,297 gzip
(33.5 KiB), +29,458 Brotli. Most of it is the avatar atlas, embedded raw as grey plus alpha: 512x384,
393,216 bytes, with 64 px cells for hairstyles and accessories and 32 px cells for the eyes, mouth, face
and body details. An earlier 512x1024 atlas with 64 px cells only made the module 2,948,614 bytes raw
(+618,661) and 575,368 gzip.

Cumulative over 8a3ecec: +249,535 bytes gzip (243.7 KiB) against the +210 KiB budget, 33.7 KiB over.
`web-mvp` alone was already +215,238 (210.2 KiB). The ways back under it, none taken here:

- Load the atlas at run time as a PNG next to the module instead of embedding it: the embedded atlas is
  43,548 bytes of the module's gzip (35,950 Brotli), but `data/avatars.png` is 52,198 bytes, so the
  module shrinks while the page downloads slightly more, with one more request and a decode before the
  first frame with avatars.
- Move the recorder to a separate module loaded on first Record, as REC-119 provides for.
- Raise the budget.

### Re-measured 2026-12-14 (viewer#188)

Both modules rebuilt here with `scripts/build-web.sh --release` flags (Rust 1.98.1, wasm-bindgen 0.2.129, macOS arm64):
8a3ecec reproduces the table's 1,558,465 bytes and 319,067 gzip exactly. At `web-mvp` 8c325f9 the module is
2,747,403 bytes raw and 595,002 gzip, **+275,935 bytes gzip (269.5 KiB) over 8a3ecec, 59.5 KiB over the +210 KiB
budget** (it was 33.7 KiB over at 0fe911a). Raw +1,188,938, Brotli +209,373.

Where it comes from, gzip of each part on its own (so the parts do not add up exactly to the total):

| Part | 8a3ecec | 8c325f9 | Growth |
| --- | ---: | ---: | ---: |
| Code (function bodies) | 173,298 | 358,736 | +185,438 |
| Data (embedded textures, tables, strings) | 139,753 | 228,157 | +88,404 |

By module (from a build with symbol names, `CARGO_PROFILE_RELEASE_STRIP=false`, code gzip of each module alone):

| Module | Growth (gzip bytes) | What |
| --- | ---: | --- |
| `gource_web::record` + `gource_mux` | +48,075 (new) | the recorder and the MP4 muxer (F3) |
| avatar atlas (data) | +43,548 (new) | 512x384 grey+alpha, embedded raw |
| `gource_core::sim` | +35,693 | the simulation, with AI decorations, pull requests and avatars |
| decorations atlas (data) | +33,044 (new) | 256x256 RGBA, embedded raw |
| `gource_core::events` + `gource_sources::*` | ≈ +45,000 | the batch log format, git and attribution parsing (F1) |
| `gource_core::{style, options, avatar, pull_request, view_hash}` | ≈ +23,500 | styles, options, avatar faces, pull requests |
| `core`, `alloc`, `hashbrown` (generic code they instantiate) | ≈ +9,300 | |

The two atlases (74.8 KiB gzip together) and the recorder (46.9 KiB) are the parts that can move out of the module
without changing what it does. By these separate figures, moving the atlases alone would bring the growth to about
195 KiB (under the budget) and the recorder alone to about 223 KiB (12.6 KiB over); the real effect needs a rebuild. No change made here.

### External atlas release comparison

Measured on macOS arm64 with Rust 1.98.1, wasm-bindgen 0.2.129, Node 24.19.0 and pnpm 10.34.5.
For each revision use the release flags from `scripts/build-web.sh --release` (cargo release for
wasm32-unknown-unknown, wasm-bindgen --target web). On shells where the old script fails on the
empty bindgen argument array, invoke wasm-bindgen directly with no debug flags. For the generated
`gource_web_bg.wasm` use `wc -c < "$wasm"`, `gzip -9c "$wasm" | wc -c` and
`brotli -q 11 -c "$wasm" | wc -c`. The gzip header includes the basename (19 bytes including
the terminator). Compressor implementations and builds can vary slightly across hosts.

| Engine | Raw bytes | gzip -9 | Brotli 11 | gzip growth |
| --- | ---: | ---: | ---: | ---: |
| 8a3ecec | 1,558,465 | 319,067 | 250,838 | 0 |
| beta.9 fbda875 | 2,747,403 | 595,000 | 460,296 | 275,933 |
| External atlases | 2,094,911 | 518,765 | 400,644 | 199,698 |

The earlier breakdown identified the avatar and decoration data as two of the largest contributors.
Moving both out saves 76,235 gzip bytes in the rebuilt module. The recorder remains in the engine.
CI runs `node scripts/check-wasm-size.mjs` immediately after the release build. The limit is
319,067 + 210 × 1,024 = 534,107 bytes. The same check fails on beta.9 by 60,893 bytes and passes
with 15,342 bytes to spare here.

Cold engine plus atlas transfer includes two additional same-origin requests for the PNGs
(52,198 bytes for avatars and 45,445 for decorations, served as-is). Totals are 2,192,554 raw,
616,408 with gzip wasm and 498,287 with Brotli wasm. That is **21,408 more bytes** with gzip
on a cold load. Unchanged atlas URLs can be cached independently. These figures exclude JS,
fonts, logs, headers and other page resources.

## How to rerun

```sh
export PATH="$HOME/.cargo/bin:$PATH"
S=/path/to/scratch                         # logs, sites, results

# inputs
git clone --bare --filter=blob:none https://github.com/git/git $S/git.git
git -C $S/git.git -c core.quotepath=off log --reverse --raw --encoding=UTF-8 \
    --no-renames --no-show-signature --pretty=format:user:%aN%n%ct HEAD > $S/git.raw
cargo build --release -p gource-cli -p gource-server
target/release/gource-rs convert --from git $S/git.raw $S/logs/git.log
scripts/perf/gen-stress-log.py > $S/logs/stress.log
scripts/perf/gen-stress-log.py --files 75000 > $S/logs/stress75k.log
scripts/perf/gen-stress-log.py --files 50000 > $S/logs/stress50k.log

# native
scripts/perf/native-suite.sh $S/logs 3 target/release/gource-rs
scripts/perf/native-profile.sh $S/logs/stress.log $S/prof --frames 3000   # flame.svg, top.txt
scripts/perf/ab-native.sh <base gource-rs> <cand gource-rs> $S/logs/stress.log 2 --frames 3000
scripts/perf/compare-hashes.sh <base gource-rs> <cand gource-rs> $S/logs/*.log

# browser (pnpm -C web install first)
scripts/perf/stage-site.sh $S/site $S/logs/*.log            # add --profiling for named wasm
target/release/gource-server --listen 127.0.0.1:18813 --static-dir $S/site \
    --cache-dir $S/cache --rate-limit 0 &
scripts/perf/browser-suite.sh http://127.0.0.1:18813 $S/suite after
scripts/perf/summarize.py $S/suite after
node scripts/perf/browser-bench.mjs --base http://127.0.0.1:18813 --log /perf/stress.log \
    --mode fixed --frames 3000 --gpu gl --finish --profile $S/stress.cpuprofile
node scripts/perf/browser-bench.mjs --base http://127.0.0.1:18813 \
    --repo github.com/git/git --mode fixed --frames 1     # clone service, cold then cached
node scripts/perf/parse-throughput.mjs $S/logs/cap150k.log

# C++ (Docker; GL=nvidia needs the NVIDIA container toolkit / CDI)
scripts/perf/cpp-timing/build.sh
scripts/perf/cpp-timing/run.sh $S/logs/git.log $S/cpp/git 5000 --seconds-per-day 0.01
GL=nvidia scripts/perf/cpp-timing/run.sh $S/logs/stress.log $S/cpp/stress 3000
GL=nvidia FINISH=1 scripts/perf/cpp-timing/run.sh $S/logs/stress.log $S/cpp/stress-sync 3000
```

For a before/after comparison, build the other revision from
`git archive <rev>` into a scratch directory with its own `CARGO_TARGET_DIR`,
stage it with its own `stage-site.sh` and serve it on a second port.

## Size tiers, 100k to 3M files (viewer#234)

A separate baseline from everything above: other hardware, other logs, and
the engine at `web-mvp` `ae2eb0f`, unchanged (only the measurement tooling
is new). The 100 000-file record above (i7-11700KF and RTX 3080 Ti,
`stress.log`) stays as it was; do not mix the two sets. Measured
2026-12-17.

### Machine

| | |
|---|---|
| Machine | Apple MacBook Pro, M1 Pro (8 cores: 6 performance + 2 efficiency), 16 GB unified memory, integrated 14-core GPU |
| OS | macOS 27.2.1 |
| Browser | Google Chrome 159.0.8154.107, headless (Playwright), ANGLE Metal (Chrome's default on macOS), viewport 1280×720 at DPR 1 |
| Rust | 1.98.1 release profile, wasm-bindgen 0.2.129 |

The host was shared with other agents' builds and browser tests. Every run
waited for a 1-minute load average under 4 (`QUIET_LOAD=4`,
`scripts/perf/wait-quiet.sh`, up to 90 minutes), and the native runs also
record the instructions the process retired, which load does not move: the
runs of a tier retire the same count to within 0.3 %, while their times
differ by up to 41 % at 1M (five runs) when the host got busy mid-run. The
tables use the fastest run of each tier; 3M ran twice.

### Inputs

`scripts/perf/gen-tier-logs.sh` writes one log per tier with
`gen-stress-log.py`, seed 7. Only the size changes between tiers; the shape
is the same: 0.12 commits per file (every adding commit adds 10 files, the
first 85 % of commits; the rest modify or delete 1 to 12), one user per 200
files (~24 commits each), directories = files / 38 up to five levels deep,
all over 5 days. At Gource's default 10 seconds per day that is 50 s, 3000
frames at 1/60 s, so a bigger tier plays proportionally more commits per
frame. Every file stays visible (`file-idle-time` 0), the worst case.

| Tier | Log | Commits | File changes | Users | Dirs | Peak labels | Peak quads / text quads |
|---|---:|---:|---:|---:|---:|---:|---:|
| 100k | 6.5 MB | 12 000 | 122 920 | 473 | 2 631 | 12 916 | 115 212 / 112 138 |
| 300k | 20.5 MB | 36 000 | 369 143 | 1 408 | 7 893 | 38 645 | 350 153 / 367 843 |
| 1M | 72.4 MB | 120 000 | 1 229 455 | 4 747 | 26 315 | 147 618 | 1 024 347 / 1 443 986 |
| 3M | 228.6 MB | 360 000 | 3 689 779 | 13 829 | 78 947 | 316 342 | 1 445 716 / 3 045 684 |

### Method

- **Native**: `scripts/perf/tier-native.sh` runs `gource-rs bench --frames 3000
  --tail 300` under `/usr/bin/time`: 3000 frames at 1/60 s, with the last 300
  (after every file exists) also summarised on their own, plus peak resident
  memory and instructions retired.
- **Browser, fixed dt**: `scripts/perf/tier-browser.sh` runs
  `browser-bench.mjs --mode fixed --frames 3000 --tail 300 --finish` with
  `o.seconds-per-day=10`. The player otherwise picks its speed from the
  commit count (`gource-core` `pace.rs`, 20·log10(commits) seconds), so
  without the pin a bigger tier covers less of its history in 3000 ticks
  (the first pass did: 3.1 of the 5 days at 100k, 1.8 at 3M). With it the
  page plays exactly the native frames: end time, commits, files, users and
  dirs match `gource-rs bench` at every tier. "CPU" is the page's own time
  per tick (simulation + frame building + WebGL submit); "with GPU" adds the
  wait for a 1×1 `readPixels` after the tick, until the GPU process has
  executed the frame.
- **Browser, real time**: 60 s of normal playback from the start, also at
  10 s per day. The simulation step is capped at 1/60 s per frame as in
  Gource, so a slow page plays the history slower rather than skipping it:
  "files at 60 s" is how far it got.
- **Load**: native `load` is parsing the log into the event log; in the
  browser, "first frame" is from navigation to the engine having a commit
  and a frame, "log complete" is when the worker has parsed the whole log
  (seeking unlocks), on a local static server.
- **Profile**: `sample` (macOS) for 60 s near the end of the 1M run of a
  build with symbols (`CARGO_PROFILE_RELEASE_STRIP=false`,
  `CARGO_PROFILE_RELEASE_DEBUG=line-tables-only`).

### Results

Native (`gource-rs bench`, 3000 frames at 1/60 s, 1280x720)

| Tier | Peak files | Peak dirs | Load | Frame ms mean / p95 | Last 300 ms mean / p95 | Last 300 p95 update / extract / build | Peak RSS | Instructions/frame | Runs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100k | 100,000 | 2,631 | 0.03 s | 8.4 / 12.8 | 12.7 / 13.1 | 7.2 / 4.8 / 1.2 | 115 MiB | 52 M | 3 |
| 300k | 300,000 | 7,893 | 0.10 s | 32.2 / 46.4 | 45.9 / 47.4 | 26.6 / 17.8 / 3.9 | 336 MiB | 194 M | 3 |
| 1M | 1,000,000 | 26,315 | 0.45 s | 146.5 / 224.0 | 150.9 / 161.0 | 101.3 / 51.3 / 9.2 | 1,002 MiB | 1,171 M | 5 |
| 3M | 2,999,010 | 78,947 | 1.64 s | 1218.4 / 2233.7 | 1228.0 / 1520.0 | 1455.5 / 96.7 / 20.3 | 2,061 MiB | 15,263 M | 2 |

Browser, fixed dt, last 300 ticks, by phase (ms, mean / p95):

| Tier | Simulation | Frame building | WebGL submit | GPU wait | Total with GPU | Uploads/frame |
|---|---:|---:|---:|---:|---:|---:|
| 100k | 12.5 / 13.0 | 3.2 / 3.5 | 1.3 / 1.4 | 4.8 / 6.2 | 21.8 / 23.6 | 26 MiB |
| 300k | 46.1 / 48.3 | 10.2 / 11.2 | 4.7 / 5.1 | 12.7 / 14.3 | 73.6 / 76.2 | 83 MiB |
| 1M | 194.2 / 224.9 | 23.8 / 27.1 | 12.7 / 15.7 | 24.0 / 30.3 | 254.6 / 286.1 | 192 MiB |
| 3M | 1 690.5 / 2 195.7 | 53.9 / 85.0 | 24.7 / 52.1 | 86.0 / 169.1 | 1 855.1 / 2 509.1 | 282 MiB |

Browser, fixed dt (`browser-bench.mjs --mode fixed --finish`, gpu `default`, ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version))

| Tier | Peak files | First frame | Log complete | CPU ms mean / p95 | With GPU ms mean / p95 | Last 300 with GPU mean / p95 | Uploads/frame, all ticks | Wasm memory at the end |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 100k | 100,000 | 0.23 s | 0.36 s | 12.2 / 17.4 | 16.3 / 22.7 | 21.8 / 23.6 (p95 = 42.4 fps) | 19.6 MiB | 133 MiB |
| 300k | 300,000 | 0.22 s | 0.66 s | 45.3 / 62.0 | 55.6 / 75.3 | 73.6 / 76.2 (p95 = 13.1 fps) | 61.1 MiB | 532 MiB |
| 1M | 1,000,000 | 0.23 s | 1.86 s | 223.2 / 326.7 | 250.3 / 341.3 | 254.6 / 286.1 (p95 = 3.5 fps) | 210.5 MiB | 1,154 MiB |
| 3M | 2,999,010 | 0.22 s | 5.47 s | 1726.4 / 2972.3 | 1797.5 / 3002.7 | 1855.1 / 2509.1 (p95 = 0.4 fps) | 301.7 MiB | 3,533 MiB |

Browser, real time (60 s from the start, gpu `default`)

| Tier | fps | Intervals > 20.7 ms | Interval p95 ms | CPU ms mean / p95 | Files at 60 s |
|---|---:|---:|---:|---:|---:|
| 100k | 59.1 | 52 | 16.8 | 12.9 / 17.5 | 98,683 |
| 300k | 26.6 | 1353 | 50.1 | 36.9 / 50.5 | 195,560 |
| 1M | 3.7 | 223 | 350.0 | 269.3 / 343.8 | 121,450 |
| 3M | 1.0 | 59 | 1750.0 | 1031.6 / 1755.6 | 89,010 |

### What it says

- **60 fps holds at 100k files only.** In real time the page keeps 59 fps at
  100k (52 dropped frames in 60 s); its settled frames take 21.8 ms with the
  GPU (≈46 fps) when every one of 100 000 files is on screen. 300k runs at
  27 fps, 1M at 4 fps, 3M at 1 fps.
- **The simulation is most of the frame, and it grows faster than the file
  count.** In the browser it is 57 % of a settled 100k frame (with the GPU
  wait) and 63 %, 76 %, 91 % at 300k, 1M and 3M. Native instructions per frame (whole run): 52 M,
  194 M, 1.17 G, 15.3 G: ×3.7 for 3× the files, ×22.5 for 10×, ×294 for
  30×. Frame building, submit and the GPU grow about linearly.
- **Where the simulation spends it** (1M, native, self time): per-file logic
  in `DirTree::dir_logic` 33 %, `Simulation::extract` (scene view for
  drawing) 29 %, the directory force pass 23 % (quadtree visit 11 %,
  `is_parent_numbered` 8 %, `apply_force_dir` 4 %), frame building 5 %,
  quadtree rebuild 2 %. Every tick walks every file and every directory,
  visible or not.
- **Rendering volume**: 26 MiB of vertices per frame at 100k, 192 MiB at 1M;
  the GPU wait is 4.8 ms at 100k and 24 ms at 1M.
- **Memory**: wasm memory 133 MiB at 100k, 532 MiB at 300k, 1.13 GiB at 1M
  and 3.45 GiB at 3M, 86 % of the 4 GiB a wasm32 module can address. 3M is
  the ceiling of the current data layout in the browser; native peak RSS is
  about half or less (115 MiB, 336 MiB, 1.0 GiB, 2.0 GiB).
- **Loading is not the problem**: the first frame is 0.22–0.33 s at every
  tier; the whole 229 MB 3M log is parsed in 5.5 s.

### Rerun

```sh
export PATH="$HOME/.cargo/bin:$PATH"
S=/path/to/scratch
scripts/perf/gen-tier-logs.sh $S/logs                  # 100k 300k 1m 3m, ~330 MB
cargo build --release -p gource-cli
QUIET_LOAD=4 scripts/perf/tier-native.sh $S/logs $S/out target/release/gource-rs 3
scripts/perf/stage-site.sh $S/site $S/logs/tier*.log
apps/player/node_modules/.bin/vite preview --host 127.0.0.1 --port 8797 --strictPort --outDir $S/site &
QUIET_LOAD=4 scripts/perf/tier-browser.sh http://127.0.0.1:8797 $S/out default
scripts/perf/tier-summary.py $S/out default
```

A run of every tier takes about 4 hours on the M1 Pro, most of it the 3M
tier (≈65 min native, ≈90 min browser fixed dt).

## GPU budget for retained file discs (viewer#234)

This is the first check of the large-history design adopted in #234. At 1M
live files, can the GPU draw every file disc well inside a frame if the
discs stay on the GPU and only directory positions change each frame? The
threshold set beforehand was about 6 ms of GPU time.

### Method

- **Scene.** `gource-rs bench --dump-scene` writes the drawn directories and
  file discs of the last frame, in draw order, with that frame's camera. The
  writer is `crates/gource-core/src/sim/scene_dump.rs`, and a test checks it
  disc for disc against the scene view.
  - The scenes are the 100k and 1M tier logs from "Size tiers", after 3000
    frames.
  - At 1M the engine's overview camera is at its 10 000 distance limit. The
    dump holds the 826 217 discs of the 22 030 directories in the frustum;
    822 194 disc centres are on screen.
- **Page.** `scripts/perf/gpu-budget/` draws only the file discs: a shadow
  pass (offset 2,2), then the file pass.
  - It uses `data/file.png` with mipmaps and `CLAMP_TO_EDGE`, alpha blending,
    a 1280×720 canvas with no depth or stencil, and draws one disc per file.
  - Every frame each directory moves on a circle of radius 0.5 world units
    (about 0.025 per frame). So every disc's absolute position changes even
    though its position relative to its directory does not.
- **Variants** (`mode=`):

  | Mode | What stays on the GPU | What changes per frame |
  |---|---|---|
  | `legacy` | Nothing. This is today's path: four 32-byte vertices per disc, built on the CPU (in JS here) | `bufferSubData` in 4 MiB chunks into a buffer allocated once, as `streams.rs` does |
  | `retained` | One instance per file: local position, size, colour as u8, directory index (20 B); a 4-vertex strip with divisor 1 | Directory positions only, in an RG32F texture read with `texelFetch` |
  | `expanded` | Static, pre-expanded quads: 4 vertices × 16 B (corner relative to the directory, colour as u8, directory index), plus a u32 index buffer, no instancing | The same texture |
  | `points` | One `GL_POINTS` vertex per file (20 B), drawn with `drawArrays`, no instancing; `gl_PointSize` is the disc size in pixels, at least 1 | The same texture |

  - `zoom=16` moves the camera 16 times closer.
  - `copies=n` draws the scene n times, each copy shifted a few world units,
    so every copy stays on screen.
- **Timing** (`scripts/perf/gpu-budget.mjs`):
  - **CPU and "with GPU":** 300 fixed frames, timing each on the CPU and again
    with a 1×1 `readPixels` after it, as `browser-bench.mjs --finish` does.
  - **GPU timer:** 8 s of `requestAnimationFrame`, with one
    `EXT_disjoint_timer_query_webgl2` query per animation frame, read back on
    later frames. The tables give its p50 and p95.
  - **Caveat:** the two timings do not agree. The timer often reads more than
    "with GPU", which includes the same work. Timings on this GPU also depend
    on how busy it is kept (the fixed loop runs back to back; the timer runs at
    display pacing). Read both columns; neither alone is the frame cost.
- **Machine:** as for "Size tiers" (Apple M1 Pro, 16 GB, Chrome, ANGLE Metal,
  point sizes 1–511 px), headless.
  - Other work was running: load average 12–21.
  - Three full runs at 1M; the tables give the range over the runs.

### Results

1M tier, shadows on unless marked. The upload is per frame. "With GPU" is
the range of the three runs' means, with the highest p95. "GPU timer" is the
range of the p50s, with the highest p95. All times are in ms.

| Variant | Discs | Upload | With GPU | GPU timer | rAF fps |
|---|---:|---:|---:|---:|---:|
| legacy | 826 217 | 100.86 MiB | 26.5–29.8 (p95 34.0) | 5.4 (p95 5.9) | 41–46 |
| retained (instanced) | 826 217 | 0.17 MiB | 5.0–5.5 (p95 6.3) | 6.9–7.5 (p95 12.3) | 60 |
| expanded | 826 217 | 0.17 MiB | 4.3–4.5 (p95 6.1) | 4.9–5.4 (p95 6.0) | 60 |
| points | 826 217 | 0.17 MiB | 4.3–4.3 (p95 5.6) | 6.0–6.9 (p95 11.0) | 60 |
| expanded, no shadows | 826 217 | 0.17 MiB | 3.2–3.7 (p95 4.5) | 2.8 (p95 3.0) | 60 |
| points, no shadows | 826 217 | 0.17 MiB | 3.3–4.0 (p95 4.9) | 3.6 (p95 5.6) | 60 |
| expanded, zoom 16 | 826 217 | 0.17 MiB | 3.9–4.5 (p95 6.4) | 4.3–5.1 (p95 5.4) | 60 |
| points, zoom 16 | 826 217 | 0.17 MiB | 2.3–2.6 (p95 3.5) | 1.5 (p95 1.8) | 60 |
| expanded, 2 copies | 1 652 434 | 0.34 MiB | 5.6–5.9 (p95 7.9) | 6.8–7.7 (p95 11.0) | 60 |
| points, 2 copies | 1 652 434 | 0.34 MiB | 6.0–6.3 (p95 7.9) | 8.2–9.5 (p95 14.3) | 60 |
| expanded, 3 copies | 2 478 651 | 0.51 MiB | 7.3–7.9 (p95 9.4) | 7.9–8.9 (p95 14.5) | 60 |

100k tier (99 673 discs, shadows on, one run):

| Variant | With GPU, mean / p95 | GPU timer, p50 / p95 |
|---|---:|---:|
| legacy | 3.90 / 4.40 | 0.80 / 0.86 |
| retained | 1.95 / 2.50 | 1.65 / 1.83 |
| expanded | 1.56 / 2.40 | 0.88 / 1.06 |
| points | 1.57 / 2.70 | 0.74 / 0.97 |

### What it says

- **Today's path is bound by the upload, not the draw.** It moves 100.86 MiB
  a frame and holds 41–46 fps here, while its GPU timer is about the same as
  the static forms'. Keeping the discs on the GPU removes that.
  - The CPU part here is JS, not the engine's wasm, so only the upload size
    carries over.
- **Instancing is the slowest retained form on this GPU.** One 4-vertex
  instance per disc takes about 1.2× the "with GPU" time and about 1.4× the
  timer p50 of the same quads pre-expanded, with a much longer timer tail.
- **Pre-expanded quads and non-instanced points are close.**
  - At the overview, points equal quads by "with GPU" (4.3 ms) but read
    slower by the timer (6.0–6.9 vs 4.9–5.4 ms p50, with a longer tail).
    Their 1 px minimum makes them cover more pixels than the 0.3 px quads at
    that camera.
  - Zoomed in, and at 100k, points are as fast or faster. With 1.65M discs
    they read slower again by the timer (8.2–9.5 vs 6.8–7.7 ms p50).
  - Points need 20 B per file on the GPU against 88 B for quads (64 B of
    vertices plus 24 B of indices): about 20 MB against 87 MB at 987k files.
  - Points cannot exceed 511 px here. Quads draw the same geometry as today's
    path; points do not.
- **The 1M discs fit, with little margin.** Pre-expanded quads draw 826 217
  discs with shadows in 4.3–5.4 ms (p95 about 6 ms). Scaled to all 987 180
  files that is about 5.1–6.5 ms, with a p95 near 7 ms (estimate), against
  a 6 ms threshold.
  - Edges, bloom, users, beams and labels are not measured and share the
    same frame.
  - A collapsed directory can keep its files as discs while the visible
    discs stay at about 1M or fewer. Past that (1.65M: p95 8–11 ms), collapsed
    directories should be drawn as density discs.
- **Not measured:** non-Apple GPUs, Safari and Firefox, and presentation
  (headless `requestAnimationFrame` is not a display).

### Rerun

```sh
export PATH="$HOME/.cargo/bin:$PATH"
S=/path/to/scratch
scripts/perf/gen-tier-logs.sh $S/logs 100k 1m
cargo build --release -p gource-cli
target/release/gource-rs bench $S/logs/tier1m.log --frames 3000 --dump-scene $S/scene-1m.bin   # ≈8 min
node scripts/perf/gpu-budget.mjs --scene $S/scene-1m.bin --json $S/gpu-1m.json                   # ≈2 min
```

## File sleeping, shadow mode (viewer#234)

This is the second check of the large-history design in #234: can a settled
file skip `RFile::logic` and leave every frame bit-identical? The shadow does
not skip anything yet. It predicts what each sleeping file's logic must
leave behind and counts every prediction that fails.

### The model

- **Settled.** A file falls asleep after a call that left it:
  - visible, not expired, not fading (`fade_start < 0`);
  - with its label gone (`name_interval <= 0`);
  - fully faded in (alpha 1) and at least 1 s past its last touch, so the
    touch colour no longer blends;
  - in the same place, bit for bit, as before the call.

  From then on its logic changes only `pawn.elapsed`, by `+= dt`.
- **Cohort clocks.** Files whose `elapsed` has the same bits share one
  clock. Each clock gets the same `+= dt` every frame, so it stays
  bit-identical to each member's own `elapsed`. The 1M tier never needed
  more than 2374 clocks.
- **Wakes.** A sleeping file is woken by:
  - a hook where anything changes its inputs (before the change, or right
    after one that does not read `elapsed`):
    - touch, remove, forced removal, deletion, hide or show;
    - a new slot in its directory;
    - bulk placement;
    - recolouring;
    - selection;
    - a pull-request pin;
    - a change of label time;
  - a frame `dt` larger than the one it fell asleep at. A smaller step of
    a step that moved nothing moves nothing, because rounding is monotone.
    `Simulation::update` caps a step at 1/60 s; only `time-scale` (up to
    4) makes it larger.
  - its idle-fade deadline coming within 1 s;
  - a change of `file-idle-time`.
- **Directory colour.** `calcColour` sums the visible files' colours in
  file order, starting from the directory's brightness.
  - If the first k files are the same as last frame, all slept through the
    frame, and the brightness is unchanged, then the partial sum after them
    must repeat last frame's bits.
  - The shadow checks each such partial sum, and the whole sum when every
    term qualifies.

### What the shadow checks

`DirTree::dir_logic` still runs every file. For each file it considers
asleep, the shadow checks three things:

- **Before the call:** none of the 26 fields that the file's logic, colour,
  alpha, label or drawing read has changed without a wake hook. A failure
  is counted as a missed wake.
- **After the call:** the same fields are unchanged, the file has not
  expired, and its `elapsed` equals its cohort clock bit for bit. A failure
  is counted as a model error.
- **At every wake:** the cohort clock equals the file's `elapsed`, the
  value a sleeping engine would write back. A failure is a model error.
- **For the directory colour sum:** every partial sum it predicts. A
  failure is counted as a directory colour error.

The fingerprint destructures `RFile` and `Pawn` without `..`, so a new
field does not compile until it is sorted in or marked as ignored. A test
changes a sleeping file's colour and its clock behind the hooks' back and
checks that the shadow reports a missed wake and a model error.

`gource-rs bench --sleep-shadow` reports the counts. With the shadow on,
the tree runs `dir_logic_shadow`, a copy of `dir_logic` with the checks.
Without it, nothing in `dir_logic` changes.

### Results

Native, Apple M1 Pro, 3000 frames at 1/60 s. "Last 300" is the settled end
of the run.

| | 100k tier | 1M tier |
|---|---:|---:|
| Failed predictions (missed wakes, model errors, colour errors) | 0, 0, 0 | 0, 0, 0 |
| View hash, shadow on, same as off | `9d70c20cd8dd1cbb` | `9c17e5bfdfbb77c7` |
| File logic calls asleep, last 300 frames | 82.6 % | 86.1 % |
| File logic calls asleep, whole run | 60.5 % | 61.7 % |
| Directory colour sums reusable whole, last 300 | 9.9 % | 17.5 % |
| Colour terms in a reusable prefix, last 300 | 27.8 % | 31.0 % |
| Largest number of cohort clocks | 2747 | 2374 |
| Wakes: hook / dt / deadline | 57 455 / 0 / 0 | 709 124 / 0 / 0 |

The same checks pass in tests:

- `sleep_shadow_predicts_every_sleeping_file_exactly`: the golden scenario
  with these events:
  - frame times of 1/144 and 1/60 s;
  - `file-idle-time 10`;
  - a selection and a deselection;
  - a recolour;
  - a change of label time.

  It exercises dt and deadline wakes, and the views are identical with the
  shadow on and off.
- `sleep_shadow_holds_through_seeks_time_scale_and_idle_changes`:
  `time-scale` 4 and 0.5 (steps up to 4/60 s), a seek with its settle
  ticks, idle time switched on and off mid-run, and a restart.
- `sleep_shadow_is_exact_on_every_scenario_log`: every scenario fixture
  for 3000 frames.

With the shadow off, `dir_logic` is the code it was; the shadow runs its own
copy, `dir_logic_shadow`. What remains on the normal path is a `None` check
in the wake hooks, which run on events, not per file per frame. On the 100k
tier, update means over four interleaved runs each:

| Build | Mean per frame, median of 4 | Last 300 frames, median of 4 |
|---|---:|---:|
| `web-mvp` before this change | 5.40 ms | 7.16 ms |
| this change | 5.50 ms | 7.31 ms |
| control: this change with the earlier `dir_logic` | 5.50 ms | 7.40 ms |

The machine was loaded (load average 4–7), and single runs spread over
±4 %. The 2 % difference is the same for the control build, so it is noise
or code layout rather than the hooks. A first version that ran one
generic `dir_logic` for both cost about 3 % and was replaced. The view
hashes are equal.

### What it says

- **Skipping the logic of sleeping files is exact.** It would skip about
  83–86 % of file logic calls in a settled run.
- **The directory colour sum is the remaining per-file cost.** Only 28–31 %
  of its terms sit in a reusable prefix, because one awake file early in a
  directory forces the rest of the sum. So a sleeping engine still reads
  about 70 % of visible files' colour and alpha every frame.
  - The compact file table (next in #234) should keep those two values per
    directory in a dense array, so that pass streams 16 bytes per file
    instead of touching each 312-byte `RFile` (264 bytes on wasm32).
- **Sleep and wake cost little.** On the 1M tier the run made 1.64M sleeps
  and 0.71M wakes in about 1.95 billion file logic calls.

### Rerun

```sh
target/release/gource-rs bench $S/logs/tier1m.log --frames 3000 --tail 300 --sleep-shadow
```

## File sleeping, skip mode (viewer#234)

The shadow above proved that a settled file can skip its logic. Skip mode
does skip it. `Simulation::enable_file_sleep` turns it on. The web
player, MP4 recording and the CLI turn it on by default (see "On by
default" below); `gource-rs bench --no-sleep` measures the reference
path.

### How it skips

- `update_dirs` runs `dir_logic_skip`, a copy of `dir_logic`. For each
  file it asks `FileSleep::skip`: a sleeping file's logic does not run, and
  its `elapsed` stays where it fell asleep.
- The cohort clock keeps the true value. Every wake writes it back before
  anything reads `elapsed`:
  - a hook wake writes the current clock;
  - a dt or deadline wake, just before the file's own logic, writes the
    clock from before this frame's step, and the logic adds `dt`.
- While it sleeps, the file's colour, alpha and label read `elapsed` only
  through `elapsed - last_action >= 1` and `elapsed / fadetime >= 1`. Both
  held when it fell asleep, and stay true for the stale value. So the
  directory colour sum reads the same floats.
- Every hook wakes before it reads `elapsed`: touch, remove, settle after
  a seek (through `set_file_hidden`), selection, pull-request pin.
- Skip mode keeps 16 bytes per file slot, and no fingerprint. The records
  are sized to the file arena's capacity, and the cohort storage starts
  with room for 64 clocks. Once the number of cohorts has peaked (2747 and
  2374 on the tiers), a frame does not allocate.
- Enabling sleeping again, or switching modes, first wakes every file, so
  none keeps a stale `elapsed`. A debug check catches a wake hook that runs
  inside the file walk: there the clocks are a step ahead of the files not
  yet walked.

### What checks it

- **Full state, every frame, read only.** After each frame and its view
  extraction, every file must equal the reference path's, whole and bit
  for bit. A sleeping file's `elapsed` is compared as its cohort clock,
  and its stale value is left in place, so a hook that reads the stale
  value shows up. The comparison also covers each file's colour, alpha
  and label as read from the stale state, every directory's colour and
  position, the removed-files queue and the users. It runs through:
  - the golden scenario with frame times of 1/144 and 1/60 s, idle time,
    selection, recolour and label time;
  - time-scale 4 and 0.5, a seek with settle ticks, idle time on and off,
    and a restart;
  - a seeded differential fuzz, plain vs skip vs shadow. The inputs are
    random logs (with file-then-directory conflicts) and the golden
    scenario. The operations are random time steps (0 included),
    time-scale, idle and label times, selections, pointer and keys, seeks
    with partial settles, restarts, pauses, filters, loops and late
    enables. CI runs 16 seeds of 1500 frames. The review ran 3640 seeds of
    2500 frames, and 300 pull-request seeds; all were equal.

  A mutant in which `touch_file` reads `elapsed` before its wake fails
  four of these tests. The earlier comparison wrote the clocks back before
  comparing, and passed it.
- **Every scenario log**, 3000 frames: view hashes equal to the reference.
- **The whole suite with skip on.** The `force-file-sleep` feature turns
  skip mode on in every simulation. CI runs the gource-core suite with it,
  including the C++ goldens, the seek tests and the no-allocation tests.
  Its value is the goldens: with it on, the plain-vs-skip comparisons
  compare skip with skip.
- **The bench.** `--sleep` gives the same final hash as a plain run, and
  skips exactly the calls the shadow counted as asleep.

### Results

Native, Apple M1 Pro, 3000 frames at 1/60 s. Plain and `--sleep` runs
alternated; update means in ms.

| Tier, run | Plain, whole run | Skip, whole run | Plain, last 300 | Skip, last 300 |
|---|---:|---:|---:|---:|
| 100k, 1 | 6.09 | 6.28 | 9.16 | 8.22 |
| 100k, 2 | 6.02 | 5.66 | 7.29 | 7.56 |
| 100k, 3 | 5.64 | 6.35 | 7.60 | 11.65 |
| 100k, 4 | 5.76 | 6.11 | 7.48 | 7.94 |
| 1M, 1 | 117.94 | 120.26 | 104.24 | 101.45 |
| 1M, 2 | 109.59 | 109.57 | 97.11 | 98.40 |

- The hashes are equal: `9d70c20cd8dd1cbb` at 100k and `9c17e5bfdfbb77c7`
  at 1M.
- Skip mode skipped 82.6 % (100k) and 86.1 % (1M) of file logic calls in
  the last 300 frames.
- **Update time did not get shorter.** At 1M the two are the same within
  the spread. At 100k, over the whole run, skip mode was slower in 3 of
  these 4 pairs, and in 4 of 4 further pairs from the review (+5.9 % on
  average). That is a few percent: the per-file sleep record and the
  cohort bookkeeping, with no saving to pay for them. The machine was
  loaded in both rounds.

### Why not

A profile of the 1M run with skip on, over the last ~40 s, gives these
shares of all samples (update, view extraction and frame build):

| Where | Share |
|---|---:|
| `dir_logic_skip` (mostly the colour sum's read of each `RFile`) | 24.6 % |
| `Simulation::extract` | 24.8 % |
| Directory forces: quadtree visits 11.4 %, `is_parent_numbered` 7.8 %, `apply_force_dir` 5.7 %, the rest 3 % | about 28 % |
| `RFile::logic`, the files still awake | 3.0 % |
| Sleep bookkeeping (`FileSleep::rec`, `fall_asleep`) | 2.9 % |

The logic itself was never the cost. The loop is bound by memory:

- skipped or not, every visible file's 312-byte `RFile` is loaded to add
  its colour and alpha into the directory sum;
- the shadow found only 28–31 % of those terms reusable.

### What it says

- Skip mode is exact, but on its own it does not make a large history
  faster, and at 100k it costs a few percent. (It stayed off by default
  until the directory records below made it pay.)
- The compact file table is what turns it into time. A sleeping file's
  colour and alpha go into a dense per-directory array, so the sum streams
  16 bytes per file instead of loading each `RFile`, and a sleeping file
  is not loaded at all.
- Directory forces (about 28 %) and view extraction (about 25 %) are as
  large as the file pass at 1M. `is_parent_numbered` alone takes 7.8 %.

### Rerun

```sh
target/release/gource-rs bench $S/logs/tier1m.log --frames 3000 --tail 300 --sleep
cargo test -p gource-core --features force-file-sleep
```

## Sleeping files in their directories (viewer#234)

The first step of the compact file table. The skip-mode profile above
showed the cost: the colour sum loaded every visible file's 312-byte
`RFile`, sleeping or not. Now a sleeping file is not loaded at all.

### Layout

- **One record per file, in its directory.** Each directory keeps
  `sleepers`, parallel to its `files` and in the same order. A record
  (`Sleeper`, 24 bytes) holds:
  - the cohort clock;
  - the `dt` the file fell asleep at;
  - its idle deadline;
  - the colour it adds to the directory's colour sum.
- **The colour pass streams it.** For a sleeping file the pass reads 24
  bytes in order and adds `colour * brightness` with alpha 1. Those are
  exactly the values `colour()` and `alpha()` return while the file sleeps:
  it is visible, settled, fully faded in, and its selection did not change.
  The floats, and their order, are the reference path's.
- **Slots for wakes.** A hook wakes a file by its id. A per-file slot
  (4 bytes) gives its index in its directory. The two places that change a
  directory's file list keep both in step:
  - adding appends an awake record;
  - removing wakes the record, drops it, and renumbers the files after it.
- **Starting.** A directory gets its records the first time skip mode walks
  it, all awake. Changing mode wakes every file and drops the records.
- **Shadow mode** keeps its per-file records and checks.

### Checks

- The fuzz compares plain, skip and shadow every frame: whole files, stale
  colour, alpha and label, directories, the removed queue and users. It
  also requires skip and shadow to sleep the same files, skip the same
  calls and count the same wakes. That ties the new layout to the model
  the shadow proved. It also enables again and switches modes mid-run.
  It passed 600 seeds of 2500 frames in release.
- Every compared frame also checks the bookkeeping:
  - each directory's records are empty or parallel to its files;
  - each file's slot is its index, and each file names its directory;
  - no sleeping file is hidden;
  - every cohort's member count equals the files sleeping on it;
  - shadow mode keeps no directory records, and skip mode no per-file
    records.

  The review found that a lost wake on removal leaked a cohort clock
  without changing any view; this check catches it.
- Debug builds check that a woken file is at its slot, that no wake runs
  inside the file walk, that a deleted directory has no sleeping file, and
  that shadow-only wakes are not called in skip mode.
- The whole gource-core suite passes with `force-file-sleep`, including
  the C++ goldens and the no-allocation tests. So do the unit and scenario
  tests.

### Results

Native, Apple M1 Pro, 3000 frames, update means in ms. The three variants
were alternated; load average about 3.5.

| | Plain | Skip, earlier layout | Skip, this layout |
|---|---:|---:|---:|
| 100k, last 300 frames (4 runs) | 6.87–7.44 | 7.24–7.64 | **4.71–4.90** |
| 100k, whole run | 5.04–5.56 | 5.35–6.03 | **4.32–4.52** |
| 100k, frame, last 300 | 11.99–13.50 | 12.35–13.33 | **10.55–11.03** |
| 1M, last 300 frames (2 runs) | 97.9, 105.3 | — | **69.5, 68.4** |
| 1M, whole run | 110.8, 114.3 | — | **98.9, 95.9** |
| 1M, frame, last 300 | 155.3, 167.6 | — | **128.2, 126.3** |

- Update in a settled run drops by about a third at both tiers. Frame time
  drops by 15–25 %.
- Hashes are equal to the plain runs: `9d70c20cd8dd1cbb` and
  `9c17e5bfdfbb77c7`.
- Memory: the records and slots are 28 bytes per file while skip mode is
  on. Measured peak RSS at 1M was 1212 MB plain and 1277 MB with skip
  mode, about 66 bytes per file: each directory's records grow by
  doubling, the slots are sized to the file arena's capacity, and every
  `DirNode` carries the empty `Vec` header in any mode.

### Still open in the compact file table

- A hot/cold split of `RFile`: awake files still load all of it.
- Interned paths: there are still per-file `String`s.
- Bounded seek-timeline rebuilds.

Directory forces and view extraction are now the largest parts of a 1M
frame.

### On by default

The web player (`Engine::new`), MP4 recording (`RecordSetup::new_simulation`)
and the CLI (`RunOptions::simulation`, used by `simulate` and `bench`) turn
file sleeping on. `Simulation::new` itself stays the reference path, so
the core's own tests and goldens compare against plain logic, and the
`force-file-sleep` suite runs them all with skip mode on.

- `bench` sleeps by default; `--no-sleep` runs the reference path, and
  `--sleep` is kept as an explicit form of the default. The JSON report
  carries `file_sleep` unless `--no-sleep` is given.
- `Simulation::disable_file_sleep` turns it off again.
- Cost: about 65 MB more peak memory at 1M; at small sizes the gain is
  small and so is the cost.

## Directory overlap pass on dense records (viewer#234)

At 1M files, with file sleeping on by default, the directory overlap pass
(`DirForceFunctor`) was the largest part of an update. For every quadtree
candidate it loaded the other node (a large `DirNode`) to dedupe it, two
numbering records to rule out ancestors, and the node again for its
position and radius.

### What changed

- `number_tree`'s record per node (`TourEntry`) also holds what the pass
  reads: position, radius, area and the dedupe stamp. These do not change
  during the pass.
- With both nodes numbered, "other is the parent", "other's parent is
  this node" and the two ancestor tests become two interval tests on the
  same record.
- The push accumulates in a local `accel` and is written back once.
- A candidate the walk did not number takes the node's own tests, as
  before.
- `applyForceDir` is one function (`overlap_force`) shared by both paths.
- Recorder preparation keeps one numbering across its settle ticks and
  moves the nodes between them. It refreshes the records' positions and
  radii before each pass (`refresh_force_records`).

### Checks

- The tests and the pushes run in the C++ order, so views are
  bit-identical and `dir_inner_loops` is unchanged.
- `overlap_records_match_the_nodes` compares the records path with the
  node path (`DirTree::slow_forces`, tests only) every frame: view hash and
  counters, with and without repo-areas, through seeks and restarts. It
  passed 300 seeds in release.
- Dropping either interval test or the area test fails it.
- The recorder's sliced preparation test caught the stale positions
  before the refresh was added.

### Results

Native, Apple M1 Pro, 3000 frames, last 300, file sleeping on, update
mean in ms. Loaded machine (load average about 14, from other processes);
runs alternate base and head.

| Tier | Base | Head | Change |
|---|---|---|---|
| 100k, update | 4.76 / 4.76 / 4.76 | 4.35 / 4.40 / 4.34 | −8 % |
| 100k, frame | 10.52 / 10.52 / 10.57 | 10.08 / 10.14 / 9.99 | −4 % |
| 1M, update | 67.25 / 65.95 | 49.88 / 50.01 | −25 % |
| 1M, frame | 124.63 / 122.54 | 106.20 / 106.52 | −14 % |

Hashes are unchanged: `9d70c20cd8dd1cbb` (100k) and `9c17e5bfdfbb77c7`
(1M).

View extraction (about 48 ms of a 1M frame) was then the largest single
part; see the next section.

## Sleeping files drawn from their directory's records (viewer#234)

View extraction loaded every visible file (`RFile`, 312 bytes) to emit
one disc and maybe a label. A sleeping file's disc never changes: its
position, colour, alpha (1) and size are fixed while it sleeps, and their
inputs wake it.

### What changed

- A file's sleep record (`Sleeper`, parallel to its directory's files)
  also holds the file's position and a `plain_view` flag. The flag is set
  at sleep time when the file has no proposal (`pr_key`), no label
  (selected, or `label_alpha()` is `None`) and the file dims (the same
  for every file, `file_dims()`).
- `extract_tree` emits such a file's disc from the record: the position
  plus the directory's, the recorded colour, alpha 1 and the file dims.
  The file itself is not loaded.
- It does so only while no file can flash with a merge
  (`hide-pull-requests`, or no PR receipts), since the flash tints by
  time.
- Records grow from 24 to 36 bytes: 12 MB of payload at 1M with every
  file asleep. The measured peak RSS grew by about 36 MB (one run), the
  rest likely vector capacity.
- The gate is all or nothing and stays off once a PR receipt exists (until
  a seek or reset), so logs with PR associations get little of this gain.
  A tighter exact gate ("some merged proposal is still within its flash
  time") is a possible follow-up.

### Checks

- Debug builds compare every record-made disc with the one the file gives
  (position, size, colour and alpha bits). They also check that the file
  is not hidden, has no proposal, no flash and no label. This runs in the
  whole workspace suite, in the `force-file-sleep` core suite, and in the
  player's `Engine` sleep fuzz (80 debug seeds).
- The `Engine` sleep fuzz (sleeping on vs off, view hash every frame)
  passed 200 seeds in release.
- Changing the fast path's alpha fails both the fuzz and 44 tests of the
  forced core suite, so the path is exercised.
- `sleeping_file_flashes_like_plain`: a file asleep through a merge flash
  (121 frames) matches sleeping off; dropping the receipts gate fails it.
- `sleeping_file_keeps_a_label_like_plain`: a sleeping file whose label
  stays (`name_interval` exactly 0, `filename-time` 0.5) matches through
  selection and an option change; dropping the label condition fails it.

### Results

Native, Apple M1 Pro, 3000 frames, last 300, mean ms. Base is web-mvp
with the overlap records (#250). Runs alternate.

| Tier | Base extract | Head extract | Base frame | Head frame |
|---|---|---|---|---|
| 100k | 4.40 / 4.38 / 4.38 | 1.35 / 1.35 / 1.36 | 9.69 / 9.65 / 9.67 | 6.67 / 6.66 / 6.71 |
| 1M | 49.27 / 49.01 | 22.62 / 22.71 | 108.70 / 108.73 | 82.12 / 82.20 |

- 100k: extract −69 %, frame −31 %.
- 1M: extract −54 %, frame −24 %.
- Hashes are unchanged: `9d70c20cd8dd1cbb` (100k) and `9c17e5bfdfbb77c7`
  (1M).

At 1M a frame is now about 51 ms update, 23 ms extract and 9 ms build.
The rest of extract is awake files, 148k labels and the directories.

## Recorder module separation (REC-119)

`gource-web` builds initial playback with `--no-default-features --features wasm-exports` (omitting `gource_web::record` and `gource-mux`), while `gource-web-record` builds the lazy recorder module (`gource_web_record_bg.wasm`) fetched only when a viewer first opens Record.

Measured with `scripts/build-web.sh --release` (Rust 1.98.1, `wasm-bindgen 0.2.129`, `gzip -9` matching `scripts/build-web.sh`):

| Artifact | Raw bytes | gzip -9 bytes | Brotli bytes | Delta vs `8a3ecec` (319,067 gzip) |
|---|---:|---:|---:|---:|
| `0.2.0-beta.9` combined `gource_web_bg.wasm` | 2,718,860 | 595,000 | — | +275,933 (+269.5 KiB) |
| Split playback `gource_web_bg.wasm` (initial load) | 2,579,220 | 532,202 | 412,494 | +213,135 (+208.1 KiB, under +210 KiB ceiling) |
| Lazy recorder `gource_web_record_bg.wasm` (first Record only) | 2,582,201 | 529,567 | 410,724 | loaded on demand |

Playback drops by 62,798 gzip -9 bytes (-61.3 KiB) compared with `0.2.0-beta.9` and is under the 534,107-byte (`8a3ecec` + 210 KiB) ceiling on its own. Combining this split with external PNG atlases further drops playback `gource_web_bg.wasm` to 456,267 gzip -9 bytes (+137,200 over `8a3ecec`, 77,840 bytes below the ceiling) and lazy `gource_web_record_bg.wasm` to 452,850 gzip -9 bytes.

## Live events at the hosted limits (viewer#252)

A live event at the hosted limits: 1,000,000 changed lines (52 MiB of lines) in 10,000 items of 100 lines, over
300,000 distinct files under three `/<owner>:<repo>/` prefixes (repository areas on), by 200 contributors, with an
hour of history already there when the link opens. The player catches that hour up in a minute, then plays live
for 30 s while one new item of 100 lines arrives every second. The display cap (100,000 files) is on, and off for
comparison.

### Method

- `scripts/perf/live-bench.mjs` starts the player tests' live API (`apps/player/tests/live-fixture.ts`), fills it,
  opens `#live=…&key=…` in headless Chrome, and records every animation frame's interval and, every fourth frame,
  the engine's sim and build times, files, directories and wasm memory, by the Live mark's state.
- Release wasm, test build (`VITE_E2E_HOOKS=1`) served by `vite preview`; Chrome with ANGLE Metal, 1280×720 at
  DPR 1. Apple M1 Pro, 16 GB, load average 3–6 from other work. One run each, 2026-12-21.

### Results

| Cap | Phase | fps | Intervals > 33 ms | Interval p95 / p99 ms | Sim ms p50 / p95 | Build ms p50 / p95 | Files | Wasm memory, peak |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 100,000 | catch-up (61 s) | 49.6 | 230 | 49.9 / 50.0 | 9.7 / 19.7 | 2.8 / 16.9 | ≤ 100,000 | 385 MiB |
| 100,000 | live (30 s) | 60.0 | 0 | 16.7 / 16.8 | 6.7 / 8.5 | 1.1 / 2.7 | 100,000 | 385 MiB |
| off | catch-up (61 s) | 19.2 | 655 | 116.6 / 116.7 | 30.9 / 50.0 | 16.1 / 44.0 | ≤ 300,000 | 1,355 MiB |
| off | live (30 s) | 51.5 | 68 | 33.4 / 50.0 | 8.4 / 26.4 | 2.1 / 3.9 | 300,000 | 1,355 MiB |

Every item was in the engine 0.7–0.9 s after the page opened (first frame 0.3 s), and the Live mark turned to
"Live" after 61 s in both runs.

### What it says

- **With the cap, live play holds 60 fps** at the hosted limits, with no dropped frame in 30 s; catching up a full
  hour in a minute runs at about 50 fps. Without the cap the same event runs at 19 fps while it catches up and
  52 fps live, with 3.5 times the memory.
- **Catch-up is the expensive part**: a minute replays an hour, about 300 file changes a frame, so the users'
  action queues grow and the simulation takes 10–20 ms a frame. Live play afterwards is about 1.7 file changes a
  frame here.
- **The first cap was slow at catch-up.** It removed files one at a time, and each removal scanned every user's
  pending actions: with the long queues of a catch-up, frames took 1.3–1.5 s while new files kept pushing old ones
  out (20 fps overall, 710 MiB). The cap now removes a frame's files together, with one scan per user.
- **Memory**: the wasm memory peak is mostly the catch-up's action queues and the 1,000,000-line log itself; it does
  not shrink afterwards (wasm memory never does).
- **Not measured**: other GPUs and browsers, a real display (headless), longer live play, or the hosted API.

### Rerun

```sh
GOURCE_PLAYER_SOURCES=http://127.0.0.1:18790 GOURCE_PLAYER_TEST_BUILD=1 VITE_E2E_HOOKS=1 \
  sh -c 'scripts/build-web.sh --release && pnpm run build:packages && pnpm -C apps/player build'
(cd apps/player && node_modules/.bin/vite preview --host 127.0.0.1 --port 8787 --strictPort) &
node scripts/perf/live-bench.mjs --base http://127.0.0.1:8787 --json live-cap.json             # ≈2 min
node scripts/perf/live-bench.mjs --base http://127.0.0.1:8787 --no-cap --json live-nocap.json  # ≈2 min
```
