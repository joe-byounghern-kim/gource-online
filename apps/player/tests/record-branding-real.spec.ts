// SPDX-License-Identifier: GPL-3.0-or-later

// A recording's branding and cards with the real engine (E2E_REAL=1, a test build served by
// `GOURCE_PLAYER_TEST_BUILD=1 VITE_E2E_HOOKS=1 scripts/serve.sh`): a 15-second video at 1920x1080, 1080x1920 and
// 1080x1080 of a ten-year log by link, titled `acme/rocket`. The recorder's canvas is captured at the first frame (the
// title card), the middle (the watermark over the scene) and the last (the end card), checked, and saved as PNG
// (E2E_RECORD_PNG_DIR, default test-results/record).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

test.skip(process.env.E2E_REAL !== '1', 'set E2E_REAL=1 with a test build served by scripts/serve.sh');

if (process.env.E2E_GPU !== '0') {
  test.use({ launchOptions: { args: ['--use-angle=gl', '--ignore-gpu-blocklist', '--enable-gpu'] } });
}

const PNG_DIR = process.env.E2E_RECORD_PNG_DIR ?? 'test-results/record';

interface Shot {
  /** Share of pixels within a few levels of the card's background (#0b0e14). */
  card: number;
  /** Share of near-white pixels in the middle third (the card's text). */
  text: number;
  /** Share of bright pixels in the bottom-right corner (the watermark). */
  corner: number;
  png: string;
}

async function play(page: Page): Promise<void> {
  page.on('pageerror', (e) => console.log(`pageerror: ${e.message}`));
  await page.goto(`/?fixed-dt=0.016666667#${new URLSearchParams({ src: '/samples/branding.log', title: 'acme/rocket' })}`);
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.record-btn')).toHaveAttribute('aria-disabled', 'false', { timeout: 120_000 });
}

/** Records 15 seconds at `size` and 30 fps; returns the frame count. */
async function record(page: Page, size: string): Promise<number> {
  await page.locator('.record-btn').click();
  const dialog = page.getByRole('dialog', { name: 'Record video' });
  await expect(dialog).toBeVisible();
  await dialog.locator('.rec-fold-more > summary').click();
  await dialog.locator(`input[name="rec-size"][value="${size}"]`).check();
  await dialog.locator('input[name="rec-fps"][value="30"]').check();
  await dialog.locator('input[name="rec-length"][value="custom"]').check();
  await dialog.locator('#rec-in-seconds').fill('15');
  await expect(dialog.getByLabel('gource.online mark and end card')).toBeChecked();
  await expect(dialog.getByLabel('Title card')).toBeChecked();
  await expect(dialog.getByLabel('Name on cards')).toHaveValue('acme/rocket');
  await expect(dialog.locator('.rec-encoder')).toContainText('H.264', { timeout: 30_000 });
  await dialog.locator('.rec-details > summary').click();
  await dialog.getByRole('button', { name: 'Calculate exact length' }).click();
  await expect(dialog.locator('.rec-estimate')).toContainText('Exactly', { timeout: 300_000 });
  const frames = await page.evaluate(() => (window.__record!.plan() as { estimate: { frames: number } }).estimate.frames);
  await page.evaluate((last) => {
    window.__recordTest!.sink = 'blob';
    window.__recordTest!.captureFrames = [0, Math.floor(last / 2), last];
  }, frames - 1);
  await page.locator('.rec-start').click();
  const confirm = page.locator('.rec-confirm');
  await expect(page.locator('.rec-progress').or(confirm)).toBeVisible();
  if (await confirm.isVisible()) await confirm.click();
  await expect.poll(() => page.evaluate(() => window.__record!.state()), { timeout: 10 * 60_000, intervals: [1000] }).toMatch(/done|failed|cancelled/);
  expect(await page.evaluate(() => window.__record!.error())).toBeNull();
  expect(await page.evaluate(() => window.__record!.state())).toBe('done');
  return page.evaluate(() => window.__record!.frames());
}

function shots(page: Page): Promise<Array<[number, Shot]>> {
  return page.evaluate(() => [...window.__record!.captured().entries()].map(([i, img]): [number, Shot] => {
    const { width: w, height: h, data } = img;
    let card = 0;
    let text = 0;
    let textN = 0;
    let corner = 0;
    let cornerN = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 4;
        const [r, g, b] = [data[k]!, data[k + 1]!, data[k + 2]!];
        if (Math.abs(r - 11) <= 4 && Math.abs(g - 14) <= 4 && Math.abs(b - 20) <= 4) card++;
        if (y > h / 3 && y < (h * 2) / 3) {
          textN++;
          if (Math.min(r, g, b) > 200) text++;
        }
        if (x > w - w * 0.12 && y > h - h * 0.05) {
          cornerN++;
          if (Math.min(r, g, b) > 70) corner++;
        }
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d')!.putImageData(img, 0, 0);
    return [i, { card: card / (w * h), text: text / textN, corner: corner / cornerN, png: canvas.toDataURL('image/png') }];
  }));
}

for (const size of ['1920x1080', '1080x1920', '1080x1080']) {
  test(`branding: title card, watermark and end card at ${size}`, async ({ page }) => {
    test.setTimeout(15 * 60_000);
    await play(page);
    const frames = await record(page, size);
    expect(frames).toBeGreaterThanOrEqual(14 * 30);
    expect(frames).toBeLessThanOrEqual(16 * 30);
    const got = new Map(await shots(page));
    mkdirSync(PNG_DIR, { recursive: true });
    const names = ['title', 'middle', 'end'];
    [...got.keys()].sort((a, b) => a - b).forEach((i, n) => {
      writeFileSync(join(PNG_DIR, `branding-${size}-${names[n]}.png`), Buffer.from(got.get(i)!.png.split(',')[1]!, 'base64'));
    });
    const [title, middle, end] = [...got.keys()].sort((a, b) => a - b).map((i) => got.get(i)!);
    console.log(size, JSON.stringify({ title: { ...title!, png: '' }, middle: { ...middle!, png: '' }, end: { ...end!, png: '' } }));
    // The cards cover the frame with their background and carry text in the middle.
    for (const card of [title!, end!]) {
      expect(card.card).toBeGreaterThan(0.85);
      expect(card.text).toBeGreaterThan(0.002);
    }
    // In between, the scene shows, and the watermark sits at the bottom right.
    expect(middle!.card).toBeLessThan(0.5);
    expect(middle!.corner).toBeGreaterThan(0.002);
  });
}
