// SPDX-License-Identifier: GPL-3.0-or-later

// What a release build leaves out and keeps: built the way release.yml builds it, with no test setting, then opened
// with every test switch in its address.

import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const WASM = fileURLToPath(new URL('../../../packages/viewer/src/wasm/gource_web_bg.wasm', import.meta.url));
const LOG = '1704067200|Alice|A|/src/a.rs\n';
const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.ttf': 'font/ttf', '.png': 'image/png' };

test.skip(!existsSync(WASM), 'needs scripts/build-web.sh');

test('a release build has no test hooks or sample logs, ignores the test switches, and links the source it names', async ({ page }) => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), 'gource-player-release-'));
  const { GOURCE_PLAYER_SENDERS: _s, GOURCE_PLAYER_SOURCES: _l, GOURCE_PLAYER_TEST_BUILD: _t, VITE_E2E_HOOKS: _h, ...env } = process.env;
  let server: Server | undefined;
  try {
    // These builds use separate temporary outputs and can run beside other spec fixtures.
    execFileSync('pnpm', ['exec', 'vite', 'build', '--bypass-lock', '--outDir', dir, '--emptyOutDir'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: { ...env, GOURCE_SOURCE_REF: 'v9.9.9-test', GOURCE_REPO_URL: 'https://example.org/acme/gource' },
      stdio: 'pipe',
    });
    expect(existsSync(join(dir, 'samples'))).toBe(false);
    for (const file of ['_headers', 'index.html', 'COPYING.txt', 'THIRD_PARTY_LICENSES.txt', 'fonts/FreeSans.ttf', 'avatars/catalogue.json', 'avatars/base.png', 'avatars/parts/head/crown.png', 'avatars/ai/shades.png']) expect(existsSync(join(dir, file)), file).toBe(true);
    const code = readdirSync(join(dir, 'assets')).filter((name) => name.endsWith('.js')).map((name) => readFileSync(join(dir, 'assets', name), 'utf8')).join('\n');
    expect(code).toContain('https://example.org/acme/gource');
    expect(code).toContain('v9.9.9-test');
    // The switches are gone. What they would turn on stays as dead code: the recording's hooks (src/record/hooks.ts) and the
    // placeholder engine's chunk, which `?mock` reaches only in a test build (src/main.ts).
    for (const hook of [/__gource\b/, /mock-record/, /fixed-dt/]) expect(code, String(hook)).not.toMatch(hook);
    const headers = readFileSync(join(dir, '_headers'), 'utf8');
    expect(headers).not.toContain('127.0.0.1');
    // A shared link's preview: this build names no hosted site, so it has no picture and no rule for search engines.
    const html = readFileSync(join(dir, 'index.html'), 'utf8');
    expect(html).toContain('<title>Gource player</title>');
    expect(html).toContain('<meta property="og:title" content="Watch a project&#39;s history grow">');
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    for (const absent of ['og:image', 'og:site_name', 'name="robots"', 'gource.online/og.jpg']) expect(html, absent).not.toContain(absent);

    // A build for the hosted site, as release.yml makes it: that site's picture, and no search results.
    const hosted = mkdtempSync(join(tmpdir(), 'gource-player-hosted-'));
    try {
      execFileSync('pnpm', ['exec', 'vite', 'build', '--bypass-lock', '--outDir', hosted, '--emptyOutDir'], {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        env: { ...env, GOURCE_PLAYER_SENDERS: 'https://pages.example.org https://staging.gource.online https://gource.online', GOURCE_SOURCE_REF: 'v9.9.9-test' },
        stdio: 'pipe',
      });
      const page = readFileSync(join(hosted, 'index.html'), 'utf8');
      expect(page).toContain('<title>Gource player</title>');
      expect(page).toContain('<meta property="og:image" content="https://staging.gource.online/og.jpg">');
      expect(page).toContain('<meta property="og:site_name" content="Gource Online">');
      expect(page).toContain('<meta name="twitter:card" content="summary_large_image">');
      expect(page).toContain('<meta name="robots" content="noindex">');
      // The same files as any release build: the hosted deployment checks the list.
      const files = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(root.length + 1).replace(/-[A-Za-z0-9_-]{8}\./, '.')).sort();
      expect(files(hosted)).toEqual(files(dir));
    } finally {
      rmSync(hosted, { recursive: true, force: true });
    }

    const policy = /^ {2}Content-Security-Policy: (.+)$/m.exec(headers)![1]!;
    const requested: string[] = [];
    // Hold wasm until both PNGs are requested. Test ordering, not elapsed time.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    server = createServer(async (req, res) => {
      const path = new URL(req.url!, 'http://x').pathname;
      requested.push(path);
      if (path.endsWith('.wasm')) await held;
      res.setHeader('Content-Security-Policy', policy);
      if (path === '/same.log') { res.setHeader('Content-Type', 'text/plain'); res.end(LOG); return; }
      try {
        const body = readFileSync(join(dir, normalize(path === '/' ? 'index.html' : path)));
        res.setHeader('Content-Type', MIME[extname(path === '/' ? 'index.html' : path)] ?? 'application/octet-stream');
        res.end(body);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // Observe actual WebGL uploads before the first draw, including channel layout.
    await page.addInitScript(() => {
      const gl = WebGL2RenderingContext.prototype;
      const uploads: string[] = [];
      gl.texImage2D = new Proxy(gl.texImage2D, {
        apply(target, context, args) {
          if (args[8] instanceof Uint8Array) uploads.push([args[3], args[4], args[6], args[8].length].join('/'));
          return Reflect.apply(target, context, args);
        },
      });
      gl.drawElements = new Proxy(gl.drawElements, {
        apply(target, context, args) {
          document.documentElement.dataset.firstUploads ??= uploads.join(',');
          return Reflect.apply(target, context, args);
        },
      });
    });
    try {
      await page.goto(`${origin}/?mock=1&mock-record=1&fixed-dt=0.0166667#src=${encodeURIComponent('/same.log')}`, { waitUntil: 'domcontentloaded' });
      await expect.poll(() => requested.some(path => path.endsWith('.wasm')), { timeout: 20_000 }).toBe(true);
      const requestedAtlases = () => ['avatars', 'decorations'].filter(name =>
        requested.some(path => path.startsWith('/assets/' + name + '-') && path.endsWith('.png')));
      await expect.poll(requestedAtlases, { timeout: 10_000 }).toEqual(['avatars', 'decorations']);
    } finally {
      release();
    }
    await expect(page.locator('main[data-screen="viewer"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.seek')).toBeEnabled({ timeout: 30_000 });
    const globals = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      return ['__gource', '__gourceMock', '__record', '__recordTest', '__recordSink'].filter((name) => w[name] !== undefined);
    });
    expect(globals).toEqual([]);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.firstUploads?.split(','))).toEqual(
      expect.arrayContaining(['512/384/6410/393216', '256/256/6408/262144']), // LUMINANCE_ALPHA and RGBA
    );
    for (const name of ['avatars', 'decorations']) {
      const matches = requested.filter(path => new RegExp('^/assets/' + name + '-[A-Za-z0-9_-]{8}\\.png$').test(path));
      expect(matches).toHaveLength(1);
      expect(readFileSync(join(dir, matches[0]!)).equals(readFileSync(new URL('../../../data/' + name + '.png', import.meta.url)))).toBe(true);
    }
    // Missing or mismatched files must surface a startup error before playback.
    await page.route('**/assets/avatars-*.png', route => route.fulfill({ status: 404 }));
    await page.goto(`${origin}/?missing=1#src=/same.log`);
    await expect(page.getByText(/Cannot load avatars atlas.*404/)).toBeVisible({ timeout: 20_000 });
    await page.unroute('**/assets/avatars-*.png');
    // The same page can retry after a failed request without a new wasm instance.
    await page.locator('.player-file-input').setInputFiles({ name: 'retry.log', mimeType: 'text/plain', buffer: Buffer.from(LOG) });
    await expect(page.locator('.seek')).toBeEnabled({ timeout: 30_000 });
    await page.route('**/assets/decorations-*.png', route => route.fulfill({
      contentType: 'image/png', body: readFileSync(new URL('../../../data/avatars.png', import.meta.url)),
    }));
    await page.goto(`${origin}/?mismatch=1#src=/same.log`);
    await expect(page.getByText(/Cannot load decorations atlas.*this engine needs/)).toBeVisible({ timeout: 20_000 });

    expect(requested.filter((path) => /mock/.test(path))).toEqual([]);
    expect((await page.request.get(`${origin}/samples/file-removal.log`)).status()).toBe(404);
  } finally {
    if (server) { server.closeAllConnections(); await new Promise((done) => server!.close(done)); }
    rmSync(dir, { recursive: true, force: true });
  }
});
