// SPDX-License-Identifier: GPL-3.0-or-later

// The viewer's quick feedback (cloud #334) on the placeholder engine: tooltips that show in 150 ms instead of the
// browser's own, "Link copied" after Copy link, and on a touch screen a hint about fingers instead of Tab and Esc.

import { expect, test, type Page } from '@playwright/test';
import { HELD_LOG_PORT } from '../playwright.config';
import { SMALL_LOG, playing } from './mock-engine';

/** A log on another origin the player may read: a log on its own origin (the CLI's) has no link to copy. */
const LOG = `http://127.0.0.1:${HELD_LOG_PORT}/tips.log`;

async function openViewer(page: Page) {
  await page.route(LOG, (route) => route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: SMALL_LOG }));
  await page.goto(playing(LOG, { title: 'Tips', 'auto-skip-seconds': '30' }));
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.seek')).toBeEnabled();
}

const tip = (page: Page) => page.locator('.ui-tip:not(.ui-tip-status)');

test('every icon button in the toolbar and the playback bar has a quick tooltip, and no slow browser one', async ({ page }) => {
  await openViewer(page);
  // No `title` is left in the bars: the browser's tooltip would show a second later on top.
  expect(await page.locator('.viewer-top [title], .playback [title]').count()).toBe(0);

  for (const [name, text] of [
    ['Settings', 'Settings'],
    ['Open another log', 'Open another log'],
    ['Copy link to this view', 'Copy link'],
    ['Record video', /^(Record video \(Alt\+R\)|Recording needs the real engine)/],
    ['Pause', 'Pause'],
  ] as const) {
    const button = page.getByRole('button', { name, exact: true });
    await button.hover();
    // Within a few frames of the 150 ms delay, well before the browser's own (about a second).
    await expect(tip(page)).toBeVisible({ timeout: 600 });
    await expect(tip(page)).toHaveText(text);
    // Beside the button, inside the window.
    const t = (await tip(page).boundingBox())!;
    const b = (await button.boundingBox())!;
    expect(Math.abs(t.x + t.width / 2 - (b.x + b.width / 2)) < t.width / 2 + b.width).toBe(true);
    expect(t.x).toBeGreaterThanOrEqual(0);
    expect(t.x + t.width).toBeLessThanOrEqual(1280);
    await page.mouse.move(640, 400);
    await expect(tip(page)).toBeHidden();
  }

  // The speed menu's tip; an enabled seek bar has the position tip instead.
  await page.locator('select.speed').hover();
  await expect(tip(page)).toHaveText('Speed');
  await page.locator('.seek').hover();
  await expect(tip(page)).toBeHidden();

  // The keyboard shows it at once on focus; Esc hides it.
  await page.getByRole('button', { name: 'Settings' }).focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Settings' })).toBeFocused();
  await expect(tip(page)).toHaveText('Settings');
  await page.keyboard.press('Escape');
  await expect(tip(page)).toBeHidden();
});

test('no tooltip covers "Link copied", nor comes back over the button just pressed', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => ({ writeText: async () => {} }) });
  });
  await openViewer(page);
  const button = page.getByRole('button', { name: 'Copy link to this view' });
  await button.click();
  await expect(page.getByRole('status').filter({ hasText: 'Link copied' })).toBeVisible();
  // Away and back while it shows: still no tip under it.
  await page.mouse.move(640, 400);
  await button.hover();
  await page.waitForTimeout(400);
  await expect(tip(page)).toBeHidden();
  await page.locator('.play-btn').click();
  await page.waitForTimeout(600);
  await expect(tip(page)).toBeHidden();
});

test('a reason in a tooltip stays the control\'s accessible description', async ({ page }) => {
  await openViewer(page);
  // The placeholder engine cannot record: the Record button says why, to the eye and to a screen reader.
  const record = page.locator('.record-btn');
  await expect(record).toHaveAttribute('data-tip', /needs the real engine/);
  await expect(record).not.toHaveAttribute('title', /./);
  await expect(record).toHaveAccessibleDescription(/needs the real engine/);
  // Copy link's tip says no more than its name.
  await expect(page.getByRole('button', { name: 'Copy link to this view' })).toHaveAccessibleDescription('');
});

test('Copy link says "Link copied" where the button is, and announces it', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => ({ writeText: async () => {} }) });
  });
  await openViewer(page);
  const button = page.getByRole('button', { name: 'Copy link to this view' });
  await button.click();
  const status = page.getByRole('status').filter({ hasText: 'Link copied' });
  await expect(status).toBeVisible();
  await expect(status).toHaveCSS('opacity', '1');
  await expect(button).toHaveClass(/is-done/);
  const s = (await status.boundingBox())!;
  const b = (await button.boundingBox())!;
  // Just below the toolbar button.
  expect(s.y).toBeGreaterThan(b.y + b.height - 1);
  expect(s.y).toBeLessThan(b.y + b.height + 30);
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/copied.png`, clip: { x: 640, y: 0, width: 640, height: 120 } });
  // It goes after a moment, and the button turns back.
  await expect(page.getByRole('status').filter({ hasText: 'Link copied' })).toHaveCount(0, { timeout: 4000 });
  await expect(button).not.toHaveClass(/is-done/);
});

test.describe('on a touch screen', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the canvas hint says what a finger does, not Tab and Esc', async ({ page }) => {
    await openViewer(page);
    const hint = page.locator('#canvas-keys');
    await expect(hint.locator('.canvas-keys-touch')).toBeVisible();
    await expect(hint.locator('.canvas-keys-touch')).toHaveText('Tap a user to follow them · drag to move · pinch to zoom');
    await expect(hint.locator('.canvas-keys-keyboard')).toBeHidden();
    await expect(hint.locator('kbd')).toHaveCount(3);
    for (const kbd of await hint.locator('kbd').all()) await expect(kbd).toBeHidden();
    await expect(page.locator('.gource-canvas')).toHaveAccessibleDescription('Tap a user to follow them · drag to move · pinch to zoom');
    if (process.env.E2E_SHOTS) {
      await page.locator('.gource-canvas').focus();
      await page.screenshot({ path: `${process.env.E2E_SHOTS}/touch-hint.png` });
    }
    // A tap shows no tooltip.
    await page.getByRole('button', { name: 'Settings', exact: true }).tap();
    await page.waitForTimeout(300);
    await expect(tip(page)).toBeHidden();
  });
});

test('with a mouse and keyboard the canvas hint names the keys', async ({ page }) => {
  await openViewer(page);
  const hint = page.locator('#canvas-keys');
  await expect(hint.locator('.canvas-keys-keyboard')).toBeVisible();
  await expect(hint.locator('.canvas-keys-touch')).toBeHidden();
  await expect(page.locator('.gource-canvas')).toHaveAccessibleDescription('Tab next user · Esc or Shift+Tab leave the visualisation');
});
