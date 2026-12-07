// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, test } from '@playwright/test';
import { AVATAR_CATALOGUE } from '@gource-online/protocol';

import { AVATAR_CATALOGUE_PATH, avatarCatalogueJson, headersFor, playerConfig, playerCsp, playerHeaders } from '../../src/headers';
import { staticAssets } from '../../../../scripts/avatars/build.mjs';

test('with no settings the player takes no log from elsewhere and cannot be embedded', () => {
  const config = playerConfig({});
  expect(config).toEqual({ senders: [], sources: [] });
  const csp = playerCsp(config);
  expect(csp).toContain("connect-src 'self';");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("form-action 'none'");
});

test('senders may embed the player and sources may serve it a log, and nothing else is widened', () => {
  const config = playerConfig({ senders: 'https://gource.online  https://example.com', sources: 'https://logs.gource.online' });
  const csp = playerCsp(config);
  expect(csp).toContain("connect-src 'self' https://logs.gource.online;");
  expect(csp).toContain('frame-ancestors https://gource.online https://example.com;');
  expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval';");
  expect(csp).toContain("default-src 'none';");
  const headers = playerHeaders(config);
  expect(headers).toMatch(/^\/\*\n/);
  expect(headers).toContain('  Cross-Origin-Opener-Policy: unsafe-none\n');
  expect(headers).toContain('  Referrer-Policy: no-referrer\n');
});

test('origins are exact HTTPS origins; loopback only when asked', () => {
  for (const bad of ['http://gource.online', 'https://gource.online/', 'https://*.gource.online', "'self'", 'https://a.test;script-src', 'http://127.0.0.1:5000']) {
    expect(() => playerConfig({ senders: bad }), bad).toThrow();
    expect(() => playerConfig({ sources: bad }), bad).toThrow();
  }
  expect(playerConfig({ senders: 'http://127.0.0.1:5000', loopback: '1' }).senders).toEqual(['http://127.0.0.1:5000']);
});

test('the avatar files are public: any page may read and embed them, and only they get those headers', () => {
  const headers = playerHeaders(playerConfig({}));
  expect(headers).toContain('\n/avatars/*\n  ! Cross-Origin-Resource-Policy\n  Cross-Origin-Resource-Policy: cross-origin\n  Access-Control-Allow-Origin: *\n');
  const page = new Map(headersFor(headers, '/index.html'));
  expect(page.has('Access-Control-Allow-Origin')).toBe(false);
  expect(page.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  expect(page.get('X-Content-Type-Options')).toBe('nosniff');
  expect(new Map(headersFor(headers, '/avatarsx/a.png')).get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  for (const path of [`/${AVATAR_CATALOGUE_PATH}`, '/avatars/parts/head/crown.png', '/avatars/base.png']) {
    const asset = new Map(headersFor(headers, path));
    expect(asset.get('Access-Control-Allow-Origin'), path).toBe('*');
    // replaced, never joined into `same-origin, cross-origin`
    expect(asset.get('Cross-Origin-Resource-Policy'), path).toBe('cross-origin');
    // and every other header of every path, once
    expect(asset.get('Content-Security-Policy')).toBe(page.get('Content-Security-Policy'));
    expect(asset.size).toBe(page.size + 1);
  }
  expect(JSON.parse(avatarCatalogueJson())).toEqual(AVATAR_CATALOGUE);
});

test('the static render files are the catalogue and every image it names, as grey+alpha PNGs', () => {
  const files = staticAssets();
  expect(Buffer.from(files.get('catalogue.json')!).toString('utf8')).toBe(avatarCatalogueJson());
  const named = new Set([AVATAR_CATALOGUE.avatar.image, ...AVATAR_CATALOGUE.items.flatMap((i) => (i.image ? [i.image] : [])),
    ...AVATAR_CATALOGUE.aiDefaults.map((d) => d.image)]);
  expect(new Set([...files.keys()].filter((p) => p !== 'catalogue.json'))).toEqual(named);
  let total = 0;
  for (const [path, data] of files) {
    total += data.byteLength;
    if (!path.endsWith('.png')) continue;
    // PNG signature, then IHDR: 8-bit grey+alpha (colour type 4)
    expect(Buffer.from(data.subarray(1, 4)).toString('ascii'), path).toBe('PNG');
    expect([data[24], data[25]], path).toEqual([8, 4]);
  }
  // Size budget for everything under /avatars/ (fetched on demand by editors, never by the player itself).
  expect(total).toBeLessThan(400 * 1024);
});
