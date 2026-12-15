// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { installAtlases } from '../packages/viewer/src/engine/png.mjs';
import { decodePng } from './avatars/png.mjs';

test('browser atlas decoder retains every straight-alpha byte and awaits both files', async t => {
  const installed = [];
  const mod = {
    install_atlas(name, width, height, pixels) {
      const original = decodePng(readFileSync(new URL('../data/' + name + '.png', import.meta.url)));
      assert.equal(width, original.width);
      assert.equal(height, original.height);
      assert.deepEqual(pixels, original.pixels);
      installed.push(name);
    },
  };
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    return new Response(readFileSync(new URL('../data/' + path, import.meta.url)));
  });
  await installAtlases(mod, 'avatars.png', 'decorations.png');
  assert.deepEqual(installed.sort(), ['avatars', 'decorations']);
});

test('a failed startup observes both failure orders and leaves no late installs on retry', async t => {
  const installed = [];
  const mod = { install_atlas: name => installed.push(name) };
  const png = name => new Response(readFileSync(new URL('../data/' + name + '.png', import.meta.url)));
  const fetch = t.mock.method(globalThis, 'fetch', png);
  for (const wasmFirst of [true, false]) {
    const wasm = Promise.withResolvers();
    const avatar = Promise.withResolvers();
    fetch.mock.mockImplementationOnce(() => avatar.promise);
    const attempt = installAtlases(mod, 'avatars', 'decorations', wasm.promise);
    const rejected = assert.rejects(attempt, /wasm failed/);
    const failWasm = () => wasm.reject(new Error('wasm failed'));
    const failAvatar = () => avatar.reject(new Error('atlas failed'));
    const [first, second] = wasmFirst ? [failWasm, failAvatar] : [failAvatar, failWasm];
    first();
    await setImmediate();
    second();
    await rejected;
    assert.deepEqual(installed, []);
  }
  await installAtlases(mod, 'avatars', 'decorations', Promise.resolve());
  assert.deepEqual(installed.sort(), ['avatars', 'decorations']);
  assert.equal(fetch.mock.callCount(), 6);
});

for (const overlap of [false, true]) {
  test(`two wasm installers share one atlas acquisition (${overlap ? 'overlapping' : 'sequential'})`, async t => {
    const requests = [];
    const ready = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', async url => {
      if (requests.includes(url)) return new Response(null, { status: 503 });
      requests.push(url);
      const name = url.split('/').pop();
      return new Response(readFileSync(new URL('../data/' + name, import.meta.url)));
    });
    const urls = ['avatars.png', 'decorations.png'].map(file => `${overlap}/${file}`);
    const seen = [];
    const installer = label => ({
      install_atlas(name, width, height, pixels) {
        const original = decodePng(readFileSync(new URL('../data/' + name + '.png', import.meta.url)));
        assert.deepEqual(pixels, original.pixels);
        pixels.fill(0); // A caller cannot mutate the next installer's source.
        seen.push(label + '/' + name);
      },
    });
    const playback = installAtlases(installer('play'), ...urls, ready.promise);
    assert.deepEqual(requests, urls);
    if (!overlap) {
      ready.resolve();
      await playback;
    }
    const recording = installAtlases(installer('record'), ...urls);
    ready.resolve();
    await Promise.all([playback, recording]);
    assert.deepEqual(seen.sort(), ['play/avatars', 'play/decorations', 'record/avatars', 'record/decorations']);
  });
}

test('a rejected pixel checksum evicts the pair for same-page retry', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async path =>
    new Response(readFileSync(new URL('../data/' + path.split('/').pop(), import.meta.url))));
  const install = mod => installAtlases(mod, 'retry/avatars.png', 'retry/decorations.png');
  await assert.rejects(install({ install_atlas() { throw new Error('checksum mismatch'); } }), /checksum mismatch/);
  const installed = [];
  await install({ install_atlas: name => installed.push(name) });
  assert.equal(fetch.mock.callCount(), 4);
  assert.deepEqual(installed.sort(), ['avatars', 'decorations']);
});

test('a failed download permits retry while the other wasm module is still starting', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async path =>
    new Response(readFileSync(new URL('../data/' + path.split('/').pop(), import.meta.url))));
  fetch.mock.mockImplementationOnce(() => new Response(null, { status: 503 }));
  const slow = Promise.withResolvers();
  const install = ready => installAtlases({ install_atlas() {} }, 'slow/avatars.png', 'slow/decorations.png', ready);
  const failed = assert.rejects(install(slow.promise), /503/);
  await assert.rejects(install(), /503/);
  try {
    await install();
  } finally {
    slow.resolve();
    await failed;
  }
  await install();
  assert.equal(fetch.mock.callCount(), 4);
});
