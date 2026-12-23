#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Live mode at the hosted limits (viewer#252), in headless Chrome with the release wasm.
//
//   node scripts/perf/live-bench.mjs --base http://127.0.0.1:8787 [--port 18790] [--lines 1000000]
//        [--files 300000] [--per-item 100] [--history 3600] [--tail 30] [--rate 1] [--no-cap]
//        [--gpu metal|default|gl|nvidia] [--json out.json]
//
// Starts the local live API of the player's tests (apps/player/tests/live-fixture.ts) on --port, fills it with
// --lines changed lines (items of --per-item lines, over --files distinct files under three `/<owner>:<repo>/`
// prefixes, times spread over the last --history seconds), opens `<base>/#live=…&key=…`, and records:
//   - the load: first frame, and the time until every item is in the engine;
//   - every animation frame's interval and, every fourth frame, the engine's sim/build ms, files and memory,
//     each tagged with the Live mark's text (Catching up / Live);
//   - --tail seconds of live play after catch-up, while one item of --per-item lines arrives every 1/--rate s.
// --no-cap turns the display cap off once the engine exists, for comparison.
//
// The base must be a test build (VITE_E2E_HOOKS=1) whose sources allow http://127.0.0.1:<port>:
//   GOURCE_PLAYER_SOURCES=http://127.0.0.1:18790 GOURCE_PLAYER_TEST_BUILD=1 VITE_E2E_HOOKS=1 pnpm -C apps/player build
// Node runs the fixture's TypeScript directly (type stripping, Node 23.6+).

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = await import(resolve(here, '../../apps/player/node_modules/@playwright/test/index.mjs'));
const { startLiveFixture, LIVE_KEY, LIVE_PATH } = await import(resolve(here, '../../apps/player/tests/live-fixture.ts'));

function parseArgs(argv) {
  const out = { port: 18790, lines: 1_000_000, files: 300_000, perItem: 100, history: 3600, tail: 30, rate: 1, cap: true, gpu: 'metal' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => argv[++i];
    switch (a) {
      case '--base': out.base = take(); break;
      case '--port': out.port = Number(take()); break;
      case '--lines': out.lines = Number(take()); break;
      case '--files': out.files = Number(take()); break;
      case '--per-item': out.perItem = Number(take()); break;
      case '--history': out.history = Number(take()); break;
      case '--tail': out.tail = Number(take()); break;
      case '--rate': out.rate = Number(take()); break;
      case '--no-cap': out.cap = false; break;
      case '--gpu': out.gpu = take(); break;
      case '--json': out.json = take(); break;
      default: throw new Error(`unknown argument ${a}`);
    }
  }
  if (!out.base) throw new Error('--base is required');
  return out;
}

const GPU_ARGS = {
  nvidia: ['--use-angle=vulkan', '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--enable-gpu'],
  gl: ['--use-angle=gl', '--ignore-gpu-blocklist', '--enable-gpu'],
  metal: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu'],
  default: [],
};

function summary(values) {
  if (values.length === 0) return { n: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const s = [...values].sort((a, b) => a - b);
  const rank = (p) => s[Math.min(s.length, Math.max(1, Math.ceil((s.length * p) / 100))) - 1];
  const total = s.reduce((a, b) => a + b, 0);
  return { n: s.length, mean: total / s.length, p50: rank(50), p95: rank(95), p99: rank(99), max: s[s.length - 1] };
}
const ms = (v) => v.toFixed(2);
const mib = (v) => (v / 1048576).toFixed(1);

const args = parseArgs(process.argv.slice(2));

// --- the event ---------------------------------------------------------------
const USERS = 200;
const REPOS = ['/acme:engine', '/acme:web', '/tools:cli'];
const filePath = (n) => {
  const repo = REPOS[n % REPOS.length];
  const k = Math.floor(n / REPOS.length);
  return `${repo}/src/d${Math.floor(k / 10_000)}/d${Math.floor(k / 100) % 100}/file${k}.rs`;
};
const touched = new Set();
let nextFile = 0;
let rand = 12345;
const rnd = (n) => {
  rand = (rand * 1103515245 + 12345) % 2147483648;
  return rand % n;
};
function item(time) {
  const user = `dev${rnd(USERS)}`;
  const lines = [];
  for (let j = 0; j < args.perItem; j++) {
    // New files until every one exists, then changes to random ones: the history has --files distinct files.
    const n = nextFile < args.files ? nextFile++ : rnd(args.files);
    const action = touched.has(n) ? 'M' : 'A';
    touched.add(n);
    lines.push(`${time}|${user}|${action}|${filePath(n)}`);
  }
  return lines;
}

const fixture = await startLiveFixture({ port: args.port, origin: new URL(args.base).origin });
const items = Math.ceil(args.lines / args.perItem);
const start = Math.floor(Date.now() / 1000) - args.history;
let bytes = 0;
for (let i = 0; i < items; i++) {
  const lines = item(start + Math.floor((i * (args.history - 5)) / items));
  bytes += lines.reduce((a, l) => a + l.length + 1, 0);
  fixture.push(lines);
}
console.log(`event       ${items} items, ${items * args.perItem} lines, ${mib(bytes)} MiB of lines, ${touched.size} files`);

// --- the page ----------------------------------------------------------------
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: [...GPU_ARGS[args.gpu], '--enable-precise-memory-info'] });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

// Every animation frame from the page's start; every fourth one also reads the engine.
await page.addInitScript(() => {
  const rec = { frames: [], samples: [] };
  window.__liveBench = rec;
  let last = 0;
  let n = 0;
  const tick = (t) => {
    const mark = document.querySelector('.live-mark');
    const phase = mark && !mark.hidden ? mark.textContent : '';
    if (last) rec.frames.push([t, t - last, phase]);
    last = t;
    if (window.__gource && n++ % 4 === 0) {
      const s = window.__gource.status();
      rec.samples.push([t, phase, s.sim_ms, s.build_ms, s.files, s.dirs, s.commits_loaded, s.commits_played, s.memory_bytes, performance.memory?.usedJSHeapSize ?? 0]);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
});

const fragment = new URLSearchParams({ live: `http://127.0.0.1:${args.port}${LIVE_PATH}`, key: LIVE_KEY, title: 'Live bench' });
const t0 = Date.now();
await page.goto(`${args.base}/#${fragment}`);
await page.waitForFunction(() => window.__gource && window.__gource.status().commits_loaded > 0, null, { timeout: 300_000, polling: 5 });
const firstFrame = Date.now() - t0;
if (!args.cap) await page.evaluate(() => window.__gource.app.set_file_cap(0));
await page.waitForFunction((n) => window.__gource.status().commits_loaded >= n, items, { timeout: 600_000, polling: 50 });
const allIn = Date.now() - t0;
console.log(`load        first frame ${firstFrame} ms, every item in ${allIn} ms`);
await page.waitForFunction(() => document.querySelector('.live-mark')?.textContent === 'Live', null, { timeout: 600_000, polling: 100 });
const caughtUp = Date.now() - t0;
console.log(`catch-up    Live after ${caughtUp} ms`);

// Live play: new items at --rate per second, each with the current time.
const tailStart = await page.evaluate(() => performance.now());
const pusher = setInterval(() => fixture.push(item(Math.floor(Date.now() / 1000))), 1000 / args.rate);
await page.waitForTimeout(args.tail * 1000);
clearInterval(pusher);
const rec = await page.evaluate(() => window.__liveBench);
await browser.close();
await fixture.close();

const phases = { 'Catching up': 'catch-up', Live: 'live' };
const result = { args: { ...args, base: undefined }, items, lines: items * args.perItem, bytes, files: touched.size, load: { firstFrame, allIn, caughtUp }, phases: {}, errors };
for (const [label, key] of Object.entries(phases)) {
  const frames = rec.frames.filter(([t, , p]) => p === label && (key !== 'live' || t >= tailStart)).map(([, dt]) => dt);
  const samples = rec.samples.filter(([t, p]) => p === label && (key !== 'live' || t >= tailStart));
  const fps = frames.length ? (1000 * frames.length) / frames.reduce((a, b) => a + b, 0) : 0;
  result.phases[key] = {
    frames: frames.length,
    fps,
    over_33ms: frames.filter((d) => d > 33.4).length,
    interval: summary(frames),
    sim: summary(samples.map((s) => s[2])),
    build: summary(samples.map((s) => s[3])),
    files_max: Math.max(0, ...samples.map((s) => s[4])),
    dirs_max: Math.max(0, ...samples.map((s) => s[5])),
    wasm_max: Math.max(0, ...samples.map((s) => s[8])),
    heap_max: Math.max(0, ...samples.map((s) => s[9])),
  };
  const r = result.phases[key];
  console.log(
    `${key.padEnd(12)}${r.frames} frames, ${r.fps.toFixed(1)} fps, ${r.over_33ms} over 33 ms; interval p50 ${ms(r.interval.p50)} p95 ${ms(r.interval.p95)} p99 ${ms(r.interval.p99)}; ` +
      `sim p50 ${ms(r.sim.p50)} p95 ${ms(r.sim.p95)}; build p50 ${ms(r.build.p50)} p95 ${ms(r.build.p95)}; ` +
      `files ≤ ${r.files_max}, dirs ≤ ${r.dirs_max}; wasm ≤ ${mib(r.wasm_max)} MiB, JS heap ≤ ${mib(r.heap_max)} MiB`,
  );
}
result.long_frames = rec.frames.filter(([, dt]) => dt > 100).map(([t, dt, p]) => ({ t: Math.round(t), dt: Math.round(dt), phase: p }));
if (result.long_frames.length) console.log(`long frames (> 100 ms): ${result.long_frames.slice(0, 30).map((f) => `${f.t}:${f.dt}`).join(' ')}`);
if (errors.length) console.log(`errors: ${errors.slice(0, 5).join(' | ')}`);
if (args.json) writeFileSync(args.json, JSON.stringify(result, null, 2));
