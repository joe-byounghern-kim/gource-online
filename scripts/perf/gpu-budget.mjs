#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Runner for scripts/perf/gpu-budget/ (viewer#234): serves the
// page, the file texture and scene dumps on 127.0.0.1, opens each variant in
// headless Chrome with the chosen GPU backend and prints one row per run.
//
//   gource-rs bench <tier.log> --frames 3000 --dump-scene scene.bin
//   node scripts/perf/gpu-budget.mjs --scene scene.bin
//        [--gpu metal] [--frames 300] [--realtime 8] [--json out.json]
//        [--variants 'mode=expanded&shadows=1;mode=legacy&shadows=1;...']
//
// The camera is the dumped frame's own (the engine's overview camera).
// Playwright comes from apps/player/node_modules (pnpm install).

import { createServer } from 'node:http';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const { chromium } = await import(resolve(root, 'apps/player/node_modules/@playwright/test/index.mjs'));

const GPU_ARGS = {
  metal: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-gpu'],
  gl: ['--use-angle=gl', '--ignore-gpu-blocklist', '--enable-gpu'],
  nvidia: ['--use-angle=vulkan', '--enable-features=Vulkan', '--ignore-gpu-blocklist', '--enable-gpu'],
  default: [],
};

const DEFAULT_VARIANTS = [
  'mode=legacy&shadows=1',
  'mode=retained&shadows=1',
  'mode=expanded&shadows=1',
  'mode=points&shadows=1',
  'mode=expanded&shadows=0',
  'mode=points&shadows=0',
  'mode=expanded&shadows=1&zoom=16',
  'mode=points&shadows=1&zoom=16',
  'mode=expanded&shadows=1&copies=2',
  'mode=points&shadows=1&copies=2',
  'mode=expanded&shadows=1&copies=3',
].join(';');

function parseArgs(argv) {
  const out = { gpu: 'metal', frames: 300, realtime: 8, variants: DEFAULT_VARIANTS, viewport: '1280x720' };
  for (let i = 0; i < argv.length; i++) {
    const take = () => argv[++i];
    switch (argv[i]) {
      case '--scene': out.scene = resolve(take()); break;
      case '--gpu': out.gpu = take(); break;
      case '--frames': out.frames = Number(take()); break;
      case '--realtime': out.realtime = Number(take()); break;
      case '--variants': out.variants = take(); break;
      case '--viewport': out.viewport = take(); break;
      case '--json': out.json = take(); break;
      default: throw new Error(`unknown argument ${argv[i]}`);
    }
  }
  if (!out.scene) throw new Error('--scene is required');
  if (!GPU_ARGS[out.gpu]) throw new Error(`unknown --gpu ${out.gpu} (${Object.keys(GPU_ARGS).join(', ')})`);
  return out;
}

const args = parseArgs(process.argv.slice(2));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.bin': 'application/octet-stream' };
const routes = {
  '/': resolve(here, 'gpu-budget/index.html'),
  '/gpu-budget.js': resolve(here, 'gpu-budget/gpu-budget.js'),
  '/file.png': resolve(root, 'data/file.png'),
  '/scene.bin': args.scene,
};
const server = createServer((req, res) => {
  const path = routes[new URL(req.url, 'http://x').pathname];
  if (!path) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'content-length': statSync(path).size });
  res.end(readFileSync(path));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const [vw, vh] = args.viewport.split('x').map(Number);
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: GPU_ARGS[args.gpu] });
const results = [];
const f = (s) => `${s.mean.toFixed(2)} / ${s.p95.toFixed(2)}`;
console.log(`scene ${basename(args.scene)}, gpu ${args.gpu}, ${args.viewport}, ${args.frames} frames`);
console.log('variant | files | upload/frame | cpu mean/p95 | with GPU mean/p95 | GPU timer mean/p50/p95 (n) | rAF fps');
try {
  for (const variant of args.variants.split(';')) {
    const page = await (await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 })).newPage();
    const query = new URLSearchParams(variant);
    for (const [k, v] of Object.entries({ scene: '/scene.bin', frames: args.frames, realtime: args.realtime })) {
      if (!query.has(k)) query.set(k, String(v));
    }
    await page.goto(`${base}/?${query}`);
    await page.waitForFunction(() => window.__result, null, { timeout: 600_000, polling: 500 });
    const r = await page.evaluate(() => window.__result);
    await page.context().close();
    if (r.error) throw new Error(`${variant}: ${r.error}`);
    results.push({ variant, ...r });
    const upload = `${(r.uploaded_bytes_per_frame / 1048576).toFixed(2)} MiB`;
    const t = r.gpu_timer;
    const timer = t ? `${t.mean.toFixed(2)} / ${t.p50.toFixed(2)} / ${t.p95.toFixed(2)} (${t.n})` : 'n/a';
    console.log(`${variant} | ${r.files} | ${upload} | ${f(r.cpu)} | ${f(r.with_gpu)} | ${timer} | ${r.realtime.fps.toFixed(1)}`);
  }
  if (results[0]) console.log(`renderer: ${results[0].renderer}; point size range ${results[0].point_size_range.join('-')} px`);
} finally {
  await browser.close();
  server.close();
}
if (args.json) writeFileSync(args.json, JSON.stringify({ gpu: args.gpu, viewport: args.viewport, scene: basename(args.scene), results }, null, 2));
