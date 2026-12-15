// SPDX-License-Identifier: GPL-3.0-or-later

// #199 P1: measure actual main-thread calls and cancellation on the review's
// wide-history shape, independently of encoded-frame timing and fake clocks.
import { expect, test, type Page } from '@playwright/test';
import { realLog } from './mock-engine';

test.skip(process.env.E2E_REAL !== '1', 'needs the built real engine');
const N = 5000;
const prefix = Array.from({ length: N }, (_, i) => `1704067200|Alice|A|/dir${i}/keep.rs\n`).join('');
const log = `${prefix}1704153600|Bob|M|/dir0/keep.rs\n1704240000|Bob|A|/next/new.rs\n`;
const position = String(prefix.length / log.length);

async function openWide(page: Page): Promise<void> {
  await page.route('**/samples/record-preparation-wide.log', (route) => route.fulfill({ contentType: 'text/plain', body: log }));
  await page.goto(realLog('/samples/record-preparation-wide.log', `&seconds-per-day=1&start-position=${position}`, 'fixed-dt=0.016666667'));
  await expect(page.locator('.record-btn')).toHaveAttribute('aria-disabled', 'false', { timeout: 120_000 });
}

test('wide current-position preparation uses real budgeted slices on every API entry path', async ({ page }, info) => {
  await openWide(page);
  // Trigger lazy loading of the separate recorder Wasm module via the real Record entry point, then close the dialog.
  await page.locator('.record-btn').click();
  await expect(page.getByRole('dialog', { name: 'Record video' })).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Record video' })).toBeHidden();
  const result = await page.evaluate(async (start) => {
    // Import the already initialized separate recorder bindings module from this test build.
    // No production test hook or second Wasm instance is introduced.
    const urls = performance.getEntriesByType('resource').map((e) => e.name).filter((s) => /\/gource_web_record(?:-[^/]+)?\.js$/.test(s));
    let wasm: any;
    for (const url of urls) {
      const mod = await import(/* @vite-ignore */ url);
      if (mod.GourceRecorder && mod.RecordSnapshot) { wasm = mod; break; }
    }
    if (!wasm) throw new Error('recording bindings were not loaded');
    const app = window.__gource!.app as any;
    const snap = wasm.RecordSnapshot.create(app.export_log_batch(), app.export_record_meta());
    const json = JSON.stringify({ 'start-position': start, 'seconds-per-day': '1', 'record-viewport': '1280x720', 'record-framerate': '30', 'record-max-seconds': '1' });
    const time = <T>(fn: () => T): [T, number] => { const t = performance.now(); const result = fn(); return [result, performance.now() - t]; };
    const next = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    // A fresh WebGL context can block in the driver independently of scene
    // preparation. Measure the existing whole-history path as the control.
    const controlJson = JSON.stringify({ 'start-position': '', 'record-viewport': '1280x720', 'record-max-seconds': '1' });
    const [control, baselineCreate] = time(() => wasm.GourceRecorder.create(snap, undefined, controlJson));
    control.free();
    await next();
    const [rec, create] = time(() => wasm.GourceRecorder.create(snap, undefined, json));
    let last = performance.now();
    const gaps: number[] = [];
    const timer = setInterval(() => { const now = performance.now(); gaps.push(now - last); last = now; }, 1);
    let planner: any;
    try {
      const preview: number[] = [];
      for (let i = 0; i < 4; i++) { const [ready, ms] = time(() => rec.preview_for(0, 8)); if (ready) throw new Error('wide preview unexpectedly finished in four slices'); preview.push(ms); await next(); }
      const [, reconfigure] = time(() => rec.reconfigure(json)); // Cancel the partial preview.
      const [p, plannerCreate] = time(() => wasm.RecordPlanner.create(snap, json)); planner = p;
      const exact: number[] = [];
      for (let i = 0; i < 4; i++) { const [, ms] = time(() => planner.run_for(8)); exact.push(ms); await next(); }
      const planned = JSON.parse(planner.result_json());
      planner.free(); planner = null; // Cancel exact calculation while preparing.
      const [, begin] = time(() => rec.begin_recording());
      const partial: number[] = [];
      let cancellationDelivered = false;
      setTimeout(() => { cancellationDelivered = true; }, 0);
      for (let i = 0; i < 4; i++) { const [, ms] = time(() => rec.prepare_for(8)); partial.push(ms); await next(); }
      if (!cancellationDelivered) throw new Error('browser input task could not run during preparation');
      const cancelledFrames = rec.frame_count();
      rec.begin_recording(); // Discard unfinished recording preparation and restart deterministically.
      const slices: number[] = [];
      const started = performance.now();
      while (true) {
        const [ready, ms] = time(() => rec.prepare_for(8)); slices.push(ms);
        if (ready) break;
        await next();
        if (slices.length > 30000) throw new Error('preparation did not finish');
      }
      const total = performance.now() - started;
      const stats = JSON.parse(rec.stats_json());
      const frames = rec.frame_count();
      const sorted = [...slices].sort((a, b) => a - b);
      return { directories: 5000, baselineCreate, create, reconfigure, begin, plannerCreate, preview, exact, partial, planned, cancelledFrames, cancellationDelivered,
        total, slices: slices.length, sliceMax: Math.max(...slices), sliceP99: sorted[Math.floor(sorted.length * 0.99)], heartbeatMaxGap: Math.max(...gaps), heartbeats: gaps.length, stats, frames };
    } finally { clearInterval(timer); planner?.free(); rec.free(); snap.free(); }
  }, position);
  console.log(JSON.stringify({ widePreparation: result }));
  await info.attach('wide-preparation.json', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  // Deliberately use a wall-time bound: the previous 12-second preparation
  // and 700-ms preview fail this even with a one-tick/fake-clock cap.
  expect(result.create).toBeLessThan(result.baselineCreate + 250); // WebGL initialization is an existing synchronous limit.
  expect(result.reconfigure).toBeLessThan(50);
  expect(result.begin).toBeLessThan(50);
  expect(result.plannerCreate).toBeLessThan(50);
  for (const ms of [...result.preview, ...result.exact, ...result.partial]) expect(ms).toBeLessThan(50);
  expect(result.sliceMax).toBeLessThan(50);
  expect(result.heartbeatMaxGap).toBeLessThan(150);
  expect(result.slices).toBeGreaterThan(10);
  expect(result.heartbeats).toBeGreaterThan(10);
  expect(result.cancelledFrames).toBe(0);
  expect(result.planned.frames).toBe(0);
  expect(result.planned.ticks).toBe(0);
  expect(result.frames).toBe(0);
  expect(result.stats.ticks).toBe(0);
  expect(result.stats.files).toBe(N);
});

for (const choice of ['Discard', 'Stop and save'] as const) test(`Cancel and ${choice} work during wide recording preparation before a frame is encoded`, async ({ page }, info) => {
  await openWide(page);
  // Initialize the live byte position without doing a separate interactive
  // seek/reconstruction (that existing live path is not under review here).
  await page.evaluate(() => window.__gource!.step(1));
  await page.locator('.record-btn').click();
  const dialog = page.locator('.rec-dialog');
  await dialog.getByRole('button', { name: 'Change…', exact: true }).click();
  await dialog.getByRole('radio', { name: 'From current position', exact: true }).check();
  await dialog.locator('.rec-fold-more > summary').click();
  await dialog.locator('input[name="rec-size"][value="1280x720"]').check();
  await dialog.locator('#rec-in-max').fill('1');
  await expect(dialog.locator('.rec-start')).toBeEnabled();
  await page.evaluate(() => { window.__recordTest!.sink = 'blob'; });
  await dialog.locator('.rec-start').click();
  const confirm = dialog.locator('.rec-confirm');
  if (await confirm.isVisible()) await confirm.click();
  await expect(dialog.locator('.rec-progress-note')).toHaveText('Preparing scene…');
  const started = Date.now();
  await dialog.locator('.rec-cancel').click();
  await expect(dialog.locator('.rec-cancel-choice')).toBeVisible();
  expect(await page.evaluate(() => window.__record!.frames())).toBe(0);
  await dialog.getByRole('button', { name: choice, exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__record!.state())).toBe('cancelled');
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(2000);
  const timing = await page.evaluate(() => window.__record!.timing());
  expect(timing.prepareSlices).toBeGreaterThan(0);
  expect(timing.prepareMaxMs).toBeLessThan(50);
  console.log(JSON.stringify({ wideCancellation: { elapsedMs: elapsed, timing } }));
  await info.attach('wide-cancellation.json', { body: JSON.stringify({ elapsedMs: elapsed, timing }, null, 2), contentType: 'application/json' });
});
