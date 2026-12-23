// SPDX-License-Identifier: GPL-3.0-or-later

// The viewer's help (cloud #332) on the placeholder engine: the "?" button in the settings panel's head opens one page
// of cards, one per feature, each with the toolbar's icon; the dialog keeps focus, closes on Esc, its button or a click
// outside, and gives focus back. Record's card shows only where Record is offered. The toolbar keeps what a beginner
// uses: Copy link, Record and Settings.

import { expect, test, type Page } from '@playwright/test';
import { HELD_LOG_PORT } from '../playwright.config';
import { SMALL_LOG, playing } from './mock-engine';

/** A log on another origin, so Copy link is offered too: the fullest toolbar. */
const LOG = `http://127.0.0.1:${HELD_LOG_PORT}/help.log`;

async function openViewer(page: Page) {
  await page.route(LOG, (route) => route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: SMALL_LOG }));
  await page.goto(playing(LOG, { title: 'example-owner/a-long-repository-name' }));
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.seek')).toBeEnabled();
}

const cards = (page: Page) => page.getByRole('dialog', { name: 'How the viewer works' }).locator('.help-card');

/** The help's button, in the settings panel's head: the panel opens first. */
async function helpButton(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.locator('#control-panel')).toHaveClass(/is-open/);
  return page.getByRole('button', { name: 'Help' });
}

test('the help button opens one page of cards with the toolbar\'s icons; Esc closes it and gives focus back', async ({ page }) => {
  await openViewer(page);
  const button = await helpButton(page);
  await expect(button).toHaveAttribute('aria-haspopup', 'dialog');
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'How the viewer works' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(dialog).toBeFocused();

  // Sections, each a few cards of an icon, a name and one line.
  await expect(dialog.getByRole('heading', { level: 3 })).toHaveText(['Playback', 'Camera and users', 'Toolbar', 'Recording']);
  await expect(cards(page).locator('.help-name')).toHaveText([
    'Play and pause', 'Seek', 'Speed',
    'Touch', 'Mouse', 'Keyboard',
    'Copy link', 'Record', 'Settings and styles',
  ]);
  for (const c of await cards(page).all()) {
    await expect(c.locator('svg.icon')).toHaveCount(1);
    await expect(c.locator('p')).toHaveCount(1);
  }
  // The same icons as the toolbar's buttons.
  for (const [name, card] of [['Copy link to this view', 'Copy link'], ['Settings', 'Settings and styles']] as const) {
    // (The toolbar is behind the modal dialog, out of the accessibility tree.)
    const toolbar = await page.locator(`.viewer-tools [aria-label="${name}"] svg`).innerHTML();
    expect(await cards(page).filter({ hasText: card }).locator('svg').innerHTML(), card).toBe(toolbar);
  }
  await expect(cards(page).filter({ hasText: 'Touch' })).toContainText('Tap a user to follow them · drag to move · pinch to zoom');
  await expect(dialog.locator('.help-line')).toHaveCount(1);
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/help-desktop.png` });

  // Focus stays inside: Tab from the last control wraps to the first.
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();

  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();

  // Esc closes it, not the viewer's Esc too; focus goes back to the button.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
});

test('no key reaches the page behind the help: Alt+R opens no recording under it', async ({ page }) => {
  await page.route(LOG, (route) => route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: SMALL_LOG }));
  await page.goto(playing(LOG, {}, 'mock=1&mock-record=1'));
  await expect(page.locator('.record-btn')).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 });
  await (await helpButton(page)).click();
  const dialog = page.getByRole('dialog', { name: 'How the viewer works' });
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Alt+KeyR');
  await page.waitForTimeout(300);
  await expect(page.locator('.rec-backdrop')).toBeHidden();
  await expect(dialog).toBeFocused();
  // Closed, Alt+R opens Record again.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Alt+KeyR');
  await expect(page.getByRole('dialog', { name: 'Record video' })).toBeVisible();
});

test('a log from this computer has no Copy link, and so no card for it', async ({ page }) => {
  await page.route('**/same-help.log', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: SMALL_LOG }));
  await page.goto(playing('/same-help.log'));
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy link to this view' })).toBeHidden();
  await (await helpButton(page)).click();
  await expect(cards(page).locator('.help-name')).not.toContainText(['Copy link']);
  await expect(cards(page).filter({ hasText: 'Copy link' })).toHaveCount(0);
});

test('the close button and a click outside close it; the settings panel stays open behind it', async ({ page }) => {
  await openViewer(page);
  const button = await helpButton(page);
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'How the viewer works' });
  await expect(dialog).toBeVisible();
  await expect(page.locator('#control-panel')).toHaveClass(/is-open/);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();

  await button.click();
  await expect(dialog).toBeVisible();
  // A click on the dimmed page beside the dialog.
  await page.mouse.click(10, 400);
  await expect(dialog).toBeHidden();
  // A click inside does not close it, nor a drag from outside into it.
  await button.click();
  await dialog.locator('.help-card').first().click();
  await expect(dialog).toBeVisible();
  const card = (await dialog.locator('.help-card').first().boundingBox())!;
  await page.mouse.move(10, 400);
  await page.mouse.down();
  await page.mouse.move(card.x + 20, card.y + 20, { steps: 4 });
  await page.mouse.up();
  await expect(dialog).toBeVisible();
});

test('at 320 px with a mouse, the three toolbar buttons fit beside the title bar', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await openViewer(page);
  await expect(page.locator('.viewer-tools .icon-btn:visible')).toHaveCount(3);
  const title = (await page.locator('.viewer-title').boundingBox())!;
  const tools = (await page.locator('.viewer-tools').boundingBox())!;
  expect(title.x).toBeGreaterThanOrEqual(0);
  expect(title.x + title.width).toBeLessThanOrEqual(tools.x);
  expect(tools.x + tools.width).toBeLessThanOrEqual(320);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });

  test('Record\'s card and the recording line are left out where Record is not offered, and the toolbar still fits', async ({ page }) => {
    await openViewer(page);
    await expect(page.locator('.record-btn')).toBeHidden();
    // Title bar and toolbar side by side, apart and inside the window.
    const title = (await page.locator('.viewer-title').boundingBox())!;
    const tools = (await page.locator('.viewer-tools').boundingBox())!;
    expect(title.x + title.width).toBeLessThanOrEqual(tools.x);
    expect(tools.x + tools.width).toBeLessThanOrEqual(320);
    await page.getByRole('button', { name: 'Settings', exact: true }).tap();
    await page.getByRole('button', { name: 'Help' }).tap();
    const dialog = page.getByRole('dialog', { name: 'How the viewer works' });
    await expect(dialog).toBeVisible();
    await expect(cards(page).filter({ hasText: 'Record' })).toHaveCount(0);
    await expect(dialog.getByRole('heading', { name: 'Recording' })).toHaveCount(0);
    await expect(cards(page)).toHaveCount(8);
    // Inside the window, its content scrolling.
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(568 + 0.5);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/help-phone.png` });
  });
});
