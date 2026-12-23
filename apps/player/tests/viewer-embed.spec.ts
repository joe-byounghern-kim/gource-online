// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, test, type Page } from '@playwright/test';
import { playing, SMALL_LOG } from './mock-engine';

async function embed(page: Page, width: number, height: number) {
  await page.route('**/small.log', route => route.fulfill({ contentType: 'text/plain', body: SMALL_LOG }));
  const src = playing('/small.log', {}, 'mock=1&fixed-dt=1');
  await page.route('**/host', route => route.fulfill({
    contentType: 'text/html',
    body: `<style>body{margin:0}iframe{border:0}</style><iframe width="${width}" height="${height}" src="${src}"></iframe>`,
  }));
  await page.goto('/host');
  const frame = page.frames()[1]!;
  await expect(frame.locator('.seek')).toBeEnabled();
  return frame;
}

test.describe('short touch embeds', () => {
  test.use({ hasTouch: true, reducedMotion: 'reduce' });

  for (const [width, height] of [[320, 272], [320, 336], [390, 397], [390, 448]] as const) {
    test(`${width}×${height} keeps the scene clear with a focused seek bar`, async ({ page }) => {
      const frame = await embed(page, width, height);
      const seek = frame.getByRole('slider', { name: 'Position in history' });
      const speed = frame.getByRole('combobox', { name: 'Speed' });
      const play = frame.getByRole('button', { name: 'Play', exact: true });
      const back = frame.getByRole('button', { name: 'Open another log' });
      const settings = frame.getByRole('button', { name: 'Settings', exact: true });
      await play.press('Tab');
      await expect(seek).toBeFocused();
      await seek.fill('500');
      await expect(seek).toHaveAttribute('aria-valuetext', / of /);
      await expect(frame.locator('.status-time')).toBeVisible();
      await expect(frame.locator('.viewer-name')).toBeVisible();
      // Clear's legend ends at y=98, leaving at least 74px even in the shortest frame.
      await expect.poll(() => frame.locator('.viewer-top').evaluate(el => el.getBoundingClientRect().top))
        .toBeGreaterThanOrEqual(height - 100);
      for (const control of [back, settings, play, seek, speed]) {
        const box = (await control.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(box.y + box.height).toBeLessThanOrEqual(height);
      }
      const ring = await seek.evaluate(el => {
        const style = getComputedStyle(el);
        const inset = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        const box = el.getBoundingClientRect();
        const time = document.querySelector('.status-time')!.getBoundingClientRect();
        return {
          visible: el.matches(':focus-visible') && style.outlineStyle !== 'none',
          clear: time.bottom <= box.top - inset || time.top >= box.bottom + inset,
          bottom: box.bottom + inset,
        };
      });
      expect(ring.visible).toBe(true);
      expect(ring.clear).toBe(true);
      expect(ring.bottom).toBeLessThanOrEqual(height);
      await expect(speed).toHaveCSS('padding-right', '28px');
    });
  }

  test('controls remain usable through resize, replay and Back', async ({ page }) => {
    const frame = await embed(page, 320, 272);
    const seek = frame.locator('.seek');
    const speed = frame.getByRole('combobox', { name: 'Speed' });
    const play = frame.locator('.play-btn');
    await seek.press('ArrowRight');
    await expect(seek).toHaveAttribute('aria-valuetext', '0:05 of 0:35');
    for (const height of [568, 272]) {
      await page.locator('iframe').evaluate((el, h) => el.setAttribute('height', String(h)), height);
      await expect(frame.locator(height === 568 ? '.playback .status-time' : '.viewer-top .status-time')).toBeVisible();
      await expect(seek).toBeFocused();
      await expect(frame.locator('.status-time')).toHaveCount(1);
    }
    await speed.selectOption('fast');
    await expect(speed).toHaveValue('fast');
    const settings = frame.getByRole('button', { name: 'Settings', exact: true });
    await settings.tap();
    await expect(frame.getByRole('heading', { name: 'Settings' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(settings).toBeFocused();
    await expect(frame.locator('#control-panel')).toBeHidden();
    await play.tap();
    await expect(play).toHaveAccessibleName('Pause');
    await play.tap();
    await expect(play).toHaveAccessibleName('Play');
    await play.press('Space');
    await frame.evaluate(() => window.__gource!.step(100));
    const again = frame.getByRole('button', { name: 'Play again' });
    await expect(again).toBeVisible();
    await expect(frame.getByText('Replay ended')).toBeVisible();
    await again.press('Enter');
    await expect(play).toBeFocused();
    await expect(play).toHaveAccessibleName('Pause');
    await frame.getByRole('button', { name: 'Open another log' }).tap();
    await expect(frame.locator('.start-open')).toBeFocused();
  });
});
