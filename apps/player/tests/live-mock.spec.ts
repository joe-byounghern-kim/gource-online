// SPDX-License-Identifier: GPL-3.0-or-later

// A live event's screen (viewer#252) on the placeholder engine, polling a local live API (./live-fixture.ts) on an
// allowed origin: the Live mark in the seek bar's place, its states, the notes, the ordinary replay once the event
// ended, and the secret kept out of everything but the poll.

import { expect, test, type Page } from '@playwright/test';
import { LIVE_LOG_PORT } from '../playwright.config';
import { LIVE_KEY, startLiveFixture, type LiveFixture } from './live-fixture';
import { engineCalls, setOptionCalls } from './mock-engine';

// One fixture port: the specs take turns.
test.describe.configure({ mode: 'serial' });

const T = Math.floor(Date.now() / 1000) - 600;
let fixture: LiveFixture;

test.beforeEach(async ({ baseURL }) => {
  fixture = await startLiveFixture({ port: LIVE_LOG_PORT, origin: new URL(baseURL!).origin });
});
test.afterEach(async () => {
  await fixture.close();
});

function eventLink(title = 'Hack night'): string {
  return `/?mock=1#${new URLSearchParams({ live: fixture.url, key: LIVE_KEY, title })}`;
}

const mark = (page: Page) => page.locator('.live-mark');
/** The engine's status, or a stand-in until the engine is there. */
const status = (page: Page) => page.evaluate(() => window.__gource?.status() ?? { commits_loaded: -1, commits_played: -1, seekable: false });

test('a live event shows the Live mark instead of the seek bar, its areas, and no copyable link', async ({ page }) => {
  // A history of a few seconds: caught up in about as long.
  const t = Math.floor(Date.now() / 1000) - 8;
  fixture.push([`${t}|Ann|A|/acme:api/src/a.ts`, `${t}|Ann|A|/acme:api/src/b.ts`]);
  fixture.push([`${t}|Ann|A|/acme:web/index.html`]);
  fixture.push([`${t + 1}|Bob|A|/acme:web/.pull-requests/#7 Add login||ev=pr-opened;pr=7;pr-author=Bob;pr-created=${t};pr-state=open;pr-initial=0`]);
  await page.goto(eventLink());
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.viewer-name')).toHaveText('Hack night');
  await expect(page).toHaveTitle('Hack night · Gource player');
  await expect(mark(page)).toBeVisible();
  await expect(mark(page)).toHaveText(/Catching up|Live/);
  await expect(page.locator('.seek-wrap')).toBeHidden();
  await expect(page.locator('[data-live-note="arrival"]')).toHaveText('Times show when pushes arrived');
  await expect(page.getByRole('button', { name: 'Copy link to this view' })).toBeHidden();
  // Each repository gets its own area; the display cap is set.
  expect(await setOptionCalls(page)).toContainEqual(['repo-areas', 'true']);
  expect((await engineCalls(page, 'set_file_cap')).map((c) => c.args)).toEqual([[100000]]);
  // Three items are three commits, even where two have the same second and author.
  await expect.poll(async () => (await status(page)).commits_loaded).toBe(3);
  // A short history catches up in seconds, then follows real time.
  await expect(mark(page)).toHaveText('Live', { timeout: 15_000 });
  await expect(mark(page)).toHaveAttribute('data-tone', 'live');

  // New activity arrives while the screen is open.
  fixture.push([`${Math.floor(Date.now() / 1000)}|Cy|M|/acme:api/src/a.ts`]);
  await expect.poll(async () => (await status(page)).commits_loaded, { timeout: 10_000 }).toBe(4);
  await expect.poll(async () => (await status(page)).commits_played, { timeout: 10_000 }).toBe(4);
});

test('limit, gaps, reconnecting and the end: the notes, and an ordinary seekable replay', async ({ page }) => {
  fixture.push([`${T}|Ann|A|/acme:api/a`]);
  fixture.setPoll(1);
  await page.goto(eventLink());
  await expect(mark(page)).toBeVisible();

  fixture.setLimit(true);
  await expect(page.locator('[data-live-note="limit"]')).toHaveText('Limit reached: new activity is not shown');
  await expect(page.locator('[data-live-note="limit"]')).toHaveClass(/is-caution/);

  fixture.fail({ kind: 'status', status: 503 }, { kind: 'status', status: 503 });
  await expect(mark(page)).toHaveText('Reconnecting…', { timeout: 10_000 });
  // Neutral at first: a caution only after 30 s.
  await expect(mark(page)).toHaveAttribute('data-tone', 'neutral');
  await expect(mark(page)).not.toHaveText('Reconnecting…', { timeout: 15_000 });

  fixture.addGap();
  fixture.end();
  await expect(page.locator('[data-screen="viewer"]')).toHaveAttribute('data-live', 'ended', { timeout: 10_000 });
  await expect(mark(page)).toBeHidden();
  await expect(page.locator('.seek-wrap')).toBeVisible();
  await expect(page.locator('.seek')).toBeEnabled();
  // An ended event shows the gap note instead of the limit.
  await expect(page.locator('[data-live-note="limit"]')).toHaveCount(0);
  await expect(page.locator('[data-live-note="gaps"]')).toHaveText('Some activity may be missing');
  await expect(page.locator('[data-live-note="arrival"]')).toBeVisible();
  expect((await status(page)).seekable).toBe(true);
});

test('a new epoch drops what was shown and starts over', async ({ page }) => {
  fixture.push([`${T}|Ann|A|/acme:api/a`]);
  fixture.push([`${T + 1}|Ann|A|/acme:api/b`]);
  fixture.setPoll(1);
  await page.goto(eventLink());
  await expect.poll(async () => (await status(page)).commits_loaded).toBe(2);
  fixture.reset([[`${T + 5}|Cy|A|/acme:web/x`]]);
  await expect.poll(async () => (await status(page)).commits_loaded, { timeout: 10_000 }).toBe(1);
  expect((await engineCalls(page, 'begin_log')).length).toBeGreaterThanOrEqual(2);
});

test('an unavailable event: the start screen says so before anything played, the mark after', async ({ page }) => {
  fixture.cut();
  await page.goto(eventLink());
  await expect(page.locator('.player-banner')).toHaveText('This live event is unavailable.');
  await expect(page.locator('[data-screen="viewer"]')).toHaveCount(0);

  await fixture.close();
  fixture = await startLiveFixture({ port: LIVE_LOG_PORT, origin: new URL(page.url()).origin });
  fixture.push([`${T}|Ann|A|/acme:api/a`]);
  fixture.setPoll(1);
  await page.goto('about:blank');
  await page.goto(eventLink());
  await expect(mark(page)).toBeVisible();
  const polls = fixture.requests.length;
  fixture.cut();
  await expect(mark(page)).toHaveText('Unavailable', { timeout: 10_000 });
  await expect(page.locator('[data-live-note="unavailable"]')).toHaveText('This live event is unavailable');
  // What arrived stays, and a 404 is never retried.
  expect((await status(page)).commits_loaded).toBe(1);
  await page.waitForTimeout(2500);
  expect(fixture.requests.length).toBeLessThanOrEqual(polls + 1);
});

test('the secret goes to the live API in the body only, never into another address, storage or the title', async ({ page }) => {
  fixture.push([`${T}|Ann|A|/acme:api/a`]);
  fixture.setPoll(1);
  const seen: string[] = [];
  page.on('request', (request) => seen.push(request.url()));
  await page.goto(eventLink('Night'));
  await expect(mark(page)).toBeVisible();
  // The address keeps the event link, so a reload keeps working.
  expect(page.url()).toContain(`key=${LIVE_KEY}`);
  await page.reload();
  await expect(mark(page)).toBeVisible();
  expect(fixture.requests.every((r) => r.form === 'body' && r.known && !r.url.includes(LIVE_KEY))).toBe(true);
  expect(seen.filter((url) => url.includes(LIVE_KEY) && !url.startsWith(`${new URL(page.url()).origin}/?mock=1#`))).toEqual([]);
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, title: document.title }));
  expect(stored).not.toContain(LIVE_KEY);
  // Going back to the start screen takes the secret out of the address.
  await page.getByRole('button', { name: 'Open another log' }).click();
  expect(page.url()).not.toContain(LIVE_KEY);
  // So does opening a local file while the event plays.
  await page.goto(eventLink('Night'));
  await expect(mark(page)).toBeVisible();
  await page.locator('.player-file-input').setInputFiles({ name: 'mine.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|Me|A|/x\n') });
  await expect(mark(page)).toBeHidden();
  expect(page.url()).not.toContain(LIVE_KEY);
});
