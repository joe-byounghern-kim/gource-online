// SPDX-License-Identifier: GPL-3.0-or-later

// The real wasm engine in the built player, under its CSP: a log handed over by
// postMessage (the Blob path) and one by URL, with avatar data either way. It runs in the `real-webgl`
// project, one page at a time and after the others (playwright.config.ts), as
// the other real-engine specs do (#58).

import { expect, test, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { embed, expectState, fragment, gotTypes, handOver, startOrigins, type Origins } from './servers';

const WASM = fileURLToPath(new URL('../../../packages/viewer/src/wasm/gource_web_bg.wasm', import.meta.url));

let o: Origins;
let stop: () => Promise<void>;
test.beforeAll(async () => ({ origins: o, stop } = await startOrigins()));
test.afterAll(async () => stop());
test.skip(!existsSync(WASM), 'needs scripts/build-web.sh');

test('the engine plays a log handed over by postMessage, and one by URL, with no console error', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`${o.sender}/page.html`);
  await embed(page, `${o.player}/`);
  await expect.poll(() => gotTypes(page)).toEqual(['ready']);
  await handOver(page, o.player);
  await expect.poll(() => gotTypes(page)).toEqual(['ready', 'ack']);
  const frame = page.frameLocator('iframe.player');
  await expect(frame.locator('main.player')).toHaveAttribute('data-state', 'playing', { timeout: 20_000 });
  await expect(frame.locator('[data-stat="commits"]')).toContainText('/ 3 commits', { timeout: 20_000 });

  await page.goto(`${o.player}/${fragment({ src: `${o.logs}/real.log` })}`);
  await expectState(page, 'playing');
  await expect(page.locator('[data-stat="commits"]')).toContainText('/ 3 commits', { timeout: 20_000 });
  expect(errors).toEqual([]);
});

test('avatar data handed over beside the log reaches the engine by author name', async ({ page }) => {
  for (const withData of [true, false]) {
    await page.goto(`${o.sender}/page.html`);
    await embed(page, `${o.player}/`);
    await expect.poll(() => gotTypes(page)).toEqual(['ready']);
    await handOver(page, o.player, { parts: withData ? ['begin', 'avatars-pending', 'chunk', 'end', 'avatars'] : ['begin', 'chunk', 'end'] });
    const frame = page.frames().find((f) => f.url().startsWith(o.player))!;
    await expect(page.frameLocator('iframe.player').locator('main.player')).toHaveAttribute('data-state', 'playing', { timeout: 20_000 });
    // Alice's spec draws (tint, crown, curly hair); Bob's newer-version spec is dropped by the parser.
    const users = () => frame.evaluate(() => window.__gource?.status().avatar_users ?? -1);
    if (withData) await expect.poll(users, { timeout: 20_000 }).toBe(1);
    else {
      await page.waitForTimeout(1_000);
      expect(await users()).toBe(0);
    }
  }
});

test('avatar data a link names reaches the engine by author name, under the player\'s CSP', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`${o.player}/${fragment({ src: `${o.logs}/real-link.log`, avatars: `${o.logs}/avatars/ok.json` })}`);
  await expectState(page, 'playing');
  await expect.poll(() => page.evaluate(() => window.__gource?.status().avatar_users ?? -1), { timeout: 20_000 }).toBe(1);
  expect(errors).toEqual([]);
});

/** Waits for the whole log, in fixed-step mode (`?fixed-dt`, a test hook). */
async function openFixed(page: Page, fragmentText: string) {
  await page.goto(`${o.player}/?fixed-dt=0.0166667${fragmentText}`);
  await expect(page.locator('main[data-screen="viewer"]')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => window.__gource!.status().seekable), { timeout: 30_000 }).toBe(true);
}

test('no-eyewear takes the eyewear slot: the default AI shades give way and nothing is drawn there', async ({ page }) => {
  const log = ['1790000000|jane|A|/src/a.rs||ai=co:claude', '1790000000|jane|A|/src/b.rs||ai=co:claude',
    '1790000600|jane|M|/src/a.rs||ai=co:claude', '1790001200|jane|M|/src/b.rs||ai=co:claude'].join('\n') + '\n';
  await page.route('**/ai-jane.log', (route) => route.fulfill({ contentType: 'text/plain', body: log }));
  const drawn = async (spec: string | null) => {
    await page.unroute('**/jane.json');
    if (spec) await page.route('**/jane.json', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ avatars: [['jane', spec]] }) }));
    await page.goto('about:blank');
    await openFixed(page, fragment({ src: '/ai-jane.log', 'o.avatar-faces': 'false', ...(spec ? { avatars: '/jane.json' } : {}) }));
    const status = await page.evaluate(() => {
      window.__gource!.step(90);
      return window.__gource!.status();
    });
    expect(status.avatar_users).toBe(spec ? 1 : 0);
    return status.vertices;
  };
  const plain = await drawn(null);
  const none = await drawn('v:2,acc:no-eyewear');
  const crown = await drawn('v:2,acc:crown');
  const crownNone = await drawn('v:2,acc:crown+no-eyewear');
  // The shades are drawn without it, and give way to it with nothing in their place.
  expect(none).toBeLessThan(plain);
  expect(crown - crownNone).toBe(plain - none);
  expect(crown).toBeGreaterThan(plain);
});

test('the engine draws the log within the expected draw calls', async ({ page }) => {
  await openFixed(page, fragment({ src: `${o.logs}/draw.log`, 'o.seconds-per-day': '10' }));
  const drawn = await page.evaluate(() => {
    window.__gource!.step(120);
    const { files, draw_calls: draws } = window.__gource!.status();
    return { mock: Boolean(window.__gourceMock), files, draws };
  });
  expect(drawn.mock).toBe(false);
  expect(drawn.files).toBe(2);
  expect(drawn.draws).toBeGreaterThan(0);
  expect(drawn.draws).toBeLessThanOrEqual(12);
});

test('the engine replays the log when the displayed-file cap is lowered and raised', async ({ page }) => {
  const log = ['one', 'two', 'three'].map((name, index) => `${1704067200 + index * 3600}|Self|A|/${name}/main.rs\n`).join('');
  await page.route('**/same-capped.log', (route) => route.fulfill({ contentType: 'text/plain', body: log }));
  await openFixed(page, fragment({ src: '/same-capped.log', 'o.max-files': '2', 'o.seconds-per-day': '10' }));
  const result = await page.evaluate(() => {
    const engine = window.__gource!;
    engine.step(240);
    const initial = engine.status().files;
    const lowerEffect = engine.app.set_option('max-files', '1');
    engine.app.restart(); engine.step(240);
    const lowered = engine.status().files;
    const raiseEffect = engine.app.set_option('max-files', '3');
    engine.app.restart(); engine.step(240);
    return { initial, lowerEffect, lowered, raiseEffect, raised: engine.status().files };
  });
  expect(result).toEqual({ initial: 2, lowerEffect: 'restart', lowered: 1, raiseEffect: 'restart', raised: 3 });
});

test('the engine takes every built-in style, from the panel and in the record dialog', async ({ page }) => {
  test.setTimeout(120_000);
  // Hidden bloom and custom avatars stay hidden whatever the style.
  await openFixed(page, fragment({ src: '/samples/ai-coauthors.log', 'o.hide': 'bloom,avatars' }));
  const option = (name: string) => page.evaluate((n) => window.__gource!.app.get_option(n), name);
  await page.getByRole('button', { name: 'Settings' }).click();
  const style = page.getByRole('group', { name: 'Style' });
  const choose = async (name: string) => {
    await style.getByRole('radio', { name, exact: true }).check();
    await expect(style.getByRole('radio', { name, exact: true })).toBeChecked();
    await expect(style.locator('.control-error')).toHaveText('');
  };
  await choose('Abstract');
  expect([await option('bloom-intensity'), await option('background-colour'), await option('elasticity')]).toEqual(['1.5', '000000', '0.5']);
  // No style hides the mouse.
  expect(await option('hide')).toBe('date,usernames,filenames,dirnames,progress,bloom,avatars');
  await choose('Clear');
  expect([await option('font-scale'), await option('key'), await option('dir-name-depth'), await option('hide')]).toEqual(['1.2', 'true', '2', 'bloom,avatars']);
  await choose('Calm');
  expect([await option('seconds-per-day'), await option('time-scale'), await option('max-user-speed'), await option('disable-auto-rotate')]).toEqual(['auto', '0.5', '250', 'true']);
  await choose('Default');
  expect([await option('bloom-intensity'), await option('seconds-per-day'), await option('time-scale'), await option('hide')]).toEqual(['0.75', 'auto', '1', 'bloom,avatars']);
  // The automatic font scale again: 1 for an 800 px tall page.
  expect(await option('font-scale')).toBe('1');

  // A mouse the viewer hides stays hidden whatever the style, with the progress bar Gource hides with it, and
  // each style still shows as itself.
  await page.locator('#control-panel [data-hide="mouse"]').evaluate((e) => (e as HTMLInputElement).click());
  await expect.poll(() => option('hide')).toBe('progress,bloom,mouse,avatars');
  await expect(style.getByRole('radio', { name: 'Default', exact: true })).toBeChecked();
  await choose('Calm');
  expect(await option('hide')).toBe('filenames,progress,bloom,mouse,avatars');
  await choose('Clear');
  expect(await option('hide')).toBe('progress,bloom,mouse,avatars');
  await choose('Default');
  expect(await option('hide')).toBe('progress,bloom,mouse,avatars');

  // The recording's planner takes each style's options.
  await page.locator('.record-btn').click();
  const dialog = page.getByRole('dialog', { name: 'Record video' });
  await expect(dialog.locator('#rec-presets')).toBeVisible({ timeout: 30_000 });
  for (const label of ['Calm', 'Clear', 'Abstract', 'Default']) {
    await dialog.locator('#rec-presets').selectOption({ label });
    expect(await page.evaluate(() => window.__record!.plan() !== null), label).toBe(true);
    await expect(dialog.locator('.rec-estimate'), label).toContainText('About');
  }
});

/** The canvas as a PNG data URL: one more render, read back in the same task. */
const canvasPng = (page: Page) =>
  page.evaluate(() => {
    window.__gource!.step(0);
    return document.querySelector<HTMLCanvasElement>('.gource-canvas')!.toDataURL('image/png');
  });

/** How many pixels differ between two canvas images. */
const pixelsChanged = (page: Page, a: string, b: string) =>
  page.evaluate(
    async ([x, y]) => {
      const read = async (src: string) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d')!;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, c.width, c.height).data;
      };
      const [p, q] = [await read(x!), await read(y!)];
      if (p.length !== q.length) return -1;
      let n = 0;
      for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i] || p[i + 1] !== q[i + 1] || p[i + 2] !== q[i + 2]) n++;
      return n;
    },
    [a, b],
  );

test('custom avatars from the log are drawn, and the panel switch draws the log without them', async ({ page }) => {
  const log = readFileSync(new URL('./samples/avatars.log', import.meta.url), 'utf8');
  await openFixed(page, fragment({ src: '/samples/avatars.log' }));
  const run = () => page.evaluate(() => { window.__gource!.step(240); return window.__gource!.status(); });
  const shown = await run();
  expect(shown.avatars).toBe(4);
  expect(shown.avatar_users).toBeGreaterThan(0);
  const withAvatars = await canvasPng(page);

  // The panel's switch, clicked without moving the mouse over the scene.
  await page.getByRole('button', { name: 'Settings' }).evaluate((b) => (b as HTMLElement).click());
  await page.locator('#control-panel [data-hide="avatars"]').evaluate((e) => (e as HTMLInputElement).click());
  await expect.poll(() => page.evaluate(() => window.__gource!.app.get_option('hide'))).toBe('avatars');
  const hidden = await page.evaluate(() => { window.__gource!.step(0); return window.__gource!.status(); });
  expect(hidden.avatar_users).toBe(0);
  expect(hidden.ticks).toBe(shown.ticks);
  const withoutAvatars = await canvasPng(page);
  expect(await pixelsChanged(page, withAvatars, withoutAvatars)).toBeGreaterThan(0);

  // The same run of the log without its specs, and without the player's default faces, draws the same frame.
  await page.route('**/samples/avatars-stripped.log', (route) =>
    route.fulfill({ contentType: 'text/plain', body: log.replace(/\|\|avatar=[^\n]*/g, '') }),
  );
  await openFixed(page, fragment({ src: '/samples/avatars-stripped.log', 'o.avatar-faces': 'false' }));
  const plain = await run();
  expect(plain.avatars).toBe(0);
  expect(plain.ticks).toBe(shown.ticks);
  expect(await pixelsChanged(page, withoutAvatars, await canvasPng(page))).toBe(0);
});

test('the engine and the browser encoder record a log to an MP4', async ({ page }) => {
  test.setTimeout(120_000);
  await openFixed(page, fragment({ src: '/samples/ai-coauthors.log' }));
  await expect(page.locator('.record-btn')).toHaveAttribute('aria-disabled', 'false');
  await page.locator('.record-btn').click();
  const dialog = page.getByRole('dialog', { name: 'Record video' });
  await expect(dialog.locator('.rec-encoder')).toContainText('H.264', { timeout: 30_000 });
  await dialog.locator('input[name="rec-size"][value="1280x720"]').check();
  await dialog.locator('input[name="rec-fps"][value="30"]').check();
  await dialog.locator('#rec-in-max').fill('1');
  await page.evaluate(() => { window.__recordTest!.sink = 'blob'; });
  await page.locator('.rec-start').click();
  await page.waitForFunction(() => ['done', 'failed', 'cancelled'].includes(window.__record?.state() ?? ''), undefined, { timeout: 90_000 });
  const recorded = await page.evaluate(async () => {
    const data = new Uint8Array(await window.__record!.output()!.arrayBuffer());
    const view = new DataView(data.buffer);
    const boxes: string[] = [];
    for (let offset = 0; offset + 8 <= data.length;) {
      const size = view.getUint32(offset);
      boxes.push(String.fromCharCode(...data.slice(offset + 4, offset + 8)));
      if (size < 8) break;
      offset += size;
    }
    return { state: window.__record!.state(), error: window.__record!.error(), frames: window.__record!.frames(), bytes: data.length, boxes };
  });
  expect(recorded.error).toBeNull();
  expect(recorded.state).toBe('done');
  expect(recorded.frames).toBe(30);
  expect(recorded.bytes).toBeGreaterThan(1000);
  expect(recorded.boxes).toEqual(expect.arrayContaining(['ftyp', 'moov', 'mdat']));
});

test('a browser without WebGL2 is told the visualisation could not start', async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      if (type === 'webgl2') return null;
      return (original as (...a: unknown[]) => unknown).call(this, type, ...rest);
    } as typeof original;
  });
  await page.goto(`${o.player}/${fragment({ src: `${o.logs}/no-webgl.log` })}`);
  await expectState(page, 'failed');
  await expect(page.locator('.player-banner')).toContainText('could not start');
  await expect(page.locator('.player-file-input')).toBeAttached();
});
