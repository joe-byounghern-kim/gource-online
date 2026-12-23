// SPDX-License-Identifier: GPL-3.0-or-later

// The viewer's hierarchy (2026-12-18): Play leads, the toolbar keeps Copy link, Record and Settings, everything else is
// behind Settings and reachable by keyboard; a finger gets 44 px targets; the status line keeps one line on a phone;
// the touch hint gets out of the way while the keyboard hint stays as long as the canvas has keyboard focus.

import { expect, test, type Page } from '@playwright/test';
import { SMALL_LOG, playing } from './mock-engine';

const LONG = 'example-organization/a-long-project-name';

async function openViewer(page: Page, options: Record<string, string> = {}) {
  await page.route('**/ia.log', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: SMALL_LOG }));
  // The title is the fragment's own `title`, not an option.
  await page.goto(playing('/ia.log', options).replace('#', `#title=${encodeURIComponent(LONG)}&`));
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.seek')).toBeEnabled();
}

async function size(page: Page, selector: string) {
  const box = await page.locator(selector).first().boundingBox();
  expect(box, `${selector} has a box`).not.toBeNull();
  return box!;
}

test('the keyboard reaches Help and the panel from Settings, and Esc in the panel goes back to Settings', async ({ page }) => {
  await openViewer(page);
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await settings.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#control-panel')).toHaveClass(/is-open/);
  await expect(page.locator('#control-panel h2')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Help' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#control-panel')).not.toHaveClass(/is-open/);
  await expect(settings).toBeFocused();
});

test('the help button in the panel head has a quick tooltip', async ({ page }) => {
  await openViewer(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  // The panel slides in: hover once it is in place, as a person would.
  const panel = page.locator('#control-panel');
  await expect.poll(async () => (await panel.boundingBox())!.x).toBe(1280 - 360);
  // "Quick" is measured in the page, from the pointer reaching the button to the tip showing, so a slow test runner's
  // round trips do not count against it.
  await page.evaluate(() => {
    const help = document.querySelector('.help-btn')!;
    const tip = document.querySelector<HTMLElement>('.ui-tip:not(.ui-tip-status)')!;
    const times = { over: 0, shown: 0 };
    Object.assign(window, { __helpTip: times });
    help.addEventListener('pointerover', () => (times.over ||= performance.now()));
    new MutationObserver(() => {
      if (!tip.hidden && tip.textContent === 'Help') times.shown ||= performance.now();
    }).observe(tip, { attributes: true, childList: true, characterData: true, subtree: true });
  });
  await page.getByRole('button', { name: 'Help' }).hover();
  await expect(page.locator('.ui-tip:not(.ui-tip-status)')).toHaveText('Help');
  const { over, shown } = await page.evaluate(() => (window as unknown as { __helpTip: { over: number; shown: number } }).__helpTip);
  expect(over).toBeGreaterThan(0);
  // The tooltips' 150 ms rest (ui/tooltip.ts), well before the browser's own (about a second).
  expect(shown - over).toBeLessThan(600);
});

test('the keyboard hint never fades while the canvas has keyboard focus', async ({ page }) => {
  await openViewer(page);
  await page.locator('.gource-canvas').focus();
  await expect(page.locator('.canvas-keys')).toHaveCSS('opacity', '1');
  // The touch hint's time is up: a keyboard and mouse keep their hint.
  await page.locator('[data-screen="viewer"]').evaluate((el) => el.setAttribute('data-hint', 'done'));
  await page.waitForTimeout(300);
  await expect(page.locator('.canvas-keys')).toHaveCSS('opacity', '1');
});

test('the status line: no date while the visualisation shows it, files and users on a wide window only', async ({ page }) => {
  await openViewer(page);
  await expect(page.locator('.status-date')).toBeHidden();
  await expect(page.locator('[data-stat="files"]')).toBeVisible();
  await expect(page.locator('[data-stat="users"]')).toBeVisible();
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(page.locator('[data-stat="files"]')).toBeHidden();
  await expect(page.locator('[data-stat="users"]')).toBeHidden();
  await expect(page.locator('[data-stat="commits"]')).toBeVisible();
});

test('the status line shows the date when the visualisation hides it', async ({ page }) => {
  await openViewer(page, { hide: 'date' });
  await expect(page.locator('.status-date')).toBeVisible();
});

test('Record says its name in words on a wide window, the icon alone on a narrow one', async ({ page }) => {
  await openViewer(page);
  const record = page.locator('.record-btn');
  await expect(record).toHaveAccessibleName('Record video');
  await expect(record.locator('.record-btn-label')).toBeVisible();
  await expect(record.locator('.record-btn-label')).toHaveText('Record');
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(record.locator('.record-btn-label')).toBeHidden();
});

test('a wide window opens on Style and puts manual colours inside More options', async ({ page }) => {
  await openViewer(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const more = page.locator('#control-panel .panel-more > summary');
  await expect(page.locator('.panel-style')).toBeVisible();
  await expect(page.locator('[data-option="background-colour"]')).toBeHidden();
  await more.press('Enter');
  await expect(page.locator('#control-panel .panel-section[open]')).toHaveCount(2);
  await expect(page.locator('[data-option="background-colour"]')).toBeVisible();
  await expect(page.locator('.screen-viewer')).toHaveCSS('background-color', 'rgb(11, 12, 14)');
  await expect(page.locator('.play-btn')).toHaveCSS('background-color', 'rgb(46, 230, 224)');
});

test('a disabled Record says why in a neutral note, long enough to read', async ({ page }) => {
  // The placeholder engine alone cannot record.
  await openViewer(page);
  const record = page.locator('.record-btn');
  await expect(record).toHaveAttribute('aria-disabled', 'true');
  const box = (await record.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const note = page.getByRole('status').filter({ hasText: 'needs the real engine' });
  await expect(note).toHaveClass(/is-info/);
  await expect(note).not.toHaveCSS('color', 'rgb(98, 210, 111)');
  await page.waitForTimeout(3000);
  await expect(note).toHaveClass(/is-shown/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
  test.describe(`on a ${viewport.width} px phone`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test('every control is a 44 px target, Back too beside a long name', async ({ page }) => {
      await openViewer(page);
      for (const selector of ['.viewer-title > .icon-btn', '.viewer-tools [aria-label="Settings"]', '.play-btn']) {
        const box = await size(page, selector);
        expect(box.width, `${selector} width`).toBeGreaterThanOrEqual(44);
        expect(box.height, `${selector} height`).toBeGreaterThanOrEqual(44);
      }
      expect((await size(page, 'select.speed')).height).toBeGreaterThanOrEqual(44);
      expect((await size(page, '.seek')).height).toBeGreaterThanOrEqual(44);
      // The long name gives way, not the buttons.
      await expect(page.locator('.viewer-name')).toHaveText(LONG);
      // No Record on a phone (REC-86).
      await expect(page.locator('.record-btn')).toBeHidden();
    });

    test('the settings sheet shows the style alone, the rest behind "More options"; the touch hint goes after a few seconds', async ({ page }) => {
      await openViewer(page);
      await expect(page.locator('[data-screen="viewer"]')).toHaveAttribute('data-hint', 'done', { timeout: 8000 });
      await expect(page.locator('.canvas-keys')).toHaveCSS('opacity', '0');
      await page.getByRole('button', { name: 'Settings', exact: true }).tap();
      const panel = page.locator('#control-panel');
      await expect(panel).toHaveClass(/is-open/);
      await expect(panel.locator('[data-control="style"]')).toBeVisible();
      await expect(panel.locator('details[open]')).toHaveCount(0);
      await expect(panel.locator('.panel-section > summary').first()).toBeHidden();
      await expect(panel.getByRole('button', { name: 'Toggle performance overlay' })).toBeHidden();
      const more = panel.locator('.panel-more > summary');
      await expect(more).toHaveText('More options');
      expect((await more.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await more.tap();
      // Behind it, Gource's sections, folded, and the performance overlay.
      await expect(panel.getByRole('button', { name: 'Toggle performance overlay' })).toBeVisible();
      await expect(panel.locator('.panel-section[open]')).toHaveCount(0);
      const summaries = panel.locator('.panel-section > summary');
      for (const summary of await summaries.all()) expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    });

    test('the start screen\'s buttons and links are 44 px targets', async ({ page }) => {
      await page.goto('/?mock=1');
      const start = page.locator('.player-empty');
      await expect(start).toBeVisible();
      await start.getByText('No log file yet?').click();
      await start.getByText('About Gource and this player').click();
      for (const selector of ['.start-open', '.start-site-link', '.start-copy', '.start-star', '.start-link', '.player-licence a']) {
        const all = start.locator(selector);
        expect(await all.count(), selector).toBeGreaterThan(0);
        for (const el of await all.all()) expect((await el.boundingBox())!.height, selector).toBeGreaterThanOrEqual(44);
      }
    });
  });
}
