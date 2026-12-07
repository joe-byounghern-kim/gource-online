// SPDX-License-Identifier: GPL-3.0-or-later
// The avatar asset pipeline (scripts/avatars): the committed atlas and catalogue files are what the part sources
// give, and the rasteriser keeps to its restricted SVG profile.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { facePool, readCatalogue } from './avatars/build.mjs';
import { decodePng } from './avatars/png.mjs';
import { rasterise, readSource } from './avatars/svg.mjs';

test('the generated avatar files match data/avatars', () => {
  execFileSync(process.execPath, [new URL('./avatars/build.mjs', import.meta.url).pathname, '--check'], { stdio: 'pipe' });
});

test('the contact sheet draws every part and accessory, an accessory without art included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avatar-sheet-'));
  try {
    const out = join(dir, 'sheet.png');
    execFileSync(process.execPath, [new URL('./avatars/build.mjs', import.meta.url).pathname, '--check', '--sheet', out], { stdio: 'pipe' });
    const png = decodePng(readFileSync(out));
    const cat = readCatalogue();
    assert.ok(cat.accessories.some((a) => !a.art), 'the catalogue has an accessory without art');
    // One row per part slot, one for the hair colours, and the accessories twelve to a row, each 192x256.
    const rows = 5 + 1 + Math.ceil(cat.accessories.length / 12);
    assert.equal(png.height, rows * 256);
    assert.equal(png.width % 192, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the catalogue has enough of everything', () => {
  const cat = readCatalogue();
  for (const slot of ['top', 'eyes', 'mouth', 'face', 'body']) {
    assert.ok(cat.parts.filter((p) => p.slot === slot).length >= 8, slot);
  }
  assert.ok(cat.accessories.length >= 16 && cat.accessories.length <= 32);
  assert.ok(cat.hair.length >= 8);
});

const svg = (body, attrs = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"${attrs}><title>T</title>${body}</svg>`;

test('the rasteriser is deterministic and grey only', () => {
  const src = readSource(svg('<circle cx="4" cy="4" r="3" fill="#808080"/>'), 't');
  const a = rasterise(src, 8, 8);
  const b = rasterise(src, 8, 8);
  assert.deepEqual(a.L, b.L);
  assert.deepEqual(a.A, b.A);
  assert.ok(a.A[4 * 8 + 4] === 1 && a.A[0] === 0);
  assert.throws(() => rasterise(readSource(svg('<circle cx="4" cy="4" r="3" fill="#ff0000"/>'), 't'), 8, 8), /grey/);
});

test('the rasteriser refuses what its profile does not cover', () => {
  for (const body of [
    '<circle cx="4" cy="4" r="3" fill="#808080" filter="url(#f)"/>',
    '<text x="1" y="5">a</text>',
    '<image href="x.png"/>',
    '<path d="M0 0 L8 8" stroke="#808080" stroke-dasharray="1 1"/>',
  ]) {
    assert.throws(() => rasterise(readSource(svg(body), 't'), 8, 8), undefined, body);
  }
});

test('the default face pool is frozen: adding or reordering parts never changes it', () => {
  const cat = readCatalogue();
  const json = JSON.parse(readFileSync(new URL('../data/avatars/default-faces.json', import.meta.url), 'utf8'));
  const ids = (pool) => Object.fromEntries(Object.entries(pool.slots).map(([slot, list]) => [slot, list.map((e) => [e.id, e.weight])]));
  const before = ids(facePool(cat, json));
  // A new part in every slot, first in catalogue order, and the catalogue reversed.
  const grown = {
    ...cat,
    parts: [...['top', 'eyes', 'mouth', 'face', 'body'].map((slot) => ({ id: 'new-part', slot, weight: 0 })), ...cat.parts].reverse(),
    hair: [{ id: 'new-colour' }, ...cat.hair].reverse(),
  };
  assert.deepEqual(ids(facePool(grown, json)), before);
  // An id the catalogue lost, or a repeated one, fails the build.
  assert.throws(() => facePool({ ...cat, parts: cat.parts.filter((p) => p.id !== 'curly') }, json), /no curly/);
  assert.throws(() => facePool(cat, { ...json, top: [...json.top, ['short', 1]] }), /twice/);
});

test('only a no-<slot> accessory may have no art', () => {
  const cat = readCatalogue();
  const artless = cat.accessories.filter((a) => !a.art).map((a) => a.id);
  assert.deepEqual(artless, ['no-eyewear']);
});
