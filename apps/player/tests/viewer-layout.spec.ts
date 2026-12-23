// SPDX-License-Identifier: GPL-3.0-or-later

// The viewer's floating bars on a phone held upright (cloud #327): the title bar (back button, host label such as
// LOG, repository name), the toolbar and the playback bar never cover one another, also when a large history makes
// the status line wrap and the performance overlay is open.

import { expect, test, type Locator, type Page } from '@playwright/test';
import { playing } from './mock-engine';

/** A large history: five-digit commit and file counts and dozens of users, so the status line is as long as a big
 * repository's (26,016 commits, 12,634 files, 56 users in the report). */
function largeLog(): string {
  const lines: string[] = [];
  const start = 1_500_000_000;
  for (let i = 0; i < 26_016; i++) {
    lines.push(`${start + i * 3600}|Contributor ${i % 56}|${i < 12_634 ? 'A' : 'M'}|/src/module-${i % 97}/file-${i % 12_634}.ts`);
  }
  return `${lines.join('\n')}\n`;
}
const LARGE_LOG = largeLog();

type Box = { x: number; y: number; width: number; height: number };

async function box(locator: Locator): Promise<Box> {
  const b = await locator.boundingBox();
  expect(b, `${locator} has a box`).not.toBeNull();
  return b!;
}

function overlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

async function openLarge(page: Page) {
  await page.route('**/large.log', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: LARGE_LOG }));
  await page.goto(playing('/large.log', { title: 'example-owner/a-long-repository-name' }));
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.seek')).toBeEnabled({ timeout: 20_000 });
}

/** The title bar, each toolbar button, the playback bar and the open performance overlay: no two intersect, and each
 * lies inside the viewport. */
async function expectApart(page: Page, width: number, height: number) {
  const parts: Array<[string, Box]> = [
    ['title bar', await box(page.locator('.viewer-title'))],
    ['playback bar', await box(page.locator('.playback'))],
  ];
  const tools = page.locator('.viewer-tools .icon-btn:visible');
  const count = await tools.count();
  // Record and Settings (Copy link too for a log on another origin); the rest is in the settings panel.
  expect(count).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < count; i++) parts.push([`toolbar button ${await tools.nth(i).getAttribute('aria-label')}`, await box(tools.nth(i))]);
  const debug = page.locator('.debug-overlay');
  if (await debug.isVisible()) parts.push(['performance overlay', await box(debug)]);

  for (const [name, b] of parts) {
    expect(b.x, `${name} starts inside the viewport`).toBeGreaterThanOrEqual(0);
    expect(b.y, `${name} starts inside the viewport`).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width, `${name} ends inside the viewport`).toBeLessThanOrEqual(width + 0.5);
    expect(b.y + b.height, `${name} ends inside the viewport`).toBeLessThanOrEqual(height + 0.5);
  }
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const [a, ab] = parts[i]!;
      const [b, bb] = parts[j]!;
      // The buttons sit inside one toolbar; they are checked against everything else.
      if (a.startsWith('toolbar') && b.startsWith('toolbar')) continue;
      expect(overlap(ab, bb), `${a} ${JSON.stringify(ab)} and ${b} ${JSON.stringify(bb)} overlap`).toBe(false);
    }
  }
}

for (const viewport of [
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 390, height: 844 },
]) {
  test(`at ${viewport.width}x${viewport.height}px the title bar, toolbar and playback bar stay apart`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openLarge(page);
    // Far into the history, paused: five-digit counts on both sides of the slash.
    await page.locator('.seek').fill('6000');
    await page.locator('.play-btn').click();
    await expect(page.locator('.play-btn')).toHaveAttribute('aria-label', 'Play');
    await expect(page.locator('[data-stat="commits"]')).toContainText(/\d{2},\d{3} \/ 26,016 commits/);
    await expect(page.locator('[data-stat="files"]')).toContainText(/\d{1,2},\d{3} files/);
    await expect(page.locator('.status-time')).toBeVisible();
    // With the performance overlay open, as in the report (its switch is in the settings panel).
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    // A narrow window keeps it behind "More options".
    await page.locator('#control-panel .panel-more > summary').click();
    await page.getByRole('button', { name: 'Toggle performance overlay' }).click();
    await page.getByRole('button', { name: 'Close settings' }).click();
    await expect(page.locator('.debug-overlay')).toBeVisible();
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/viewer-${viewport.width}x${viewport.height}.png` });
    await expectApart(page, viewport.width, viewport.height);
  });
}

test('a phone turned sideways and a desktop keep the title bar at the top', async ({ page }) => {
  await openLarge(page);
  await page.locator('.seek').fill('6000');
  for (const viewport of [{ width: 844, height: 390 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    const title = await box(page.locator('.viewer-title'));
    expect(title.y).toBeLessThan(40);
    await expectApart(page, viewport.width, viewport.height);
  }
});

test('the canvas keys hint stays above the playback bar where its status line wraps', async ({ page }) => {
  for (const viewport of [{ width: 667, height: 375 }, { width: 720, height: 400 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    if (viewport.width === 667) {
      await openLarge(page);
      await page.locator('.seek').fill('6000');
      await page.locator('.gource-canvas').focus();
      await expect(page.locator('.canvas-keys')).toHaveCSS('opacity', '1');
    }
    // The playback bar's height reaches --playback-height through a ResizeObserver: wait for the new layout.
    await expect.poll(async () => {
      const keys = await box(page.locator('.canvas-keys'));
      const playback = await box(page.locator('.playback'));
      return keys.y + keys.height <= playback.y;
    }).toBe(true);
  }
});
