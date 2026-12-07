#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later

// The avatar asset pipeline (docs/features/custom-avatars.md, section 10). Reads the part sources in data/avatars
// and writes everything generated from them:
//
//   data/avatars.png                               the atlas: 8-bit grey+alpha, 64 px cells (32 px for eyes, mouth, face, body)
//   crates/gource-core/src/avatar/catalogue.rs      ids, slots, names, colours and the default face pool
//   crates/gource-render/src/avatar_atlas.rs        each part's atlas cell and anchor on the avatar
//   packages/protocol/src/avatar-catalogue.ts       the public catalogue (MIT), served by the player as JSON
//
// and, for the player build only (`staticAssets`, never committed), the static render files under /avatars/: the
// catalogue as JSON, the base figure and every part, accessory and default AI decoration as a grey+alpha PNG.
//
// Adding a part is adding one SVG file: no code changes. Deterministic: no randomness, no timestamps, and the
// rasteriser (svg.mjs) is ours, so every machine writes the same pixels.
//
//   node scripts/avatars/build.mjs               write every file
//   node scripts/avatars/build.mjs --check       fail if a generated file is not what the sources give
//   node scripts/avatars/build.mjs --sheet P     also write a contact sheet of every part on the avatar to P

import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from './png.mjs';
import { rasterise, readSource } from './svg.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(ROOT, 'data', 'avatars');
const OUT = {
  png: join(ROOT, 'data', 'avatars.png'),
  core: join(ROOT, 'crates', 'gource-core', 'src', 'avatar', 'catalogue.rs'),
  render: join(ROOT, 'crates', 'gource-render', 'src', 'avatar_atlas.rs'),
  ts: join(ROOT, 'packages', 'protocol', 'src', 'avatar-catalogue.ts'),
};

/** The avatar graphic every anchor is relative to (data/user.png). */
export const AVATAR_W = 384, AVATAR_H = 512;
const COLS = 8, CELL = 64, GUTTER = 4;
/**
 * Slots whose cells are a quarter of a cell, four to a cell: the eyes, mouth and face are small on the avatar, and the
 * body details are flat light shapes that read at 24 px. It keeps the atlas, embedded raw in the wasm, at 512x384.
 */
const SMALL_SLOTS = new Set(['eyes', 'mouth', 'face', 'body']);
const SMALL = CELL / 2;

/** The catalogue revision: append-only, raised whenever an item is added or deprecated. Every item's `since` is at most this. */
export const REVISION = 1;
/** Base-figure pixels per static PNG pixel is 1 / STATIC_SCALE. */
const STATIC_SCALE = 0.5;
/** The base figure's colour in a static render without a tint (the engine uses a name hash there). */
const NEUTRAL = '9aa0a6';

/** Part slots in spec text order; `draw` is the order the renderer layers them in. */
export const PART_SLOTS = [
  { id: 'top', rust: 'Top', name: 'Hair', draw: 4 },
  { id: 'eyes', rust: 'Eyes', name: 'Eyes', draw: 3 },
  { id: 'mouth', rust: 'Mouth', name: 'Mouth', draw: 2 },
  { id: 'face', rust: 'Face', name: 'Face', draw: 1 },
  { id: 'body', rust: 'Body', name: 'Body', draw: 0 },
];
export const ACCESSORY_SLOTS = [
  { id: 'head', rust: 'Head', name: 'Head' },
  { id: 'eyewear', rust: 'Eyewear', name: 'Eyewear' },
  { id: 'neck', rust: 'Neck', name: 'Neck' },
  { id: 'chest', rust: 'Chest', name: 'Chest' },
];
/** Default rim (avatar pixels) per slot, when a source sets no data-rim. */
const RIM = { top: 4, eyes: 0, mouth: 0, face: 0, body: 0, accessory: 5 };
/** Parts of these slots keep only what lies on the avatar graphic unless their source says otherwise. */
const CLIP = { body: 'avatar' };
const ID = /^[a-z][a-z0-9-]{0,23}$/;
const HEX6 = /^[0-9a-f]{6}$/;
const FILE = /^(\d{2,3})-([a-z][a-z0-9-]*)\.svg$/;

function fail(msg) {
  throw new Error(msg);
}

function sources(dir) {
  const path = join(SRC, dir);
  const names = readdirSync(path).filter((n) => n.endsWith('.svg')).sort();
  const seen = new Set();
  return names.map((file) => {
    const m = FILE.exec(file) ?? fail(`data/avatars/${dir}/${file}: name it NN-id.svg`);
    const id = m[2];
    if (!ID.test(id)) fail(`data/avatars/${dir}/${file}: id must match ${ID}`);
    if (seen.has(id)) fail(`data/avatars/${dir}: id ${id} twice`);
    seen.add(id);
    const where = `data/avatars/${dir}/${file}`;
    const source = readSource(readFileSync(join(path, file), 'utf8'), where);
    const name = source.title ?? fail(`${where}: needs a <title> (the display name)`);
    const [x, y, w, h] = source.viewBox;
    const art = source.root.children.some((n) => !['title', 'desc', 'metadata'].includes(n.name));
    if (source.data.weight !== undefined) fail(`${where}: default face weights are in data/avatars/default-faces.json; remove data-weight`);
    const rim = source.data.rim === undefined ? null : Number(source.data.rim);
    if (rim !== null && !(rim >= 0 && rim <= 20)) fail(`${where}: data-rim must be 0..20 avatar pixels`);
    const clip = source.data.clip ?? null;
    if (clip !== null && clip !== 'avatar') fail(`${where}: data-clip may only be avatar`);
    const since = Number(source.data.since ?? 1);
    if (!Number.isInteger(since) || since < 1 || since > REVISION) fail(`${where}: data-since must be 1..${REVISION} (REVISION in build.mjs)`);
    const deprecated = source.data.deprecated === 'true';
    return { id, file: where, source, name, art, rim, clip, since, deprecated, anchor: [x, y, w, h], rect: [x / AVATAR_W, y / AVATAR_H, (x + w) / AVATAR_W, (y + h) / AVATAR_H], data: source.data };
  });
}

function colourOf(entry, allowHair) {
  const c = entry.data.colour ?? fail(`${entry.file}: needs data-colour`);
  if (c === 'hair' && allowHair) return 'hair';
  if (!HEX6.test(c)) fail(`${entry.file}: data-colour must be rrggbb in lower case${allowHair ? ' or hair' : ''}`);
  return c;
}

export function readCatalogue() {
  const parts = [];
  for (const slot of PART_SLOTS) {
    const list = sources(slot.id);
    if (list.length === 0) fail(`data/avatars/${slot.id}: no parts`);
    if (list.length > 255) fail(`data/avatars/${slot.id}: more than 255 parts`);
    for (const e of list) {
      if (e.data.slot !== undefined) fail(`${e.file}: a part's slot is its folder; remove data-slot`);
      parts.push({ ...e, slot: slot.id, colour: colourOf(e, true), rim: e.rim ?? RIM[slot.id], clip: e.clip ?? CLIP[slot.id] ?? null });
    }
  }
  const accessories = sources('accessories').map((e) => {
    const slot = ACCESSORY_SLOTS.find((s) => s.id === e.data.slot) ?? fail(`${e.file}: data-slot must be one of ${ACCESSORY_SLOTS.map((s) => s.id).join(', ')}`);
    // An accessory without art takes its slot and draws nothing: `no-eyewear` keeps the default AI shades away.
    if (!e.art && !/^no-[a-z]+$/.test(e.id)) fail(`${e.file}: an accessory needs art, unless it is a no-<slot> accessory`);
    if (!e.art && e.id !== `no-${e.data.slot}`) fail(`${e.file}: an accessory without art is named no-<its slot>`);
    if (!e.art && e.data.colour !== undefined) fail(`${e.file}: an accessory without art has no colour; remove data-colour`);
    return { ...e, slot: slot.id, colour: e.art ? colourOf(e, false) : null, rim: e.rim ?? RIM.accessory };
  });
  if (accessories.length > 32) fail('data/avatars/accessories: more than 32 accessories (the engine keeps them in a u32)');
  const hair = JSON.parse(readFileSync(join(SRC, 'hair-colours.json'), 'utf8'));
  const seen = new Set();
  for (const h of hair) {
    if (!ID.test(h.id) || seen.has(h.id)) fail(`data/avatars/hair-colours.json: bad or repeated id ${h.id}`);
    seen.add(h.id);
    if (!HEX6.test(h.colour)) fail(`data/avatars/hair-colours.json: ${h.id} needs colour rrggbb in lower case`);
    if (typeof h.name !== 'string' || !h.name) fail(`data/avatars/hair-colours.json: ${h.id} needs a name`);
    if (h.weight !== undefined) fail(`data/avatars/hair-colours.json: ${h.id}: weights are in default-faces.json`);
  }
  if (hair.length === 0 || hair.length > 255) fail('data/avatars/hair-colours.json: 1 to 255 colours');
  const cat = { parts, accessories, hair };
  cat.pool = facePool(cat, JSON.parse(readFileSync(join(SRC, 'default-faces.json'), 'utf8')));
  for (const p of parts) p.weight = cat.pool.weights.get(`${p.slot}:${p.id}`) ?? 0;
  for (const h of hair) h.weight = cat.pool.weights.get(`hair:${h.id}`) ?? 0;
  return cat;
}

/** The default face pool's revision: a different pool is a new revision (and a new face hash key). */
export const FACE_POOL_REVISION = 1;

/**
 * The frozen default face pool (data/avatars/default-faces.json): per slot, `[id, weight]` in draw order. Every id
 * must be in the catalogue; the catalogue's other items, and its order, do not matter, so adding or reordering parts
 * never changes a face. Returns per slot the entries with their catalogue item, and the weights by `slot:id`.
 */
export function facePool(cat, json) {
  if (json.revision !== FACE_POOL_REVISION) fail(`data/avatars/default-faces.json: revision must be ${FACE_POOL_REVISION}`);
  const slots = {}, weights = new Map();
  for (const slot of [...PART_SLOTS.map((s) => s.id), 'hair']) {
    const list = json[slot];
    if (!Array.isArray(list) || list.length === 0) fail(`data/avatars/default-faces.json: ${slot} needs at least one entry`);
    const items = slot === 'hair' ? cat.hair : cat.parts.filter((p) => p.slot === slot);
    slots[slot] = list.map(([id, weight]) => {
      const item = items.find((i) => i.id === id) ?? fail(`data/avatars/default-faces.json: ${slot}: no ${id} in the catalogue`);
      if (!Number.isInteger(weight) || weight < 1 || weight > 255) fail(`data/avatars/default-faces.json: ${slot}: ${id}: weight 1..255`);
      if (weights.has(`${slot}:${id}`)) fail(`data/avatars/default-faces.json: ${slot}: ${id} twice`);
      weights.set(`${slot}:${id}`, weight);
      return { id, weight, item };
    });
  }
  return { slots, weights };
}

// ---------------------------------------------------------------------------------------------------------------
// The atlas

/**
 * Every part or accessory with art, in atlas order, with its place: `x`, `y` and `size` in atlas pixels. Full cells
 * (64 px) fill the rows first; then the small cells (32 px, `SMALL_SLOTS`) take the next cells four at a time.
 */
function cells(cat) {
  const list = [...cat.parts, ...cat.accessories].filter((e) => e.art);
  const big = list.filter((e) => !SMALL_SLOTS.has(e.slot)), small = list.filter((e) => SMALL_SLOTS.has(e.slot));
  big.forEach((e, i) => Object.assign(e, { size: CELL, x: (i % COLS) * CELL, y: Math.floor(i / COLS) * CELL }));
  small.forEach((e, j) => {
    const c = big.length + Math.floor(j / 4), q = j % 4;
    Object.assign(e, { size: SMALL, x: (c % COLS) * CELL + (q % 2) * SMALL, y: Math.floor(c / COLS) * CELL + Math.floor(q / 2) * SMALL });
  });
  list.cellCount = big.length + Math.ceil(small.length / 4);
  return list;
}

/** Draw `entry` on a `w` x `h` grid; `data-clip="avatar"` keeps only what lies on the avatar graphic. */
function draw(entry, w, h) {
  const out = rasterise(entry.source, w, h, { rim: entry.rim, where: entry.file });
  if (entry.clip === 'avatar') {
    const [bx, by, bw, bh] = entry.source.viewBox;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        out.A[y * w + x] *= avatarAlpha(bx + (x * bw) / w, by + (y * bh) / h, bx + ((x + 1) * bw) / w, by + ((y + 1) * bh) / h);
      }
    }
  }
  return out;
}

let userSat = null;
/** Mean alpha of data/user.png over the avatar-pixel rectangle (x0, y0)-(x1, y1), from a summed-area table. */
function avatarAlpha(x0, y0, x1, y1) {
  if (!userSat) {
    const user = decodePng(readFileSync(join(ROOT, 'data', 'user.png')));
    const W = user.width + 1;
    userSat = new Float64Array(W * (user.height + 1));
    for (let y = 0; y < user.height; y++) {
      let row = 0;
      for (let x = 0; x < user.width; x++) {
        row += user.pixels[(y * user.width + x) * 4 + 3] / 255;
        userSat[(y + 1) * W + x + 1] = userSat[y * W + x + 1] + row;
      }
    }
    userSat.w = W;
    userSat.h = user.height;
  }
  const W = userSat.w;
  // Sample at whole pixels: the integral of a piecewise-constant image, bilinear in the corners.
  const at = (x, y) => {
    x = Math.min(Math.max(x, 0), W - 1);
    y = Math.min(Math.max(y, 0), userSat.h);
    const xi = Math.floor(x), yi = Math.floor(y);
    const fx = x - xi, fy = y - yi;
    const s = (i, j) => userSat[Math.min(j, userSat.h) * W + Math.min(i, W - 1)];
    return s(xi, yi) * (1 - fx) * (1 - fy) + s(xi + 1, yi) * fx * (1 - fy) + s(xi, yi + 1) * (1 - fx) * fy + s(xi + 1, yi + 1) * fx * fy;
  };
  const area = (x1 - x0) * (y1 - y0);
  return area > 0 ? Math.min(1, Math.max(0, (at(x1, y1) - at(x0, y1) - at(x1, y0) + at(x0, y0)) / area)) : 0;
}

function drawCell(entry) {
  const size = entry.size, art = size - 2 * GUTTER;
  const { L, A } = draw(entry, art, art);
  const l = new Uint8Array(size * size), a = new Uint8Array(size * size);
  for (let y = 0; y < art; y++) {
    for (let x = 0; x < art; x++) {
      const i = (y + GUTTER) * size + x + GUTTER;
      a[i] = Math.round(A[y * art + x] * 255);
      l[i] = a[i] ? Math.round(L[y * art + x] * 255) : 0;
    }
  }
  bleed(l, a, size);
  return { l, a };
}

/**
 * Give every transparent texel of a cell the grey of its nearest painted one (breadth first), so filtering and
 * mipmaps never pull a dark edge into the art. The cell's 4 px gutter is part of this: it holds the extruded
 * edge colour at alpha 0, as the decoration atlas does.
 */
function bleed(l, a, size) {
  const done = new Uint8Array(size * size);
  let frontier = [];
  for (let i = 0; i < done.length; i++) if (a[i]) {
    done[i] = 1;
    frontier.push(i);
  }
  while (frontier.length) {
    const next = [];
    const sum = new Map();
    for (const i of frontier) {
      const x = i % size, y = (i / size) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const j = ny * size + nx;
        if (done[j]) continue;
        const s = sum.get(j) ?? [0, 0];
        s[0] += l[i];
        s[1]++;
        sum.set(j, s);
      }
    }
    for (const [j, [total, n]] of [...sum].sort((p, q) => p[0] - q[0])) {
      l[j] = Math.round(total / n);
      done[j] = 1;
      next.push(j);
    }
    frontier = next;
  }
}

/**
 * At most this many 64 px cells (a 512x2048 atlas): the atlas is embedded in the wasm module as raw texels, so its
 * height is exactly its rows of cells (WebGL 2 mipmaps any size).
 */
export const MAX_CELLS = 256;

function buildAtlas(list) {
  if (list.cellCount > MAX_CELLS) fail(`${list.cellCount} cells with art: at most ${MAX_CELLS} fit the atlas`);
  const height = Math.max(1, Math.ceil(list.cellCount / COLS)) * CELL;
  const width = COLS * CELL;
  const px = new Uint8Array(width * height * 2);
  for (const e of list) {
    const { l, a } = drawCell(e);
    for (let y = 0; y < e.size; y++) {
      for (let x = 0; x < e.size; x++) {
        const o = ((e.y + y) * width + e.x + x) * 2;
        px[o] = l[y * e.size + x];
        px[o + 1] = a[y * e.size + x];
      }
    }
  }
  return { width, height, px };
}

function cellUv(e, width, height) {
  const x0 = e.x + GUTTER, y0 = e.y + GUTTER, art = e.size - 2 * GUTTER;
  return [x0 / width, y0 / height, (x0 + art) / width, (y0 + art) / height];
}

// ---------------------------------------------------------------------------------------------------------------
// Generated code

const f32 = (v) => {
  const s = Number(v.toFixed(7)).toString();
  return s.includes('.') || s.includes('e') ? s : `${s}.0`;
};
const rgb = (hex) => `[0x${hex.slice(0, 2).toUpperCase()}, 0x${hex.slice(2, 4).toUpperCase()}, 0x${hex.slice(4, 6).toUpperCase()}]`;
const str = (s) => JSON.stringify(s);

function coreRs(cat) {
  const lines = [];
  lines.push('// SPDX-License-Identifier: GPL-3.0-or-later');
  lines.push('//');
  lines.push('// Generated by scripts/avatars/build.mjs from data/avatars, do not edit.');
  lines.push('');
  lines.push('//! The avatar catalogue: every part, hair colour and accessory the spec text');
  lines.push('//! names, in catalogue order (the order of the source files).');
  lines.push('');
  lines.push('use super::{AccessoryInfo, AccessorySlot, HairColour, PartColour, PartInfo, PartSlot};');
  lines.push('');
  lines.push(`/// Every part, grouped by slot in [\`PartSlot\`] order.`);
  lines.push('#[rustfmt::skip]');
  lines.push(`pub const PARTS: [PartInfo; ${cat.parts.length}] = [`);
  for (const p of cat.parts) {
    const slot = PART_SLOTS.find((s) => s.id === p.slot).rust;
    const colour = p.colour === 'hair' ? 'PartColour::Hair' : `PartColour::Fixed(${rgb(p.colour)})`;
    lines.push(`    PartInfo { id: ${str(p.id)}, name: ${str(p.name)}, slot: PartSlot::${slot}, colour: ${colour}, weight: ${p.weight}, art: ${p.art} },`);
  }
  lines.push('];');
  lines.push('');
  lines.push('/// `PARTS[start..end]` per [`PartSlot`].');
  lines.push('#[rustfmt::skip]');
  lines.push('pub const SLOT_PARTS: [(usize, usize); 5] = [');
  let start = 0;
  for (const slot of PART_SLOTS) {
    const n = cat.parts.filter((p) => p.slot === slot.id).length;
    lines.push(`    (${start}, ${start + n}), // ${slot.id}`);
    start += n;
  }
  lines.push('];');
  lines.push('');
  lines.push('/// The hair colours (`hair` in the spec text).');
  lines.push('#[rustfmt::skip]');
  lines.push(`pub const HAIR_COLOURS: [HairColour; ${cat.hair.length}] = [`);
  for (const h of cat.hair) lines.push(`    HairColour { id: ${str(h.id)}, name: ${str(h.name)}, colour: ${rgb(h.colour)}, weight: ${h.weight} },`);
  lines.push('];');
  lines.push('');
  lines.push(`/// The frozen default face pool (data/avatars/default-faces.json) revision.`);
  lines.push(`pub const FACE_POOL_REVISION: u32 = ${FACE_POOL_REVISION};`);
  lines.push('');
  lines.push('/// The default face pool: per [`PartSlot`], then the hair colour, `(index, weight)` in');
  lines.push('/// draw order, an index into [`PARTS`] (or [`HAIR_COLOURS`]). Frozen: adding or');
  lines.push('/// reordering catalogue items never changes it.');
  lines.push('#[rustfmt::skip]');
  lines.push('pub const FACE_POOL: [&[(u8, u8)]; 6] = [');
  for (const slot of [...PART_SLOTS.map((s) => s.id), 'hair']) {
    const list = slot === 'hair' ? cat.hair : cat.parts;
    lines.push(`    &[${cat.pool.slots[slot].map((e) => `(${list.indexOf(e.item)}, ${e.weight})`).join(', ')}], // ${slot}`);
  }
  lines.push('];');
  lines.push('');
  lines.push('/// The accessories; an accessory\'s index is its bit in `AvatarSpec::accessories`.');
  lines.push('#[rustfmt::skip]');
  lines.push(`pub const ACCESSORIES: [AccessoryInfo; ${cat.accessories.length}] = [`);
  for (const a of cat.accessories) {
    const slot = ACCESSORY_SLOTS.find((s) => s.id === a.slot).rust;
    lines.push(`    AccessoryInfo { id: ${str(a.id)}, name: ${str(a.name)}, slot: AccessorySlot::${slot}, colour: ${rgb(a.colour ?? '000000')}, art: ${a.art} },`);
  }
  lines.push('];');
  return lines.join('\n') + '\n';
}

function renderRs(cat, atlas) {
  const lines = [];
  lines.push('// SPDX-License-Identifier: GPL-3.0-or-later');
  lines.push('//');
  lines.push('// Generated by scripts/avatars/build.mjs from data/avatars, do not edit.');
  lines.push('');
  lines.push('//! Cells of the avatar atlas `data/avatars.png`: where each part and');
  lines.push('//! accessory of `gource_core::avatar::catalogue` is in the atlas, and the');
  lines.push('//! rectangle of the avatar quad it is drawn over.');
  lines.push('//!');
  lines.push(`//! ${atlas.width}x${atlas.height} grey+alpha (the backend uploads it as \`LUMINANCE_ALPHA\`), ${COLS} cells of`);
  lines.push(`//! ${CELL}x${CELL} px per row; eyes, mouth, face and body take ${SMALL}x${SMALL} px cells, four to a cell. Each cell`);
  lines.push(`//! has its art in the centre and a ${GUTTER} px gutter of extruded colour at alpha 0, so mip levels 0 to 2`);
  lines.push('//! never bleed into a neighbour.');
  lines.push('//! A cell\'s art is its source\'s view box stretched to the square; drawn over');
  lines.push('//! `rect` (the same view box as fractions of the 384x512 avatar) it is unstretched.');
  lines.push('');
  lines.push('/// Atlas width in pixels.');
  lines.push(`pub const AVATAR_ATLAS_WIDTH: u32 = ${atlas.width};`);
  lines.push('/// Atlas height in pixels.');
  lines.push(`pub const AVATAR_ATLAS_HEIGHT: u32 = ${atlas.height};`);
  lines.push('');
  lines.push('/// One part\'s or accessory\'s cell.');
  lines.push('#[derive(Copy, Clone, Debug, PartialEq)]');
  lines.push('pub struct AvatarCell {');
  lines.push('    /// The art area in the atlas, `(u0, v0, u1, v1)` with `v` down.');
  lines.push('    pub uv: [f32; 4],');
  lines.push('    /// Where it is drawn, `(u0, v0, u1, v1)` fractions of the avatar quad.');
  lines.push('    pub rect: [f32; 4],');
  lines.push('}');
  lines.push('');
  const cell = (e) => `AvatarCell { uv: [${cellUv(e, atlas.width, atlas.height).map(f32).join(', ')}], rect: [${e.rect.map(f32).join(', ')}] }`;
  lines.push('/// Per `catalogue::PARTS` entry; `None` for a part without art (such as `none`).');
  lines.push('#[rustfmt::skip]');
  lines.push(`pub const PART_CELLS: [Option<AvatarCell>; ${cat.parts.length}] = [`);
  for (const p of cat.parts) lines.push(`    ${p.art ? `Some(${cell(p)})` : 'None'}, // ${p.slot}:${p.id}`);
  lines.push('];');
  lines.push('');
  lines.push('/// Per `catalogue::ACCESSORIES` entry; `None` for one without art (`no-eyewear`).');
  lines.push('#[rustfmt::skip]');
  lines.push(`pub const ACCESSORY_CELLS: [Option<AvatarCell>; ${cat.accessories.length}] = [`);
  for (const a of cat.accessories) lines.push(`    ${a.art ? `Some(${cell(a)})` : 'None'}, // ${a.id}`);
  lines.push('];');
  return lines.join('\n') + '\n';
}

/** Layer of each slot, bottom to top, as the engine draws them: the base figure, the parts, the accessories, the AI decorations. */
const LAYERS = ['base', 'body', 'face', 'mouth', 'eyes', 'top', 'head', 'eyewear', 'neck', 'chest', 'ai'];
const layer = (id) => LAYERS.indexOf(id);
const num = (v) => Number(v.toFixed(2));

/**
 * The default AI decorations a spec's accessory replaces in its slot: cells of data/decorations.png, at their
 * anchors on the avatar quad (gource-render deco.rs). The default AI style draws the shades for AI-assisted work.
 */
const AI_DEFAULTS = [
  { id: 'shades', slot: 'eyewear', name: 'Shades', cell: 2, rect: [0.27, 0.24, 0.71, 0.36], colour: '1a1a24' },
];

function catalogueJson(cat) {
  const image = (slot, e) => (e.art ? `parts/${slot}/${e.id}.png` : null);
  const anchor = (e) => (e.art ? e.anchor.map(num) : null);
  const extra = (e) => (e.deprecated ? { deprecated: true } : {});
  return {
    spec: 2,
    revision: REVISION,
    limits: { bytes: 192, fields: 12, accessories: 8, idBytes: 24, entries: 4096, nameChars: 256 },
    avatar: { width: AVATAR_W, height: AVATAR_H, image: 'base.png', colour: NEUTRAL },
    slots: [
      ...PART_SLOTS.map((s) => ({ id: s.id, name: s.name, kind: 'part', layer: layer(s.id) })),
      { id: 'hair', name: 'Hair colour', kind: 'colour', layer: null },
      ...ACCESSORY_SLOTS.map((s) => ({ id: s.id, name: s.name, kind: 'accessory', layer: layer(s.id) })),
    ],
    items: [
      ...cat.parts.map((p) => ({ id: p.id, slot: p.slot, name: p.name, kind: 'part', since: p.since, weight: p.weight, colour: p.art ? p.colour : null, image: image(p.slot, p), anchor: anchor(p), ...extra(p) })),
      ...cat.hair.map((h) => ({ id: h.id, slot: 'hair', name: h.name, kind: 'colour', since: h.since ?? 1, weight: h.weight, colour: h.colour })),
      ...cat.accessories.map((a) => ({ id: a.id, slot: a.slot, name: a.name, kind: 'accessory', since: a.since, colour: a.art ? a.colour : null, image: image(a.slot, a), anchor: anchor(a), ...extra(a) })),
    ],
    aiDefaults: AI_DEFAULTS.map((d) => ({
      id: d.id, slot: d.slot, name: d.name, layer: layer('ai'), colour: d.colour, image: `ai/${d.id}.png`,
      anchor: [num(d.rect[0] * AVATAR_W), num(d.rect[1] * AVATAR_H), num((d.rect[2] - d.rect[0]) * AVATAR_W), num((d.rect[3] - d.rect[1]) * AVATAR_H)],
    })),
  };
}

/** A grey+alpha PNG of `entry` at the static scale. */
function staticPng(entry) {
  const [, , w, h] = entry.source.viewBox;
  const pw = Math.max(1, Math.round(w * STATIC_SCALE)), ph = Math.max(1, Math.round(h * STATIC_SCALE));
  const { L, A } = draw(entry, pw, ph);
  const px = new Uint8Array(pw * ph * 2);
  for (let i = 0; i < pw * ph; i++) {
    px[i * 2 + 1] = Math.round(A[i] * 255);
    px[i * 2] = px[i * 2 + 1] ? Math.round(L[i] * 255) : 0;
  }
  return encodePng(pw, ph, 4, px);
}

/** data/user.png at the static scale as grey+alpha (box filtered, alpha weighted). */
function staticBase() {
  const user = decodePng(readFileSync(join(ROOT, 'data', 'user.png')));
  const k = Math.round(1 / STATIC_SCALE);
  const w = Math.floor(user.width / k), h = Math.floor(user.height / k);
  const px = new Uint8Array(w * h * 2);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let l = 0, a = 0;
    for (let sy = 0; sy < k; sy++) for (let sx = 0; sx < k; sx++) {
      const i = ((y * k + sy) * user.width + x * k + sx) * 4;
      const al = user.pixels[i + 3] / 255;
      l += ((user.pixels[i] * 0.299 + user.pixels[i + 1] * 0.587 + user.pixels[i + 2] * 0.114) / 255) * al;
      a += al;
    }
    px[(y * w + x) * 2] = a > 0 ? Math.round((l / a) * 255) : 0;
    px[(y * w + x) * 2 + 1] = Math.round((a / (k * k)) * 255);
  }
  return encodePng(w, h, 4, px);
}

/** A decoration atlas cell's art (56x56 of data/decorations.png) as grey+alpha. */
function staticDeco(cell) {
  const deco = decodePng(readFileSync(join(ROOT, 'data', 'decorations.png')));
  const ox = (cell % 4) * 64 + 4, oy = Math.floor(cell / 4) * 64 + 4;
  const px = new Uint8Array(56 * 56 * 2);
  for (let y = 0; y < 56; y++) for (let x = 0; x < 56; x++) {
    const i = ((oy + y) * deco.width + ox + x) * 4;
    px[(y * 56 + x) * 2] = deco.pixels[i];
    px[(y * 56 + x) * 2 + 1] = deco.pixels[i + 3];
  }
  return encodePng(56, 56, 4, px);
}

/**
 * The static render files the player build serves under /avatars/: `catalogue.json`, `base.png`, and every
 * image the catalogue names. Paths are relative to /avatars/.
 */
export function staticAssets() {
  const cat = readCatalogue();
  const json = catalogueJson(cat);
  const files = new Map([['catalogue.json', Buffer.from(`${JSON.stringify(json, null, 1)}\n`)], ['base.png', staticBase()]]);
  for (const e of [...cat.parts, ...cat.accessories]) if (e.art) files.set(`parts/${e.slot}/${e.id}.png`, staticPng(e));
  for (const d of AI_DEFAULTS) files.set(`ai/${d.id}.png`, staticDeco(d.cell));
  return files;
}

function catalogueTs(cat) {
  const json = JSON.stringify(catalogueJson(cat), null, 2);
  return `// SPDX-License-Identifier: MIT
//
// Generated by scripts/avatars/build.mjs from data/avatars, do not edit.

// The avatar catalogue (viewer#182): every part, hair colour and accessory a spec may name, with its slot, its display
// name, how it is drawn (colour, layer, image and anchor) and since which revision it exists. The player serves the
// same object as /avatars/catalogue.json, with the images beside it (docs/features/custom-avatars.md, "Static render").

/** What a slot holds: one part, a hair colour, or an accessory (worn only during AI-assisted work). */
export type AvatarSlotKind = 'part' | 'colour' | 'accessory';

export interface AvatarCatalogueSlot {
  readonly id: string;
  readonly name: string;
  readonly kind: AvatarSlotKind;
  /** Draw order, bottom (0, the base figure) to top; null for the hair colour, which is no layer. */
  readonly layer: number | null;
}

export interface AvatarCatalogueItem {
  /** Unique within its slot; accessory ids are unique across the accessory slots. */
  readonly id: string;
  readonly slot: string;
  readonly name: string;
  readonly kind: AvatarSlotKind;
  /** The catalogue revision that added it. */
  readonly since: number;
  /** How often a default face takes it, relative to its slot's others (0: never). Parts and hair colours only. */
  readonly weight?: number;
  /**
   * What its grey art is multiplied by: \`rrggbb\`, or \`hair\` for the spec's hair colour. A hair colour's own colour.
   * Null for a part or accessory that draws nothing (such as \`none\` or \`no-eyewear\`).
   */
  readonly colour: string | null;
  /** Its grey+alpha PNG, relative to /avatars/ on the player's origin; null when it draws nothing. Not for a hair colour. */
  readonly image?: string | null;
  /** Where the image goes: \`[x, y, width, height]\` in base-figure pixels, possibly past the figure's box. */
  readonly anchor?: readonly number[] | null;
  /** Still read, but no longer offered. */
  readonly deprecated?: boolean;
  /** Slots it hides while it shows. */
  readonly hides?: readonly string[];
}

/** A default AI decoration: shown during AI-assisted work in its slot when the spec has no accessory there. */
export interface AvatarAiDefault {
  readonly id: string;
  readonly slot: string;
  readonly name: string;
  readonly layer: number;
  readonly colour: string;
  readonly image: string;
  readonly anchor: readonly number[];
}

export interface AvatarCatalogue {
  /** The newest spec text version the player reads. */
  readonly spec: 2;
  /** Append-only: ids are never removed, renamed or reordered. */
  readonly revision: number;
  readonly limits: {
    readonly bytes: number;
    readonly fields: number;
    readonly accessories: number;
    readonly idBytes: number;
    /** Most \`[name, spec]\` pairs of supplemental avatar data, and the longest name. */
    readonly entries: number;
    readonly nameChars: number;
  };
  /** The base figure every anchor is relative to; drawn in the user colour (\`colour\`: a neutral stand-in without a tint). */
  readonly avatar: { readonly width: number; readonly height: number; readonly image: string; readonly colour: string };
  readonly slots: readonly AvatarCatalogueSlot[];
  readonly items: readonly AvatarCatalogueItem[];
  readonly aiDefaults: readonly AvatarAiDefault[];
}

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}

export const AVATAR_CATALOGUE: AvatarCatalogue = freeze(${json.replace(/"([a-zA-Z]+)":/g, '$1:').replace(/"/g, "'")} as const);

/**
 * The frozen default face pool (data/avatars/default-faces.json): per part slot and \`hair\`, the ids a default face
 * draws from with their weights, in draw order. Adding or reordering catalogue items never changes it.
 */
export const AVATAR_FACE_POOL: { readonly revision: number; readonly slots: Readonly<Record<string, readonly (readonly [string, number])[]>> } = freeze({
  revision: ${FACE_POOL_REVISION},
  slots: {
${[...PART_SLOTS.map((s) => s.id), 'hair'].map((slot) => `    ${slot}: [${cat.pool.slots[slot].map((e) => `['${e.id}', ${e.weight}]`).join(', ')}],`).join('\n')}
  },
} as const);
`;
}

// ---------------------------------------------------------------------------------------------------------------
// The contact sheet

function sheet(cat, path) {
  const user = decodePng(readFileSync(join(ROOT, 'data', 'user.png')));
  const k = 0.5;
  const aw = AVATAR_W * k, ah = AVATAR_H * k;
  const label = 0;
  const rows = [];
  const pick = (slot, id) => cat.parts.find((p) => p.slot === slot && p.id === id);
  const base = { body: null, face: null, mouth: pick('mouth', 'smile'), eyes: pick('eyes', 'round'), top: pick('top', 'short') };
  const hairOf = (i) => cat.hair[i % cat.hair.length].colour;
  for (const slot of PART_SLOTS) rows.push(cat.parts.filter((p) => p.slot === slot.id).map((p, i) => ({ layers: { ...base, [slot.id]: p }, hair: hairOf(i), tint: TINTS[i % TINTS.length] })));
  rows.push(cat.hair.map((h, i) => ({ layers: base, hair: h.colour, tint: TINTS[i % TINTS.length] })));
  const accs = cat.accessories.map((a, i) => ({ layers: base, acc: a, hair: hairOf(i), tint: TINTS[i % TINTS.length] }));
  for (let i = 0; i < accs.length; i += 12) rows.push(accs.slice(i, i + 12));
  const cols = Math.max(...rows.map((r) => r.length));
  const W = Math.ceil(cols * aw), H = Math.ceil(rows.length * (ah + label));
  const out = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) out.set([26, 26, 26, 255], i * 4);
  rows.forEach((row, r) => row.forEach((item, c) => {
    const ox = Math.round(c * aw), oy = Math.round(r * (ah + label));
    const tint = item.tint.map((v) => (v / 255) * 0.6 + 0.4).map((v) => v * 0.9);
    // the avatar, box-filtered down
    for (let y = 0; y < ah; y++) for (let x = 0; x < aw; x++) {
      let l = [0, 0, 0], a = 0;
      for (let sy = 0; sy < 2; sy++) for (let sx = 0; sx < 2; sx++) {
        const i = ((y * 2 + sy) * user.width + x * 2 + sx) * 4;
        const al = user.pixels[i + 3] / 255;
        for (let ch = 0; ch < 3; ch++) l[ch] += (user.pixels[i + ch] / 255) * al;
        a += al;
      }
      if (a > 0) blend(out, W, ox + x, oy + y, l.map((v, ch) => (v / a) * tint[ch]), a / 4);
    }
    const layers = PART_SLOTS.slice().sort((p, q) => p.draw - q.draw).map((s) => item.layers[s.id]).filter((p) => p && p.art);
    // An accessory without art (`no-eyewear`) shows as the plain avatar: it draws nothing.
    if (item.acc?.art) layers.push(item.acc);
    for (const p of layers) {
      const [x, y, w, h] = p.source.viewBox;
      const pw = Math.max(1, Math.round(w * k)), ph = Math.max(1, Math.round(h * k));
      const colour = p.colour === 'hair' ? item.hair : p.colour;
      const col = [0, 2, 4].map((i) => parseInt(colour.slice(i, i + 2), 16) / 255);
      const { L, A } = draw(p, pw, ph);
      for (let j = 0; j < ph; j++) for (let i = 0; i < pw; i++) {
        const a = A[j * pw + i];
        if (a > 0) blend(out, W, ox + Math.round(x * k) + i, oy + Math.round(y * k) + j, col.map((v) => v * L[j * pw + i]), a);
      }
    }
  }));
  writeFileSync(path, encodePng(W, H, 6, out));
}

const TINTS = [[0x33, 0x66, 0xcc], [0xe0, 0x6c, 0x3c], [0x4c, 0xaf, 0x50], [0x9c, 0x27, 0xb0], [0xff, 0xc1, 0x07], [0x00, 0xbc, 0xd4], [0xe9, 0x1e, 0x63], [0x79, 0x55, 0x48]];

function blend(out, W, x, y, rgb, a) {
  if (x < 0 || y < 0 || x >= W) return;
  const i = (y * W + x) * 4;
  if (i + 3 >= out.length) return;
  for (let ch = 0; ch < 3; ch++) out[i + ch] = Math.round(Math.min(1, rgb[ch]) * 255 * a + out[i + ch] * (1 - a));
}

// ---------------------------------------------------------------------------------------------------------------

export function generate() {
  const cat = readCatalogue();
  const list = cells(cat);
  const atlas = buildAtlas(list);
  return {
    cat,
    files: {
      core: coreRs(cat),
      render: renderRs(cat, atlas),
      ts: catalogueTs(cat),
    },
    atlas,
  };
}

function main(argv) {
  const check = argv.includes('--check');
  const sheetAt = argv.indexOf('--sheet');
  const { cat, files, atlas } = generate();
  const stale = [];
  for (const [key, text] of Object.entries(files)) {
    const path = OUT[key];
    if (check) {
      if (!existsSync(path) || readFileSync(path, 'utf8') !== text) stale.push(path);
    } else writeFileSync(path, text);
  }
  if (check) {
    // The PNG's bytes depend on the zlib build; its pixels must match exactly.
    const ok = existsSync(OUT.png) && (() => {
      const png = decodePng(readFileSync(OUT.png));
      return png.width === atlas.width && png.height === atlas.height && png.colourType === 4 && Buffer.from(png.pixels).equals(Buffer.from(atlas.px));
    })();
    if (!ok) stale.push(OUT.png);
    if (stale.length) {
      console.error(`Stale avatar assets (run node scripts/avatars/build.mjs):\n  ${stale.join('\n  ')}`);
      process.exit(1);
    }
  } else writeFileSync(OUT.png, encodePng(atlas.width, atlas.height, 4, atlas.px));
  if (sheetAt >= 0) sheet(cat, argv[sheetAt + 1] ?? fail('--sheet needs a path'));
  const n = (slot) => cat.parts.filter((p) => p.slot === slot).length;
  console.log(`avatars: ${PART_SLOTS.map((s) => `${n(s.id)} ${s.id}`).join(', ')}, ${cat.hair.length} hair colours, ${cat.accessories.length} accessories; atlas ${atlas.width}x${atlas.height}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
