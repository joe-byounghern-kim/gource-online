// SPDX-License-Identifier: GPL-3.0-or-later

// Background images on the placeholder engine (viewer#232): the panel section
// that chooses and removes them. Images stay in this browser: no link names one.

import { expect, test, type Page } from '@playwright/test';
import { engineCalls, playing } from './mock-engine';

const AREAS_LOG = [
  '1230000000|Alice|A|/o:a/src/main.rs',
  '1230000000|Alice|A|/o:a/README.md',
  '1230086400|Bob|A|/o:b/index.ts',
  '1230172800|Carol|M|/o:a/src/main.rs',
  '',
].join('\n');

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

const link = (page: Page) => new URLSearchParams(new URL(page.url()).hash.slice(1));

async function backgroundCalls(page: Page): Promise<string[]> {
  return (await engineCalls(page, 'set_background_image')).map((c) => c.args[0] as string);
}

async function open(page: Page, extra: Record<string, string>) {
  await page.route('**/areas.log', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: AREAS_LOG }));
  const path = playing('/areas.log', { 'repo-areas': 'true' });
  const fragment = new URLSearchParams(path.slice(path.indexOf('#') + 1));
  for (const [k, v] of Object.entries(extra)) fragment.set(k, v);
  await page.goto(`${path.slice(0, path.indexOf('#'))}#${fragment}`);
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.seek')).toBeEnabled();
}

async function openSection(page: Page) {
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.locator('.panel-more > summary').click();
  const section = page.locator('#control-panel [data-section="backgrounds"]');
  await section.locator('> summary').click();
  return section;
}

test('an image chosen in the panel is shown, kept out of the link, and removed', async ({ page }) => {
  await open(page, {});
  const section = await openSection(page);
  await expect(section.locator('.bg-row[data-key=""]')).toBeVisible();
  await expect(section.locator('.bg-row[data-key="o:a"]')).toBeVisible();
  await expect(section.locator('.bg-row[data-key="o:b"]')).toBeVisible();
  await expect(section.locator('.bg-row[data-key="o:a"] .bg-remove')).toBeDisabled();

  const row = section.locator('.bg-row[data-key="o:a"]');
  await row.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG });
  await expect(row.locator('.bg-status')).toHaveText('Your image');
  await expect.poll(() => backgroundCalls(page)).toEqual(['o:a']);
  expect([...link(page).keys()].filter((k) => k.startsWith('bg'))).toEqual([]);

  await row.locator('.bg-remove').click();
  expect((await engineCalls(page, 'clear_background_image')).map((c) => c.args[0])).toEqual(['o:a']);
  await expect(row.locator('.bg-status')).toHaveText('');
  await expect(row.locator('.bg-remove')).toBeDisabled();
});

test('a file that is not a PNG, JPEG or WebP image is refused with a note', async ({ page }) => {
  await open(page, {});
  const section = await openSection(page);
  const row = section.locator('.bg-row[data-key=""]');
  await row.locator('input[type=file]').setInputFiles({
    name: 'x.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  await expect(row.locator('.bg-status')).toHaveText('Choose a PNG, JPEG or WebP image.');
  expect(await backgroundCalls(page)).toEqual([]);
  await row.locator('input[type=file]').setInputFiles({ name: 'v.png', mimeType: 'image/png', buffer: PNG });
  await expect(row.locator('.bg-status')).toHaveText('Your image');
});

test('a link naming a background image is not a player link', async ({ page }) => {
  let fetched = 0;
  await page.route('**/bg/*.png', (route) => {
    fetched++;
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
  await page.route('**/areas.log', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: AREAS_LOG }));
  const path = playing('/areas.log', { 'repo-areas': 'true' });
  await page.goto(`${path}&bg=${encodeURIComponent('/bg/view.png')}`);
  await expect(page.getByText('This player link is not valid', { exact: false })).toBeVisible();
  expect(fetched).toBe(0);
});

test('without repo-areas the section offers the whole view only', async ({ page }) => {
  await page.route('**/areas.log', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: AREAS_LOG }));
  await page.goto(playing('/areas.log'));
  await expect(page.locator('.seek')).toBeEnabled();
  const section = await openSection(page);
  await expect(section.locator('.bg-row')).toHaveCount(1);
  await expect(section.locator('.bg-areas-note')).toBeVisible();
});

/** Holds every image decode from now on until `releaseDecode(page, i)` lets the `i`-th one finish. */
async function holdDecodes(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __held: Array<(fail: boolean) => void>; createImageBitmap: typeof createImageBitmap };
    const decode = w.createImageBitmap.bind(window);
    w.__held = [];
    w.createImageBitmap = ((...args: Parameters<typeof createImageBitmap>) =>
      new Promise<ImageBitmap>((resolve, reject) => {
        w.__held.push((fail) => (fail ? reject(new Error('held decode failed')) : void decode(...args).then(resolve, reject)));
      })) as typeof createImageBitmap;
  });
}

/** Lets the `i`-th held decode finish, or fail. */
async function releaseDecode(page: Page, i: number, fail = false) {
  await page.evaluate(([i, fail]) => (window as unknown as { __held: Array<(fail: boolean) => void> }).__held[i as number]!(fail as boolean), [i, fail] as const);
}

const heldDecodes = (page: Page) => page.evaluate(() => (window as unknown as { __held: unknown[] }).__held.length);

test('Remove during a decode keeps the image away', async ({ page }) => {
  await open(page, {});
  const section = await openSection(page);
  const row = section.locator('.bg-row[data-key=""]');
  await row.locator('input[type=file]').setInputFiles({ name: 'v.png', mimeType: 'image/png', buffer: PNG });
  await expect(row.locator('.bg-status')).toHaveText('Your image');

  await holdDecodes(page);
  await row.locator('input[type=file]').setInputFiles({ name: 'w.png', mimeType: 'image/png', buffer: PNG });
  await expect.poll(() => heldDecodes(page)).toBe(1);
  await row.locator('.bg-remove').click();
  await releaseDecode(page, 0);
  await page.waitForTimeout(500);
  await expect(row.locator('.bg-status')).toHaveText('');
  await expect(row.locator('.bg-remove')).toBeDisabled();
  expect(await backgroundCalls(page)).toEqual(['']);
  expect((await engineCalls(page, 'clear_background_image')).map((c) => c.args[0])).toEqual(['']);
});

test('of two images chosen in a row, the second stays when the first decodes last', async ({ page }) => {
  await open(page, {});
  const section = await openSection(page);
  const row = section.locator('.bg-row[data-key="o:a"]');
  await holdDecodes(page);
  await row.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG });
  await expect.poll(() => heldDecodes(page)).toBe(1);
  await row.locator('input[type=file]').setInputFiles({ name: 'b.png', mimeType: 'image/png', buffer: PNG });
  await expect.poll(() => heldDecodes(page)).toBe(2);
  await releaseDecode(page, 1);
  await expect(row.locator('.bg-status')).toHaveText('Your image');
  await expect.poll(() => backgroundCalls(page)).toEqual(['o:a']);
  await releaseDecode(page, 0);
  await page.waitForTimeout(500);
  expect(await backgroundCalls(page)).toEqual(['o:a']);
  await expect(row.locator('.bg-status')).toHaveText('Your image');
});

test('a failed choice leaves the image shown before it', async ({ page }) => {
  await open(page, {});
  const section = await openSection(page);
  const row = section.locator('.bg-row[data-key="o:a"]');
  await row.locator('input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PNG });
  await expect(row.locator('.bg-status')).toHaveText('Your image');
  await holdDecodes(page);
  await row.locator('input[type=file]').setInputFiles({ name: 'b.png', mimeType: 'image/png', buffer: PNG });
  await expect.poll(() => heldDecodes(page)).toBe(1);
  await releaseDecode(page, 0, true);
  await expect(row.locator('.bg-status')).toHaveText('The image could not be read.');
  expect(await backgroundCalls(page)).toEqual(['o:a']);
  await expect(row.locator('.bg-remove')).toBeEnabled();
});
