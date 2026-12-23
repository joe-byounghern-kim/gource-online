// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, test, type Page } from '@playwright/test';
import { SMALL_LOG, playing } from './mock-engine';

async function open(page: Page, options: Record<string, string> = {}) {
  let reads = 0;
  await page.route('**/replay.log', (route) => {
    reads++;
    return route.fulfill({ contentType: 'text/plain', body: SMALL_LOG });
  });
  await page.goto(playing('/replay.log', options, 'mock=1&fixed-dt=1'));
  await expect(page.locator('.seek')).toBeEnabled();
  return () => reads;
}

for (const width of [1280, 390, 360, 320]) {
  test.describe(`Replay at ${width}`, () => {
    test.use({ viewport: { width, height: width === 1280 ? 800 : width === 320 ? 568 : 844 }, hasTouch: width < 500 });
    if (width < 500) test('manual settings fit and have touch targets', async ({ page }) => {
      await open(page);
      await page.getByRole('button', { name: 'Settings' }).tap();
      await page.getByText('More options', { exact: true }).tap();
      for (const section of ['look', 'playback']) {
        await page.locator(`[data-section="${section}"] > summary`).tap();
      }
      const panel = page.locator('.panel-body');
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      for (const option of ['background-colour', 'bloom-intensity', 'disable-auto-rotate']) {
        const target = (await panel.locator(`[data-option="${option}"]`).boundingBox())!;
        expect(target.width, option).toBeGreaterThanOrEqual(44);
        expect(target.height, option).toBeGreaterThanOrEqual(44);
      }
    });

    test('ending, keyboard replay, seek and Back keep a single loaded history', async ({ page }) => {
      const reads = await open(page);
      const play = page.locator('.play-btn');
      const again = page.getByRole('button', { name: 'Play again' });
      await play.focus();
      await page.evaluate(() => window.__gource!.step(100));
      await expect(play).toHaveAccessibleName('Play');
      await expect(play).toBeFocused();
      await expect(again).toBeVisible();
      const box = (await again.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await again.press('Enter');
      await expect(play).toBeFocused();
      await expect(again).toBeHidden();
      await expect(play).toHaveAccessibleName('Pause');
      expect(await page.evaluate(() => window.__gource!.status().commits_played)).toBe(0);
      await page.evaluate(() => window.__gource!.step(100));
      await expect(again).toBeVisible();
      await page.locator('.seek').press('Home');
      await expect(again).toBeHidden();
      await page.evaluate(() => window.__gource!.step(100));
      await expect(again).toBeVisible();
      await play.press('Space');
      await expect(again).toBeHidden();
      expect(reads()).toBe(1);
      await page.getByRole('button', { name: 'Open another log' }).press('Enter');
      await expect(page.locator('.start-open')).toBeFocused();
      expect(new URL(page.url()).hash).toBe('');
    });
  });
}

test('reduced motion waits for Play, and loop has no end prompt', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, { loop: 'true' });
  await expect(page.locator('.play-btn')).toHaveAccessibleName('Play');
  await page.evaluate(() => window.__gource!.step(100));
  expect(await page.evaluate(() => window.__gource!.status().commits_played)).toBe(0);
  await page.locator('.play-btn').click();
  await page.evaluate(() => window.__gource!.step(100));
  expect(await page.evaluate(() => window.__gource!.status().completed_passes)).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: 'Play again' })).toBeHidden();
  await expect(page.locator('.play-btn')).toHaveAccessibleName('Pause');
});
