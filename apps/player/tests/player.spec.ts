// SPDX-License-Identifier: GPL-3.0-or-later

// The built player on real HTTP origins (./servers.ts): the CSP, CORS and
// cross-origin postMessage are the browser's own. The placeholder engine
// (?mock=1, test builds only) keeps it fast; player-real.spec.ts runs the engine.

import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { gitLines, watchLines } from '@gource-online/protocol';
import { embed, expectState, fragment, got, gotAllTypes, gotEvents, gotTypes, handOver, mockCalls, openPlayer, startOrigins, type Origins, type Part, type Request } from './servers';

let o: Origins;
let requests: Request[];
let stop: () => Promise<void>;
let releaseAvatars: () => void;
let closedEarly: string[];
let dropLogs: (complete: boolean) => void;
test.beforeAll(async () => ({ origins: o, requests, releaseAvatars, closedEarly, dropLogs, stop } = await startOrigins()));
test.afterAll(async () => stop());

const reads = (path: string) => requests.filter((r) => r.path === path);

/**
 * Installs the fake clock and stops it: no timer fires unless the spec runs the clock. A start that needs no time
 * (no 1 s notice, no 4 s limit) then shows as `playing` however loaded the machine is, and one that needs time never
 * comes. (An installed clock that is not paused runs at the real pace.)
 */
async function stopClock(context: import('@playwright/test').BrowserContext): Promise<void> {
  await context.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await context.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
}

test.describe('standalone, by URL', () => {
  test('plays a public log with its title and options; the fetch sends no cookie and no referrer', async ({ page, context }) => {
    await context.addCookies([{ name: 'session', value: 'secret', domain: '127.0.0.1', path: '/' }]);
    // The same-origin read shows `credentials: 'omit'` (the default would send the cookie). `keep-referrer` drops the
    // page's Referrer-Policy header, so only the fetch's own `referrerPolicy` keeps the referrer out.
    for (const src of [`${o.logs}/url-a.log`, '/same-url.log']) {
      await page.goto(`${o.player}/?mock=1&keep-referrer=1${fragment({ src, title: 'Example repo', 'o.seconds-per-day': '2' })}`);
      await expectState(page, 'playing');
      await expect(page.locator('.viewer-name')).toHaveText('Example repo');
      await expect(page).toHaveTitle('Example repo · Gource player');
      await expect(page.locator('[data-stat="commits"]')).toContainText('/ 3 commits');
      expect(await mockCalls(page)).toContain('set_option(seconds-per-day,2)');
      await page.goto('about:blank');
    }
    const fetched = [...reads('logs:/url-a.log'), ...reads('player:/same-url.log')];
    expect(fetched).toHaveLength(2);
    for (const read of fetched) expect(read).toMatchObject({ cookie: undefined, referer: undefined });
  });

  test('a new fragment on the same page plays that log; a bad one does not stop the one playing', async ({ page }) => {
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/hash-1.log`, title: 'First' })}`);
    await expectState(page, 'playing');
    await page.evaluate((hash) => { window.location.hash = hash; }, fragment({ src: `${o.logs}/hash-2.log`, title: 'Second' }));
    await expect(page.locator('.viewer-name')).toHaveText('Second');
    await expect.poll(() => reads('logs:/hash-2.log').length).toBe(1);
    await page.evaluate(() => { window.location.hash = '#nonsense=1'; });
    await expect(page.locator('.viewer-banner')).toContainText('This player link is not valid');
    await expectState(page, 'playing');
    // The address goes back to the log that plays, so a reload or a copied link still works.
    expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('src')).toBe(`${o.logs}/hash-2.log`);
    await expect(page.locator('gource-viewer')).toHaveCount(1);
  });

  test('refuses a source that is not allowed, and any other key, before fetching anything', async ({ page }) => {
    const bads: Array<Record<string, string>> = [
      { src: `${o.hostile}/blocked.log` },
      { src: `${o.logs}/refused.log`, extra: '1' },
      { src: `${o.logs}/refused.log`, 'o.Bad': '1' },
      { title: 'no src' },
    ];
    for (const bad of bads) {
      await page.goto(`${o.player}/?mock=1${fragment(bad)}`);
      await expect(page.locator('.player-banner')).toContainText('This player link is not valid');
      await expectState(page, 'failed');
      await page.goto('about:blank');
    }
    expect(reads('hostile:/blocked.log')).toHaveLength(0);
    expect(reads('logs:/refused.log')).toHaveLength(0);
  });

  test('a log that cannot be fetched leaves no player controls, and offers a local file', async ({ page }) => {
    // The redirect goes to an allowed source with CORS, so only `redirect: 'error'` refuses it.
    for (const src of [`${o.logs}/redirect-1.log`, `${o.logs}/no-cors.log`]) {
      await page.goto(`${o.player}/?mock=1${fragment({ src })}`);
      await expect(page.locator('.player-banner')).toContainText('Could not download the log');
      await expectState(page, 'failed');
      await expect(page.locator('main[data-screen="viewer"]')).toHaveCount(0);
      await expect(page.locator('.player-status')).toHaveText('');
      await expect(page.locator('.player-empty')).toBeVisible();
      await expect(page.locator('gource-viewer')).toHaveCount(0);
      await page.goto('about:blank');
    }
    expect(reads('logs:/redirect-1.log')).toHaveLength(1);
    expect(reads('logs:/redirected-1.log')).toHaveLength(0);
  });
});

test.describe('by postMessage', () => {
  test('embedded: an allowed page hands over a log and gets ready, then ack; focus stays on the page', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    await embed(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    expect((await got(page))[0]).toMatchObject({ origin: o.player, fromPlayer: true });
    const frame = page.frameLocator('iframe.player');
    await expect(frame.locator('main.player')).toHaveAttribute('data-state', 'waiting');
    // While it waits, the start screen stays hidden (the log is on its way), but the person can still open a local file.
    await expect(frame.locator('.player-empty')).toBeHidden();
    await expect(frame.locator('.player-bar .player-open')).toBeVisible();
    await handOver(page, o.player);
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'ack']);
    await expect(frame.locator('main.player')).toHaveAttribute('data-state', 'playing');
    await expect(frame.locator('.viewer-name')).toHaveText('Handed over');
    await expect(frame.locator('[data-stat="commits"]')).toContainText('/ 3 commits');
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
  });

  test('a cached Back cannot show a handed-over replay or finish a pending transfer', async ({ page }) => {
    for (const complete of [true, false]) {
      await page.goto(`${o.sender}/page.html`);
      await embed(page, `${o.player}/?mock=1`);
      await expect.poll(() => gotTypes(page)).toEqual(['ready']);
      const frame = page.frames().find(f => f.url().startsWith(o.player))!;
      if (complete) {
        await handOver(page, o.player);
        await expect(frame.locator('.viewer-name')).toHaveText('Handed over');
      } else {
        await handOver(page, o.player, { parts: ['begin'] });
      }
      await frame.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      if (!complete) {
        await expect.poll(() => gotTypes(page)).toEqual(['ready', 'error:cancelled']);
        await handOver(page, o.player, { parts: ['chunk', 'end'] });
      }
      await expect(frame.locator('main.player')).toHaveAttribute('data-state', 'idle');
      await expect(frame.locator('.screen-viewer')).toHaveCount(0);
      expect(await frame.evaluate(() => window.__gource === undefined)).toBe(true);
      await expect(frame.locator('body')).not.toContainText('Handed over');
    }
  });

  test('new window: the page that opened the player, under the hosted sender\'s COOP, hands over a log', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player);
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'ack']);
    await expectState(opened, 'playing');
    expect(await mockCalls(opened)).toContain('set_option(seconds-per-day,3)');
  });

  test('a handed-over log leaves no trace: its name is not in the tab title, the opener is cut, its settings stay out of storage', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    expect(await opened.evaluate(() => window.opener !== null)).toBe(true);
    await handOver(page, o.player);
    await expectState(opened, 'playing');
    await expect(opened.locator('.viewer-name')).toHaveText('Handed over');
    await expect(opened).toHaveTitle('Gource player');
    expect(await opened.evaluate(() => window.opener)).toBeNull();

    // A setting changed now works for this log and is gone from storage, also after it.
    await opened.getByRole('button', { name: 'Settings' }).click();
    await opened.locator('.panel-more > summary').click();
    await opened.locator('#control-panel [data-section="style"] > summary').click();
    await opened.locator('#opt-user-style-preset').selectOption('glowing-hats');
    await expect.poll(() => mockCalls(opened)).toContainEqual(expect.stringContaining('set_option(user-style,assisted'));
    expect(await opened.evaluate(() => localStorage.getItem('gource.ai-options.v1'))).toBeNull();
  });

  test('a log by URL keeps its name in the tab title and its settings in storage', async ({ page }) => {
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/stored.log`, title: 'Public repo' })}`);
    await expectState(page, 'playing');
    await expect(page).toHaveTitle('Public repo · Gource player');
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.locator('.panel-more > summary').click();
    await page.locator('#control-panel [data-section="style"] > summary').click();
    await page.locator('#opt-user-style-preset').selectOption('glowing-hats');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('gource.ai-options.v1'))).toContain('assisted');
  });

  test('only the window that opened the player counts: a frame of the same page is ignored', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    // Same origin, a valid handoff, the right target window, but not the opener as event.source.
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.className = 'child';
      frame.src = '/plain.html';
      document.body.append(frame);
      return new Promise((done) => frame.addEventListener('load', done));
    });
    await page.evaluate(({ log, origin }) => {
      const child = document.querySelector<HTMLIFrameElement>('iframe.child')!.contentWindow as Window & { eval(code: string): unknown };
      child.eval(`(() => {
        const w = parent.player, bytes = new TextEncoder().encode(${JSON.stringify(log)}), e = { protocol: 'gource-player', version: 1 }, id = 'from-frame';
        w.postMessage({ ...e, type: 'begin', id, bytes: bytes.byteLength, chunk_bytes: 65536, chunks: 1, options: {} }, ${JSON.stringify(origin)});
        w.postMessage({ ...e, type: 'chunk', id, seq: 0, data: bytes.buffer }, ${JSON.stringify(origin)}, [bytes.buffer]);
        w.postMessage({ ...e, type: 'end', id }, ${JSON.stringify(origin)});
      })()`);
    }, { log: '1704067200|Frame|A|/frame\n', origin: o.player });
    await handOver(page, o.player, { id: 'after-frame' });
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'ack']);
    expect((await got(page)).filter((m) => m.type !== 'event').at(-1)).toMatchObject({ type: 'ack', id: 'after-frame' });
    await expectState(opened, 'playing');
    await expect(opened.locator('[data-stat="commits"]')).toContainText('/ 3 commits');
  });

  test('the first sender to speak fixes the origin: the same window from another allowed origin is ignored', async ({ page }) => {
    await page.goto(`${o.sender}/plain.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin'] });
    // The opener's window moves to the other allowed origin and finishes the handoff from there.
    await page.goto(`${o.sender2}/plain.html`);
    await page.evaluate(() => { (window as unknown as { player: Window | null }).player = window.open('', 'gplayer'); });
    await handOver(page, o.player, { parts: ['chunk', 'end'] });
    // A file opened afterwards proves the player was still waiting, not playing that log.
    await opened.locator('.player-file-input').setInputFiles({ name: 'mine.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|Me|A|/x\n') });
    await expect(opened.locator('.viewer-name')).toHaveText('mine.log');
    expect(await gotTypes(page)).toEqual([]);
  });

  test('a bad link while waiting for a handoff only shows a notice; the handoff still arrives', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await opened.evaluate(() => { window.location.hash = '#nonsense=1'; });
    await expect(opened.locator('.player-banner')).toContainText('This player link is not valid');
    await expectState(opened, 'waiting');
    expect(new URL(opened.url()).hash).toBe('');
    await handOver(page, o.player);
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'ack']);
    await expectState(opened, 'playing');
  });

  test('a message out of order fails the handoff and is answered with an error', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    await embed(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['chunk', 'begin', 'end'] });
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'error:order']);
    const frame = page.frameLocator('iframe.player');
    await expect(frame.locator('.player-banner')).toContainText('did not arrive in order');
    await expect(frame.locator('main.player')).toHaveAttribute('data-state', 'failed');
  });

  test('a handed-over log records as possibly private, with a warning', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1&mock-record=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player);
    await expectState(opened, 'playing');
    await opened.locator('.record-btn').click();
    const dialog = opened.getByRole('dialog', { name: 'Record video' });
    await expect(dialog.getByText('This log may come from a private repository: the video shows its names and paths.')).toBeVisible();
  });

  test('a local file records as before: no private warning', async ({ page }) => {
    await page.goto(`${o.player}/?mock=1&mock-record=1`);
    await page.locator('.player-file-input').setInputFiles({ name: 'mine.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|Me|A|/x\n') });
    await expectState(page, 'playing');
    await page.locator('.record-btn').click();
    const dialog = page.getByRole('dialog', { name: 'Record video' });
    // The dialog is drawn first, so the absence below is not just an empty dialog.
    await expect(dialog.getByRole('button', { name: 'Record…' })).toBeVisible();
    await expect(dialog.locator('.rec-warn')).toHaveCount(0);
  });

  test('a handoff that never finishes times out: the sender hears it and the opener is cut', async ({ page, context }) => {
    await context.clock.install();
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin'] });
    await opened.clock.runFor(61_000);
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'error:timeout']);
    expect(await opened.evaluate(() => window.opener)).toBeNull();
    await expectState(opened, 'failed');
  });

  test('a failed handoff cuts the opener too', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['chunk', 'begin', 'end'] });
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'error:order']);
    expect(await opened.evaluate(() => window.opener)).toBeNull();
  });

  test('opening a local file while a handoff is under way tells the sender it was cancelled', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin'] });
    await opened.locator('.player-file-input').setInputFiles({ name: 'mine.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|Me|A|/x\n') });
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'error:cancelled']);
    expect((await got(page)).filter((m) => m.type !== 'event').at(-1)).toMatchObject({ type: 'error', id: 'handoff-1' });
    await expect(opened.locator('.viewer-name')).toHaveText('mine.log');
    expect(await opened.evaluate(() => window.opener)).toBeNull();
    // The rest of the cancelled handoff changes nothing.
    await handOver(page, o.player, { parts: ['chunk', 'end'] });
    await expect(opened.locator('[data-stat="commits"]')).toContainText('/ 1 commits');
    expect(await gotTypes(page)).toEqual(['ready', 'error:cancelled']);
  });

  test('a page from another origin can neither embed the player nor hand it a log, and hears nothing', async ({ page }) => {
    await page.goto(`${o.hostile}/page.html`);
    // frame-ancestors lists only the senders.
    const blocked = page.waitForEvent('console', (m) => /frame-ancestors/.test(m.text()));
    await embed(page, `${o.player}/?mock=1`);
    await blocked;
    await page.locator('iframe.player').evaluate((frame) => frame.remove());
    // It can open one, but `ready` goes only to the senders, and its messages are ignored.
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expectState(opened, 'waiting');
    await handOver(page, o.player);
    await opened.locator('.player-file-input').setInputFiles({ name: 'mine.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|Me|A|/x\n') });
    await expect(opened.locator('.viewer-name')).toHaveText('mine.log');
    // Its events go to the senders' origins only, so this page hears none of them either.
    await opened.getByRole('button', { name: 'Open another log' }).click();
    await expectState(opened, 'idle');
    expect(await got(page)).toEqual([]);
  });
});

test.describe('supplemental avatar data', () => {
  const avatarCalls = async (page: import('@playwright/test').Page) => (await mockCalls(page)).filter((c) => c.startsWith('set_avatar('));
  const ALICE = 'set_avatar(Alice,v:2,tint:3366cc,acc:crown,top:curly)';

  test('the player announces its features (avatars, partial history) before each ready, to the senders only', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    await embed(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotAllTypes(page)).toEqual(['features', 'ready']);
    expect((await got(page))[0]).toMatchObject({ origin: o.player, fromPlayer: true, features: ['avatars', 'partial-history'] });
  });

  test('data sent with the log is applied before the first frame, and the log plays at once', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin', 'avatars-pending', 'chunk', 'avatars', 'end'] });
    await expectState(opened, 'playing');
    // Bob's spec is a newer version: the engine's parser drops it, as it would on a log line.
    expect(await avatarCalls(opened)).toEqual([ALICE, 'set_avatar(Bob,v:9,laser:on)']);
    const calls = await mockCalls(opened);
    expect(calls.indexOf(ALICE)).toBeGreaterThan(calls.indexOf('begin_log()'));
    expect(calls.indexOf(ALICE)).toBeLessThan(calls.findIndex((c) => c.startsWith('frame(')) >>> 0);
    await expect(opened.locator('.player-avatars')).toHaveAttribute('data-shown', 'false');
  });

  test('data that follows the log is waited for, then applied; the handoff still says ack at once', async ({ page, context }) => {
    await context.clock.install();
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin', 'avatars-pending', 'chunk', 'end'] });
    await expect.poll(() => gotTypes(page)).toEqual(['ready', 'ack']);
    await opened.clock.runFor(500);
    await expectState(opened, 'loading');
    expect(await avatarCalls(opened)).toEqual([]);
    await handOver(page, o.player, { parts: ['avatars'] });
    await expectState(opened, 'playing');
    expect(await avatarCalls(opened)).toContain(ALICE);
  });

  test('after 1 s a reserved slot offers to start without avatars; after 4 s it starts anyway; later data is ignored', async ({ page, context }) => {
    await context.clock.install();
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin', 'avatars-pending', 'chunk', 'end'] });
    await expectState(opened, 'loading');
    const slot = opened.locator('.player-avatars');
    const before = await slot.boundingBox();
    const banner = await opened.locator('.player-bar').boundingBox();
    await expect(slot).toHaveAttribute('data-shown', 'false');
    await expect(slot).toBeHidden();
    await opened.clock.runFor(1_100);
    await expect(slot).toHaveAttribute('data-shown', 'true');
    await expect(slot).toContainText('Loading avatars…');
    await expect(opened.getByRole('button', { name: 'Start without avatars' })).toBeVisible();
    // No layout shift: the slot had its place before it showed.
    expect(await slot.boundingBox()).toEqual(before);
    expect(await opened.locator('.player-bar').boundingBox()).toEqual(banner);
    await opened.clock.runFor(3_000);
    await expectState(opened, 'playing');
    await handOver(page, o.player, { parts: ['avatars'] });
    await opened.clock.runFor(500);
    expect(await avatarCalls(opened)).toEqual([]);
  });

  test('"Start without avatars" starts at once and drops the data', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    await embed(page, `${o.player}/?mock=1`);
    const frame = page.frameLocator('iframe.player');
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin', 'avatars-pending', 'chunk', 'end'] });
    await frame.getByRole('button', { name: 'Start without avatars' }).click();
    await expect(frame.locator('main.player')).toHaveAttribute('data-state', 'playing');
    await handOver(page, o.player, { parts: ['avatars'] });
    await page.waitForTimeout(300);
    const calls = await page.frames()[1]!.evaluate(() => window.__gourceMock?.calls.map((c) => c.method) ?? []);
    expect(calls).not.toContain('set_avatar');
  });

  test('bad avatar data never fails the log: undeclared it is ignored, repeated it is none', async ({ page }) => {
    for (const parts of [['begin', 'avatars', 'chunk', 'end'], ['begin', 'avatars-pending', 'avatars', 'avatars', 'chunk', 'end']] as Part[][]) {
      await page.goto(`${o.sender}/page.html`);
      const opened = await openPlayer(page, `${o.player}/?mock=1`);
      await expect.poll(() => gotTypes(page)).toEqual(['ready']);
      await handOver(page, o.player, { parts });
      await expect.poll(() => gotTypes(page)).toEqual(['ready', 'ack']);
      // It plays at once, without waiting for avatar data, and with none.
      await expectState(opened, 'playing');
      expect(await avatarCalls(opened), parts.join(',')).toEqual([]);
      await opened.close();
    }
  });
});

test.describe('avatar data by link', () => {
  const avatarCalls = async (page: import('@playwright/test').Page) => (await mockCalls(page)).filter((c) => c.startsWith('set_avatar('));
  const ALICE = 'set_avatar(Alice,v:2,tint:3366cc,acc:crown,top:curly)';
  const linkOf = (page: import('@playwright/test').Page) => new URLSearchParams(new URL(page.url()).hash.slice(1));

  test('the link\'s avatar data is fetched beside the log, without cookies or referrer, and applied before the first frame', async ({ page, context }) => {
    await context.addCookies([{ name: 'session', value: 'secret', domain: '127.0.0.1', path: '/' }]);
    await page.goto(`${o.player}/?mock=1&keep-referrer=1${fragment({ src: `${o.logs}/by-link-a.log`, avatars: `${o.logs}/avatars/ok.json`, title: 'Linked' })}`);
    await expectState(page, 'playing');
    expect(await avatarCalls(page)).toEqual([ALICE, 'set_avatar(Bob,v:9,laser:on)']);
    const calls = await mockCalls(page);
    expect(calls.indexOf(ALICE)).toBeGreaterThan(calls.indexOf('begin_log()'));
    expect(calls.indexOf(ALICE)).toBeLessThan(calls.findIndex((c) => c.startsWith('frame(')) >>> 0);
    const fetched = reads('logs:/avatars/ok.json');
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toMatchObject({ cookie: undefined, referer: undefined });
    await expect(page.locator('.player-avatars')).toHaveAttribute('data-shown', 'false');
  });

  test('the link the player keeps and shares carries the avatar data on, and a reload shows the same avatars', async ({ page }) => {
    const before = reads('logs:/avatars/ok.json').length;
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-b.log`, avatars: `${o.logs}/avatars/ok.json` })}`);
    await expectState(page, 'playing');
    await page.locator('select.speed').selectOption('fast');
    await expect.poll(() => linkOf(page).get('o.time-scale')).toBe('2');
    expect(linkOf(page).get('avatars')).toBe(`${o.logs}/avatars/ok.json`);
    expect(linkOf(page).get('src')).toBe(`${o.logs}/by-link-b.log`);
    await page.reload();
    await expectState(page, 'playing');
    expect(await avatarCalls(page)).toContain(ALICE);
    expect(await mockCalls(page)).toContain('set_option(time-scale,2)');
    expect(reads('logs:/avatars/ok.json').length - before).toBe(2);
  });

  test('avatar data from an origin the log could not come from is never fetched; the log plays without it', async ({ page }) => {
    // `requests` is shared by every test this worker runs: an earlier test opens the hostile origin's own page.
    const before = requests.length;
    for (const avatars of [`${o.hostile}/avatars/ok.json`, 'data:application/json,{"avatars":[]}', `${o.logs}/avatars/ok.json#x`]) {
      await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-c.log`, avatars })}`);
      await expectState(page, 'playing');
      await expect(page.locator('.player-banner')).toBeHidden();
      expect(await avatarCalls(page), avatars).toEqual([]);
      // Its link leaves the refused URL out.
      await page.locator('select.speed').selectOption('fast');
      await expect.poll(() => linkOf(page).get('o.time-scale')).toBe('2');
      expect(linkOf(page).has('avatars')).toBe(false);
      await page.goto('about:blank');
    }
    expect(requests.slice(before).filter((r) => r.path.startsWith('hostile:'))).toHaveLength(0);
  });

  test('any failure is no avatar data: the log plays at once without it', async ({ page, context }) => {
    await context.clock.install();
    for (const path of ['/no-cors/avatars.json', '/avatars/text.json', '/avatars/missing.json', '/avatars/extra-key.json', '/avatars/bad-pair.json',
      '/avatars/not-json.json', '/avatars/not-utf8.json', '/avatars/too-big.json', '/avatars/redirect.json', '/avatars/nothing-here.json']) {
      await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-d.log`, avatars: `${o.logs}${path}` })}`);
      // No clock time passes: it starts as soon as the failure is known, not at the 4 s limit.
      await expectState(page, 'playing');
      expect(await avatarCalls(page), path).toEqual([]);
      expect(reads(`logs:${path}`).length, path).toBeGreaterThan(0);
      await page.goto('about:blank');
    }
  });

  test('avatar data over 4 MiB by its Content-Length is not read: the log plays at once without it', async ({ page, context }) => {
    await stopClock(context);
    // The answer says 5 MiB, sends a real pair and holds the rest: only the declared length can end the wait.
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-cap-a.log`, avatars: `${o.logs}/avatars/declared-1.json` })}`);
    await expectState(page, 'playing');
    expect(await avatarCalls(page)).toEqual([]);
    await expect.poll(() => closedEarly).toContain('/avatars/declared-1.json');
  });

  test('avatar data without a Content-Length is read only up to 4 MiB: the player closes the connection and plays without it', async ({ page, context }) => {
    await stopClock(context);
    // A real pair, then spaces for as long as the player reads: only the count of bytes read can end the wait.
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-cap-b.log`, avatars: `${o.logs}/avatars/endless-1.json` })}`);
    await expectState(page, 'playing');
    expect(await avatarCalls(page)).toEqual([]);
    await expect.poll(() => closedEarly).toContain('/avatars/endless-1.json');
  });

  test('slow avatar data: "Loading avatars…" after 1 s, a start without it at 4 s, and later data ignored', async ({ page, context }) => {
    await context.clock.install();
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-e.log`, avatars: `${o.logs}/avatars/held-1.json` })}`);
    await expect.poll(() => reads('logs:/avatars/held-1.json').length).toBe(1);
    await expectState(page, 'loading');
    const slot = page.locator('.player-avatars');
    const before = await slot.boundingBox();
    await expect(slot).toBeHidden();
    await page.clock.runFor(1_100);
    await expect(slot).toHaveAttribute('data-shown', 'true');
    await expect(slot).toContainText('Loading avatars…');
    await expect(page.getByRole('button', { name: 'Start without avatars' })).toBeVisible();
    expect(await slot.boundingBox()).toEqual(before);
    await page.clock.runFor(3_000);
    await expectState(page, 'playing');
    releaseAvatars();
    await page.clock.runFor(500);
    expect(await avatarCalls(page)).toEqual([]);
  });

  test('slow avatar data that comes within the wait is applied; "Start without avatars" starts at once without it', async ({ page, context }) => {
    await context.clock.install();
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-f.log`, avatars: `${o.logs}/avatars/held-2.json` })}`);
    await expect.poll(() => reads('logs:/avatars/held-2.json').length).toBe(1);
    await page.clock.runFor(1_500);
    await expectState(page, 'loading');
    releaseAvatars();
    await expectState(page, 'playing');
    expect(await avatarCalls(page)).toContain(ALICE);

    await page.goto('about:blank');
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/by-link-g.log`, avatars: `${o.logs}/avatars/held-3.json` })}`);
    await expect.poll(() => reads('logs:/avatars/held-3.json').length).toBe(1);
    await page.clock.runFor(1_100);
    await page.getByRole('button', { name: 'Start without avatars' }).click();
    await expectState(page, 'playing');
    releaseAvatars();
    await page.clock.runFor(500);
    expect(await avatarCalls(page)).toEqual([]);
  });
});

test.describe('avatar data with avatars hidden', () => {
  test('a link with hide=avatars does not fetch its avatar data and plays at once', async ({ page, context }) => {
    await stopClock(context);
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/hidden-a.log`, avatars: `${o.logs}/avatars/held-hidden.json`, 'o.hide': 'avatars' })}`);
    await expectState(page, 'playing');
    expect(reads('logs:/avatars/held-hidden.json')).toHaveLength(0);
    expect((await mockCalls(page)).filter((c) => c.startsWith('set_avatar('))).toEqual([]);
    // The link still carries the data on, for a view that shows avatars.
    expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('avatars')).toBe(`${o.logs}/avatars/held-hidden.json`);
  });

  test('a handed-over log with hide=avatars does not wait for the avatar data its sender declared', async ({ page, context }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await stopClock(context);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: ['begin', 'avatars-pending', 'chunk', 'end'], options: { hide: 'avatars' } });
    await expectState(opened, 'playing');
    await expect(opened.locator('.player-avatars')).toHaveAttribute('data-shown', 'false');
    await handOver(page, o.player, { parts: ['avatars'] });
    expect((await mockCalls(opened)).filter((c) => c.startsWith('set_avatar('))).toEqual([]);
  });
});

test.describe('avatar data and a retry', () => {
  test('a retry after "Start without avatars" starts at once, without fetching or waiting again', async ({ page, context }) => {
    // The clock stands still, so the retry can only play if it does not wait at all (however loaded the machine).
    await stopClock(context);
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/dropping-retry.log`, avatars: `${o.logs}/avatars/held-retry.json` })}`);
    await expect.poll(() => reads('logs:/avatars/held-retry.json').length).toBe(1);
    // The notice comes 1 s after the log can play: step the clock until it shows (well before the 4 s limit).
    await expect.poll(async () => {
      await page.clock.runFor(100);
      return page.locator('.player-avatars').getAttribute('data-shown');
    }, { intervals: [50], timeout: 20_000 }).toBe('true');
    await expect(page.getByRole('button', { name: 'Start without avatars' })).toBeVisible();
    await page.getByRole('button', { name: 'Start without avatars' }).click();
    await expectState(page, 'playing');
    // The log stops loading part-way; its retry loads it whole.
    dropLogs(true);
    await expect(page.locator('.history-incomplete')).toContainText('History incomplete');
    await page.locator('.history-incomplete').getByRole('button', { name: 'Retry' }).click();
    // At once: no second 1 s notice, no 4 s limit.
    await expectState(page, 'playing');
    await expect(page.locator('.player-avatars')).toHaveAttribute('data-shown', 'false');
    // The rest of the run needs time to pass.
    await page.clock.resume();
    await expect(page.locator('.history-incomplete')).toBeHidden();
    await expect(page.locator('.seek')).toBeEnabled();
    await expect(page.locator('.player-avatars')).toHaveAttribute('data-shown', 'false');
    expect(reads('logs:/dropping-retry.log')).toHaveLength(2);
    expect(reads('logs:/avatars/held-retry.json')).toHaveLength(1);
    dropLogs(false);
  });
});

test.describe('avatar files and preview', () => {
  test('another origin reads the catalogue and the part images, and nothing else of the player', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const result = await page.evaluate(async (player) => {
      const catalogue = await (await fetch(`${player}/avatars/catalogue.json`, { credentials: 'omit' })).json();
      const crown = catalogue.items.find((i: { id: string }) => i.id === 'crown');
      const image = await fetch(`${player}/avatars/${crown.image}`);
      const base = await fetch(`${player}/avatars/${catalogue.avatar.image}`);
      let page = 'readable';
      try { await fetch(`${player}/index.html`); } catch { page = 'blocked'; }
      // As a CSS mask, the way a static render draws a part: needs CORS and the cross-origin resource policy.
      const masked = await new Promise<boolean>((done) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => done(img.naturalWidth > 0);
        img.onerror = () => done(false);
        img.src = `${player}/avatars/${crown.image}`;
      });
      return { revision: catalogue.revision, type: image.headers.get('content-type'), ok: image.ok && base.ok, page, masked };
    }, o.player);
    expect(result).toEqual({ revision: 1, type: 'image/png', ok: true, page: 'blocked', masked: true });
    const headers = (await page.request.get(`${o.player}/avatars/parts/head/crown.png`)).headers();
    expect([headers['cross-origin-resource-policy'], headers['access-control-allow-origin']]).toEqual(['cross-origin', '*']);
    expect((await page.request.get(`${o.player}/index.html`)).headers()['cross-origin-resource-policy']).toBe('same-origin');
  });

  test('the preview takes its spec from the fragment, then live updates with seq from an allowed sender only', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    await embed(page, `${o.player}/?avatar-preview&mock=1#${new URLSearchParams({ spec: 'v:2,acc:crown', name: 'Jane', view: 'ai' })}`);
    await expect.poll(() => gotAllTypes(page)).toEqual(['avatar-preview-ready']);
    const frame = page.frames().find((f) => f.url().startsWith(o.player))!;
    await expect.poll(() => frame.evaluate(() => document.documentElement.dataset.preview)).toBe('ok');
    const calls = () => frame.evaluate(() => window.__gourceMock!.calls.map((c) => `${c.method}(${c.args.join(',')})`));
    expect(await calls()).toEqual(expect.arrayContaining(['preview.set_view(ai)', 'preview.set_spec(v:2,acc:crown,Jane)']));
    // No handoff in this mode: no features, no ready.
    expect(await gotAllTypes(page)).not.toContain('ready');
    const answers = await page.evaluate(async (origin) => {
      const w = document.querySelector<HTMLIFrameElement>('iframe.player')!.contentWindow!;
      const replies: unknown[] = [];
      addEventListener('message', (e) => { if (e.data?.type === 'avatar-preview-state') replies.push(e.data); });
      w.postMessage({ protocol: 'gource-player', version: 1, type: 'avatar-preview', seq: 7, spec: 'v:2,acc:crown+glasses+laser,top:curly', name: 'Jane', view: 'both', background: '102030' }, origin);
      await new Promise((r) => setTimeout(r, 300));
      return replies;
    }, o.player);
    expect(answers).toEqual([{ protocol: 'gource-player', version: 1, type: 'avatar-preview-state', seq: 7, ok: true, applied: 'v:2,acc:crown+glasses,top:curly', dropped: ['laser'] }]);
    expect(await calls()).toEqual(expect.arrayContaining(['preview.set_option(background-colour,102030)', 'preview.set_view(both)']));
  });

  test('the preview draws once a frame while the glow pulses, and not at all while nothing moves', async ({ page }) => {
    /** Frames the page painted and preview draws in 600 ms. */
    const measure = () => page.evaluate(async () => {
      const draws = () => window.__gourceMock!.calls.filter((c) => c.method === 'preview.draw').length;
      const before = draws();
      let frames = 0;
      const count = () => { frames++; requestAnimationFrame(count); };
      requestAnimationFrame(count);
      await new Promise((r) => setTimeout(r, 600));
      return { frames, draws: draws() - before };
    });
    await page.goto(`${o.player}/?avatar-preview&mock=1#${new URLSearchParams({ spec: 'v:2,acc:crown', name: 'Jane', view: 'ai' })}`);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.preview)).toBe('ok');
    const pulsing = await measure();
    expect(pulsing.draws).toBeGreaterThan(0);
    expect(pulsing.draws).toBeLessThanOrEqual(pulsing.frames + 1);
    // Live updates while the glow pulses join the chain that runs instead of starting another.
    for (const spec of ['v:2,acc:crown+glasses', 'v:2,acc:wizard-hat', 'v:2,acc:crown,top:curly']) {
      await page.evaluate((hash) => { window.location.hash = hash; }, `#${new URLSearchParams({ spec, name: 'Jane', view: 'ai' })}`);
      await expect.poll(() => mockCalls(page)).toContain(`preview.set_spec(${spec},Jane)`);
    }
    const updated = await measure();
    expect(updated.draws).toBeGreaterThan(0);
    expect(updated.draws).toBeLessThanOrEqual(updated.frames + 1);
    for (const still of [{ spec: 'v:2,acc:crown', view: 'base' }, { spec: 'v:2,top:curly', view: 'ai' }]) {
      await page.goto(`${o.player}/?avatar-preview&mock=1#${new URLSearchParams({ ...still, name: 'Jane' })}`);
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.preview)).toBe('ok');
      await page.waitForTimeout(100);
      expect((await measure()).draws, JSON.stringify(still)).toBe(0);
    }
  });
});

test.describe('events for the page that opened or embeds the player', () => {
  test('a handed-over log: the sender hears it open, start and end, with counts only, after the opener is cut', async ({ page, context }) => {
    await context.clock.install();
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player);
    await expectState(opened, 'playing');
    expect(await opened.evaluate(() => window.opener)).toBeNull();
    await expect.poll(() => gotEvents(page)).toEqual([
      { event: 'log_opened', props: { source: 'message', log_size: '<10KB', commits: 3 }, origin: o.player, fromPlayer: true },
    ]);
    await opened.clock.runFor(5_500);
    await expect.poll(async () => (await gotEvents(page)).map((e) => e.event)).toEqual(['log_opened', 'playback_started']);
    const started = (await gotEvents(page))[1]!.props!;
    expect(started.first_frame_ms).toEqual(expect.any(Number));
    expect(Object.keys(started).filter((key) => key !== 'first_frame_ms' && key !== 'fps_p50_5s')).toEqual([]);
    await opened.clock.runFor(2_000);
    await opened.getByRole('button', { name: 'Open another log' }).click();
    await expect.poll(async () => (await gotEvents(page)).map((e) => e.event)).toEqual(['log_opened', 'playback_started', 'playback_ended']);
    expect((await gotEvents(page))[2]!.props).toEqual({ watched_s: expect.any(Number), completed: true });
    // The handoff's own messages are unchanged; the end of the replay is said once, apart from the session's events.
    expect(await gotAllTypes(page)).toEqual(['features', 'ready', 'ack', 'replay-ended']);
  });

  test('a log by URL from a sender\'s window: the opener is cut at once, and the sender still hears playback', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1${fragment({ src: `${o.logs}/events.log`, title: 'Public repo' })}`);
    await expectState(opened, 'playing');
    expect(await opened.evaluate(() => window.opener)).toBeNull();
    await expect.poll(() => gotEvents(page)).toEqual([
      { event: 'log_opened', props: { source: 'url', log_size: '<10KB', commits: 3 }, origin: o.player, fromPlayer: true },
    ]);
    // A page closing ends playback too.
    await opened.goto('about:blank');
    await expect.poll(async () => (await gotEvents(page)).map((e) => e.event)).toContain('playback_ended');
    // No handoff message.
    expect(await gotTypes(page)).toEqual([]);
  });

  test('an agent MP4 link: the sender hears the finished recording with the branding it asked for', async ({ page }) => {
    const agent = 'record=1&record-download=1&record-length=15&record-max-seconds=15&record-viewport=1280x720&record-framerate=30';
    for (const [extra, branding] of [['&record-branding=off&record-title-card=off', false], ['', true]] as const) {
      await page.goto(`${o.sender}/page.html`);
      const opened = await openPlayer(page, `${o.player}/?mock=1&mock-record=1&${agent}${extra}${fragment({ src: `${o.logs}/events.log`, title: 'Public repo' })}`);
      const dialog = opened.locator('.rec-dialog');
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await dialog.locator('.rec-fold-more > summary').click();
      const mark = dialog.getByRole('checkbox', { name: 'gource.online mark and end card' });
      await (branding ? expect(mark).toBeChecked() : expect(mark).not.toBeChecked());
      await dialog.locator('.rec-start').click();
      await opened.getByRole('dialog', { name: 'Confirm recording' }).getByRole('button', { name: 'Start recording' }).click();
      await expect.poll(() => opened.evaluate(() => (window as unknown as { __record?: { state(): string } }).__record?.state()), { timeout: 15_000 }).toBe('done');
      await expect.poll(async () => (await gotEvents(page)).find((e) => e.event === 'recording_finished')?.props, { timeout: 15_000 })
        .toMatchObject({ branding, resolution: '1280x720', fps: 30 });
      await opened.goto('about:blank');
      await expect.poll(async () => (await gotEvents(page)).find(e => e.event === 'playback_ended')?.props)
        .toMatchObject({ completed: false });
      await opened.close();
    }
  });

  test('embedded: the page around the player hears a local file open, never its name', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    await embed(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    const frame = page.frameLocator('iframe.player');
    await frame.locator('.player-file-input').setInputFiles({ name: 'secret-name.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|Me|A|/x\n') });
    await expect(frame.locator('.viewer-name')).toHaveText('secret-name.log');
    await expect.poll(() => gotEvents(page)).toEqual([
      { event: 'log_opened', props: { source: 'file', log_size: '<10KB', commits: 1 }, origin: o.player, fromPlayer: true },
    ]);
    expect(JSON.stringify(await got(page))).not.toContain('secret-name');
  });
});

test.describe('local file', () => {
  test('after a handed-over log nothing of it is stored, and a file stores its own settings again', async ({ page }) => {
    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player);
    await expectState(opened, 'playing');
    await opened.getByRole('button', { name: 'Settings' }).click();
    await opened.locator('.panel-more > summary').click();
    await opened.locator('#control-panel [data-section="style"] > summary').click();
    await opened.locator('#opt-user-style-preset').selectOption('glowing-hats');
    await opened.getByRole('button', { name: 'Open another log' }).click();
    await expectState(opened, 'idle');
    expect(await opened.evaluate(() => localStorage.getItem('gource.ai-options.v1'))).toBeNull();
    await expect(opened).toHaveTitle('Gource player');

    await opened.locator('.player-file-input').setInputFiles({ name: 'mine.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|Me|A|/x\n') });
    await expectState(opened, 'playing');
    await expect(opened).toHaveTitle('mine.log · Gource player');
    await opened.getByRole('button', { name: 'Settings' }).click();
    await opened.locator('.panel-more > summary').click();
    await opened.locator('#control-panel [data-section="style"] > summary').click();
    await opened.locator('#opt-user-style-preset').selectOption('glowing-hats');
    await expect.poll(() => opened.evaluate(() => localStorage.getItem('gource.ai-options.v1'))).toContain('assisted');
  });

  test('opens a log from this computer, and another after it', async ({ page }) => {
    await page.goto(`${o.player}/?mock=1`);
    await expectState(page, 'idle');
    await expect(page.locator('.player-empty')).toContainText('Nothing is uploaded');
    const input = page.locator('.player-file-input');
    await input.setInputFiles({ name: 'first.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|A|A|/a\n1704070800|B|A|/b\n1704074400|A|M|/a\n') });
    await expectState(page, 'playing');
    await expect(page.locator('.viewer-name')).toHaveText('first.log');
    await expect(page.locator('[data-stat="commits"]')).toContainText('/ 3 commits');
    await page.locator('.play-btn').click();
    await expect(page.locator('.play-btn')).toHaveAttribute('aria-label', 'Play');
    await input.setInputFiles({ name: 'second.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|A|A|/a\n') });
    await expect(page.locator('.viewer-name')).toHaveText('second.log');
    await expect(page.locator('[data-stat="commits"]')).toContainText('/ 1 commits');
    await expect(page.locator('gource-viewer')).toHaveCount(1);
  });

  test('the file picker offers history.gitlog', async ({ page }) => {
    await page.goto(`${o.player}/?mock=1`);
    expect((await page.locator('.player-file-input').getAttribute('accept'))?.split(',')).toContain('.gitlog');
  });

  test('says when a file has no commit, and offers another', async ({ page }) => {
    await page.goto(`${o.player}/?mock=1`);
    await page.locator('.player-file-input').setInputFiles({ name: 'empty.log', mimeType: 'text/plain', buffer: Buffer.from('not a log\n') });
    await expect(page.locator('.player-banner')).toContainText('No commit could be read');
    await expectState(page, 'failed');
    await expect(page.locator('main[data-screen="viewer"]')).toHaveCount(0);
    await expect(page.locator('.player-empty')).toBeVisible();
  });
});

test.describe('the start screen', () => {
  // The test pages are not https, so the line names the public player.
  const OPEN_HERE = { say: 'Open it here:', url: 'https://viewer.gource.online/' };
  const CLI_VERSION = JSON.parse(readFileSync(new URL('../../cli/package.json', import.meta.url), 'utf8')).version as string;

  /** Records whether the start screen was ever on screen, from the first mutation of the page. */
  const watchStart = () => {
    const w = window as unknown as { startShown: boolean };
    w.startShown = false;
    new MutationObserver(() => {
      if (document.querySelector('.player-empty:not([hidden])')) w.startShown = true;
    }).observe(document, { subtree: true, childList: true, attributes: true });
  };
  const startShown = (page: import('@playwright/test').Page) => page.evaluate(() => (window as unknown as { startShown: boolean }).startShown);

  test('opens a file first, says how to make one, and links the hosted site, Gource and the source', async ({ page }) => {
    await page.goto(`${o.player}/?mock=1`);
    await expectState(page, 'idle');
    const start = page.locator('.player-empty');
    await expect(start.getByRole('heading', { level: 2 })).toHaveText('Play a Gource log');
    await expect(start.getByRole('button', { name: 'Open a log file' })).toBeVisible();
    // One way to open a file at a time: the bar's is for the states without the start screen.
    await expect(page.locator('.player-bar .player-open')).toBeHidden();
    await expect(start).toContainText('The file is read in this browser. Nothing is uploaded.');
    // Opening a file and the hosted site come first; how to make a file, and what Gource is, are folded under them.
    const folds = start.locator('details');
    await expect(folds).toHaveCount(2);
    for (const fold of await folds.all()) await expect(fold).not.toHaveAttribute('open', /.*/);
    await start.getByText('No log file yet?').click();
    await start.getByText('About Gource and this player').click();

    const git = start.getByLabel('git command', { exact: true });
    await expect(git).toHaveText(gitLines(OPEN_HERE).unix);
    await expect(start.getByLabel('npx command', { exact: true })).toHaveText(watchLines(CLI_VERSION).unix);

    const link = (name: string | RegExp) => start.getByRole('link', { name });
    // The test build's senders are not gource.online, so the hosted site is gource.online.
    for (const [name, href] of [
      [/^Go to gource\.online/, 'https://gource.online'],
      [/^gource\.io/, 'https://gource.io'],
      [/^Gource on GitHub/, 'https://github.com/acaudwell/Gource'],
      // A star is asked for both: this player, and the Gource it is a port of.
      [/^Star Gource Online/, 'https://github.com/joe-byounghern-kim/gource-online'],
      [/^Star Gource(?! Online)/, 'https://github.com/acaudwell/Gource'],
    ] as const) {
      await expect(link(name)).toHaveAttribute('href', href);
      await expect(link(name)).toHaveAttribute('target', '_blank');
      await expect(link(name)).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(link(name)).toContainText('(opens in a new tab)');
    }
    await expect(start).toContainText('Andrew Caudwell');
    await expect(start).toContainText('not made or endorsed by Gource\'s author');

    // Gone while a log plays: nothing is left over the visualisation.
    await page.locator('.player-file-input').setInputFiles({ name: 'a.log', mimeType: 'text/plain', buffer: Buffer.from('1704067200|A|A|/a\n') });
    await expectState(page, 'playing');
    await expect(page.locator('main.player')).toBeHidden();
    await expect(start).toBeHidden();
  });

  test('the Copy buttons copy each command, and select it where the clipboard is not available', async ({ page, context }) => {
    // A clipboard that records what it is given: the real one also needs the page to have focus.
    await page.addInitScript(() => {
      const copied: string[] = [];
      Object.assign(window, { __copied: copied });
      Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => ({ writeText: async (text: string) => { copied.push(text); } }) });
    });
    await page.goto(`${o.player}/?mock=1`);
    await expectState(page, 'idle');
    const start = page.locator('.player-empty');
    await start.getByText('No log file yet?').click();
    for (const name of ['git command', 'npx command']) {
      // Each command has its own status, and the first one's "Copied" stays for 4 s: check the one beside the button.
      const block = start.locator('.start-command', { has: page.getByRole('button', { name: `Copy the ${name}` }) });
      await block.getByRole('button').click();
      await expect(block.getByRole('status')).toHaveText('Copied');
      expect(await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1))).toBe(await start.getByLabel(name, { exact: true }).textContent());
    }

    const bare = await context.newPage();
    await bare.addInitScript(() => Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined }));
    await bare.goto(`${o.player}/?mock=1`);
    await expectState(bare, 'idle');
    await bare.getByText('No log file yet?').click();
    await bare.getByRole('button', { name: 'Copy the npx command' }).click();
    await expect(bare.locator('.player-empty').getByRole('status').filter({ hasText: 'press Ctrl+C' })).toHaveCount(1);
    expect(await bare.evaluate(() => window.getSelection()?.toString())).toBe(watchLines(CLI_VERSION).unix);
  });

  test('works with the keyboard, and fits a 390px-wide screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${o.player}/?mock=1`);
    await expectState(page, 'idle');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Open a log file' })).toBeFocused();
    // Then the hosted site, then the fold with the commands, which Enter opens.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: /^Go to gource\.online/ })).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await expect(page.locator('details.start-howto')).toHaveAttribute('open', '');
    await page.keyboard.press('Tab');
    for (const name of ['npx command', 'git command']) {
      await expect(page.getByRole('button', { name: `Copy the ${name}` })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByLabel(name, { exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
    }
  });

  test('never shows while a log by link loads or a page hands one over', async ({ page }) => {
    // On the context, so the window the sender opens below has it too.
    await page.context().addInitScript(watchStart);
    await page.goto(`${o.player}/?mock=1${fragment({ src: `${o.logs}/start-hidden.log` })}`);
    await expectState(page, 'playing');
    expect(await startShown(page)).toBe(false);

    await page.goto(`${o.sender}/page.html`);
    const opened = await openPlayer(page, `${o.player}/?mock=1`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await expectState(opened, 'waiting');
    await expect(opened.locator('.player-bar .player-open')).toBeVisible();
    await handOver(page, o.player);
    await expectState(opened, 'playing');
    expect(await startShown(opened)).toBe(false);
  });
});
