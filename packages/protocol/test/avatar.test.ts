// SPDX-License-Identifier: MIT

import { readFileSync } from 'node:fs';

import { expect, test } from '@playwright/test';

import {
  AVATAR_FACE_POOL,
  formatCompleteAvatarSpec,
  AVATAR_ACCESSORIES,
  AVATAR_ACCESSORY_SLOTS,
  AVATAR_CATALOGUE,
  AVATAR_PART_SLOTS,
  AVATAR_VERSION,
  type AvatarSpec,
  type AvatarSpecInput,
  MAX_AVATAR_BYTES,
  MAX_AVATAR_FIELDS,
  avatarDisplayColour,
  defaultAvatarParts,
  formatAvatarSpec,
  logLineWithAvatar,
  parseAvatarSpec,
  stripAvatarPairs,
  validateAvatarSpec,
} from '../src/index.js';

// The shared vectors: the engine (gource-core, gource-sources) passes the same ones.
interface Vectors {
  version: number;
  accessories: { id: string; slot: string; colour: string }[];
  parts: Record<string, string[]>;
  hair: string[];
  specs: { input: string; spec: string | null; malformed: boolean }[];
  lines: { line: string; spec: string; output: string | null }[];
  strip: { in: string; out: string; avatars: [string, string][] }[];
}
const vectors = JSON.parse(
  readFileSync(new URL('../vectors/avatar-specs.json', import.meta.url), 'utf8'),
) as Vectors;

const text = (spec: AvatarSpec | null) => (spec === null ? null : formatAvatarSpec(spec));

test('shared spec vectors read the same as in the engine', () => {
  expect(vectors.version).toBe(AVATAR_VERSION);
  for (const v of vectors.specs) {
    const r = parseAvatarSpec(v.input);
    expect({ spec: text(r.spec), malformed: r.malformed }, JSON.stringify(v.input)).toEqual({
      spec: v.spec,
      malformed: v.malformed,
    });
  }
});

test('the accessory table matches the engine', () => {
  expect(AVATAR_ACCESSORIES).toEqual(vectors.accessories);
  expect(Object.isFrozen(AVATAR_ACCESSORIES) && AVATAR_ACCESSORIES.every(Object.isFrozen)).toBe(true);
});

test('the catalogue matches the engine and is well formed', () => {
  const ids = (slot: string) => AVATAR_CATALOGUE.items.filter((i) => i.slot === slot).map((i) => i.id);
  expect(Object.keys(vectors.parts)).toEqual(AVATAR_PART_SLOTS);
  for (const slot of AVATAR_PART_SLOTS) {
    expect(ids(slot), slot).toEqual(vectors.parts[slot]);
    expect(ids(slot).length, slot).toBeGreaterThanOrEqual(8);
  }
  expect(ids('hair')).toEqual(vectors.hair);
  expect(AVATAR_ACCESSORIES.length).toBeGreaterThanOrEqual(16);
  // every slot id is unique and every item names one, of its slot's kind; images and anchors where it draws
  const slots = AVATAR_CATALOGUE.slots.map((s) => s.id);
  expect(new Set(slots).size).toBe(slots.length);
  expect(slots).toEqual([...AVATAR_PART_SLOTS, 'hair', ...AVATAR_ACCESSORY_SLOTS]);
  for (const item of AVATAR_CATALOGUE.items) {
    const slot = AVATAR_CATALOGUE.slots.find((s) => s.id === item.slot);
    expect(slot, item.id).toBeDefined();
    expect(item.kind, item.id).toBe(slot!.kind);
    expect(item.name.length, item.id).toBeGreaterThan(0);
    expect(item.id).toMatch(/^[a-z][a-z0-9-]{0,23}$/);
    expect(item.since >= 1 && item.since <= AVATAR_CATALOGUE.revision, item.id).toBe(true);
    if (slot!.kind === 'colour') expect(item.colour, item.id).toMatch(/^[0-9a-f]{6}$/);
    // an accessory draws in its colour; `no-<slot>` alone draws nothing
    else if (slot!.kind === 'accessory') expect(item.colour === null ? item.id === `no-${item.slot}` : /^[0-9a-f]{6}$/.test(item.colour), item.id).toBe(true);
    else expect(item.colour === null || item.colour === 'hair' || /^[0-9a-f]{6}$/.test(item.colour), item.id).toBe(true);
    if (slot!.kind === 'colour') continue;
    expect(item.image === null, item.id).toBe(item.colour === null);
    if (item.image) {
      expect(item.image).toBe(`parts/${item.slot}/${item.id}.png`);
      expect(item.anchor!.length).toBe(4);
      expect(item.anchor![2]! > 0 && item.anchor![3]! > 0).toBe(true);
    } else expect(item.anchor).toBeNull();
  }
  // layers are distinct and go bottom to top: base figure, parts, accessories, AI decorations
  const layers = AVATAR_CATALOGUE.slots.flatMap((s) => (s.layer === null ? [] : [s.layer]));
  expect(new Set(layers).size).toBe(layers.length);
  expect(AVATAR_CATALOGUE.slots.find((s) => s.id === 'hair')!.layer).toBeNull();
  expect(AVATAR_CATALOGUE.spec).toBe(2);
  expect(AVATAR_CATALOGUE.limits).toEqual({ bytes: 192, fields: 12, accessories: 8, idBytes: 24, entries: 4096, nameChars: 256 });
  expect(AVATAR_CATALOGUE.aiDefaults.map((d) => [d.id, d.slot])).toEqual([['shades', 'eyewear']]);
  for (const d of AVATAR_CATALOGUE.aiDefaults) expect(d.layer).toBeGreaterThan(Math.max(...layers));
  const accessoryIds = AVATAR_ACCESSORIES.map((a) => a.id);
  expect(new Set(accessoryIds).size).toBe(accessoryIds.length);
  expect(Object.isFrozen(AVATAR_CATALOGUE) && Object.isFrozen(AVATAR_CATALOGUE.items[0])).toBe(true);
  // the catalogue survives JSON, as the player serves it
  expect(JSON.parse(JSON.stringify(AVATAR_CATALOGUE))).toEqual(AVATAR_CATALOGUE);
});

test('version 1 specs still read, and are written as version 2', () => {
  expect(parseAvatarSpec('v:1,tint:3366cc,acc:crown+glasses')).toEqual({
    spec: { tint: '3366cc', accessories: ['crown', 'glasses'], parts: {} },
    malformed: false,
  });
  expect(text(parseAvatarSpec('v:1,parts:head-round,acc:glasses').spec)).toBe('v:2,acc:glasses');
  expect(parseAvatarSpec('v:3,tint:3366cc,top:curly')).toEqual({ spec: null, malformed: false });
});

test('parts and hair read, write and round-trip', () => {
  const input = {
    tint: '3366CC',
    accessories: ['chip-pin', 'wizard-hat'],
    parts: { hair: 'auburn', body: 'hoodie', top: 'curly', eyes: 'round' },
  };
  expect(validateAvatarSpec(input)).toBeNull();
  const written = formatAvatarSpec(input)!;
  expect(written).toBe('v:2,tint:3366cc,acc:wizard-hat+chip-pin,top:curly,eyes:round,body:hoodie,hair:auburn');
  const read = parseAvatarSpec(written);
  expect(read).toEqual({
    spec: {
      tint: '3366cc',
      accessories: ['wizard-hat', 'chip-pin'],
      parts: { top: 'curly', eyes: 'round', body: 'hoodie', hair: 'auburn' },
    },
    malformed: false,
  });
  expect(Object.keys(read.spec!.parts)).toEqual(['top', 'eyes', 'body', 'hair']);
  expect(formatAvatarSpec(read.spec!)).toBe(written);
  // a spec of parts only is a spec; `none` is a real id
  expect(formatAvatarSpec({ parts: { top: 'none' } })).toBe('v:2,top:none');
  expect(formatAvatarSpec({ parts: { hair: 'pink' } })).toBe('v:2,hair:pink');
  expect(validateAvatarSpec({ parts: {} })).toBe('empty');
  expect(validateAvatarSpec({ parts: { top: undefined, eyes: null } as never })).toBe('empty');
  // every part of every slot, and every hair colour, round-trips
  for (const field of [...AVATAR_PART_SLOTS, 'hair'] as const) {
    for (const id of field === 'hair' ? vectors.hair : vectors.parts[field]!) {
      const t = formatAvatarSpec({ parts: { [field]: id } });
      expect(t, `${field}:${id}`).toBe(`v:2,${field}:${id}`);
      expect(parseAvatarSpec(t!).spec!.parts).toEqual({ [field]: id });
    }
  }
});

test('writers reject parts the catalogue does not have', () => {
  expect(validateAvatarSpec({ parts: { top: 'mullet' } })).toBe('part');
  expect(validateAvatarSpec({ parts: { top: 'round' } })).toBe('part');
  expect(validateAvatarSpec({ parts: { eyes: 'glasses' } })).toBe('part');
  expect(validateAvatarSpec({ parts: { hair: 'teal' } })).toBe('part');
  expect(validateAvatarSpec({ parts: { cape: 'red' } } as never)).toBe('part');
  expect(validateAvatarSpec({ parts: { top: 3 } } as never)).toBe('part');
  expect(validateAvatarSpec({ parts: ['curly'] } as never)).toBe('part');
  expect(validateAvatarSpec({ parts: 'top:curly' } as never)).toBe('part');
  expect(validateAvatarSpec(JSON.parse('{"parts":{"__proto__":"curly"}}'))).toBe('part');
  expect(validateAvatarSpec({ accessories: ['curly'] })).toBe('accessory');
  expect(formatAvatarSpec({ tint: '3366cc', parts: { top: 'mullet' } })).toBeNull();
});

test('the longest spec the catalogue allows fits the limits', () => {
  const longest = (ids: string[]) => ids.reduce((a, b) => (b.length > a.length ? b : a));
  const accessories = AVATAR_ACCESSORY_SLOTS.map((slot) =>
    longest(AVATAR_ACCESSORIES.filter((a) => a.slot === slot).map((a) => a.id)),
  );
  const parts = Object.fromEntries([
    ...AVATAR_PART_SLOTS.map((s) => [s, longest(vectors.parts[s]!)]),
    ['hair', longest(vectors.hair)],
  ]);
  const t = formatAvatarSpec({ tint: '000000', accessories, parts })!;
  expect(t.length).toBeLessThanOrEqual(MAX_AVATAR_BYTES);
  expect(t.split(',').length).toBeLessThanOrEqual(MAX_AVATAR_FIELDS);
  expect(text(parseAvatarSpec(t).spec)).toBe(t);
});

test('the line helper writes the shared vectors', () => {
  for (const v of vectors.lines) {
    const spec = parseAvatarSpec(v.spec).spec;
    expect(spec, v.spec).not.toBeNull();
    expect(logLineWithAvatar(v.line, spec!), JSON.stringify(v.line)).toBe(v.output);
  }
});

test('every writable spec reads back unchanged', () => {
  const head = [null, 'crown', 'beanie', 'headphones'];
  let checked = 0;
  for (const tint of [null, 'ABCDEF', '000000']) {
    for (const h of head) {
      for (const e of [null, 'glasses']) {
        for (const n of [null, 'bowtie']) {
          for (const c of [null, 'flower']) {
            // any order in, canonical order out
            const accessories = [c, n, e, h].filter((a) => a !== null);
            const input = { tint, accessories };
            const written = formatAvatarSpec(input);
            if (tint === null && accessories.length === 0) {
              expect(validateAvatarSpec(input)).toBe('empty');
              expect(written).toBeNull();
              continue;
            }
            expect(validateAvatarSpec(input)).toBeNull();
            expect(written!.length).toBeLessThanOrEqual(MAX_AVATAR_BYTES);
            expect(parseAvatarSpec(written!)).toEqual({
              spec: { tint: tint?.toLowerCase() ?? null, accessories: accessories.reverse(), parts: {} },
              malformed: false,
            });
            checked++;
          }
        }
      }
    }
  }
  expect(checked).toBe(3 * 4 * 2 * 2 * 2 - 1);
});

test('writers are strict where readers drop', () => {
  expect(formatAvatarSpec({ tint: '3366CC', accessories: ['flower', 'crown'] })).toBe('v:2,tint:3366cc,acc:crown+flower');
  expect(formatAvatarSpec({ accessories: ['glasses'] })).toBe('v:2,acc:glasses');
  expect(validateAvatarSpec({})).toBe('empty');
  expect(validateAvatarSpec({ tint: null, accessories: [] })).toBe('empty');
  for (const tint of ['#3366cc', '3366c', '3366ccdd', 'gg66cc', '']) {
    expect(validateAvatarSpec({ tint }), tint).toBe('tint');
  }
  expect(validateAvatarSpec({ accessories: ['jetpack'] })).toBe('accessory');
  expect(validateAvatarSpec({ accessories: ['Crown'] })).toBe('accessory');
  expect(validateAvatarSpec({ accessories: ['crown', 'beanie'] })).toBe('slot');
  expect(validateAvatarSpec({ accessories: ['crown', 'crown'] })).toBe('slot');
  // untyped data, for example from storage
  expect(validateAvatarSpec({ tint: 0x3366cc } as unknown as AvatarSpecInput)).toBe('tint');
  expect(validateAvatarSpec({ accessories: 'crown' } as unknown as AvatarSpecInput)).toBe('accessory');
  expect(validateAvatarSpec({ accessories: [3] } as unknown as AvatarSpecInput)).toBe('accessory');
  expect(validateAvatarSpec({ accessories: ['__proto__'] })).toBe('accessory');
  expect(validateAvatarSpec(null as unknown as AvatarSpecInput)).toBe('empty');
  expect(formatAvatarSpec('v:1,acc:crown' as unknown as AvatarSpecInput)).toBeNull();
  // a spec a writer rejects never reaches a line
  expect(formatAvatarSpec({ accessories: ['crown', 'beanie'] })).toBeNull();
  expect(logLineWithAvatar('1790942378|jane|A|/src/a.rs', { accessories: ['crown', 'beanie'] })).toBeNull();
  expect(logLineWithAvatar('1790942378|jane|A|/src/a.rs', {})).toBeNull();
});

test('a line keeps everything but its old avatar pair', () => {
  const once = logLineWithAvatar('1790942378|jane|M|/src/a.rs|#FF8800|x-a=1;avatar=v:1,acc:crown;ai=co:codex', {
    tint: '3366cc',
  });
  expect(once).toBe('1790942378|jane|M|/src/a.rs|#FF8800|x-a=1;ai=co:codex;avatar=v:2,tint:3366cc');
  // writing again replaces, never adds
  expect(logLineWithAvatar(once!, { accessories: ['flower'] })).toBe(
    '1790942378|jane|M|/src/a.rs|#FF8800|x-a=1;ai=co:codex;avatar=v:2,acc:flower',
  );
  // an old avatar pair frees its place among the eight pairs
  const full = '1790942378|jane|A|/a||a=1;b=2;c=3;avatar=v:1,acc:crown;d=4;e=5;f=6;g=7';
  expect(logLineWithAvatar(full, { accessories: ['beanie'] })).toBe(
    '1790942378|jane|A|/a||a=1;b=2;c=3;d=4;e=5;f=6;g=7;avatar=v:2,acc:beanie',
  );
  // an `ev` pair anywhere marks a PR event line, even past the pairs a reader reads
  expect(logLineWithAvatar('1790942378|jane|A|/a||a=1;ev=pr-merged', { tint: '3366cc' })).toBeNull();
  // the meta limit counts UTF-8 bytes: 6 + 482 + 1 + 23 = 512 of them
  const padded = (pad: string) => `1790942378|jane|A|/a||x-pad=${'é'.repeat(241)}${pad}`;
  expect(logLineWithAvatar(padded('a'), { tint: '3366cc' })).toBe(`${padded('a')};avatar=v:2,tint:3366cc`);
  expect(logLineWithAvatar(padded('aa'), { tint: '3366cc' })).toBeNull();
});

test('stripping removes the shared vectors\' avatar pairs, line by line', () => {
  expect(vectors.strip.length).toBeGreaterThanOrEqual(15);
  for (const { in: input, out } of vectors.strip) {
    expect(stripAvatarPairs(input), JSON.stringify(input)).toBe(out);
    expect(stripAvatarPairs(out), JSON.stringify(out)).toBe(out);
    expect(input.split('\n').map(stripAvatarPairs).join('\n')).toBe(out);
  }
  // one log of all of them
  const all = (key: 'in' | 'out') => vectors.strip.map((c) => c[key]).join('\n');
  expect(stripAvatarPairs(all('in'))).toBe(all('out'));
});

test('stripping matches the key exactly and never reads the value', () => {
  // the engine percent-decodes and trims a value, so its text decides nothing
  expect(stripAvatarPairs('1|jane|A|/a||ai=co:claude;avatar=%20v%3A1%2Cacc%3Aglasses')).toBe(
    '1|jane|A|/a||ai=co:claude',
  );
  expect(stripAvatarPairs('1|jane|A|/a||avatar=;avatar==;x-a=1;avatar=v:1,acc:crown')).toBe('1|jane|A|/a||x-a=1');
  // a field over 512 bytes, which the engine ignores whole, loses its pairs all the same
  const long = `1|jane|A|/a||x-pad=${'a'.repeat(600)}`;
  expect(stripAvatarPairs(`${long};avatar=v:1,acc:crown`)).toBe(long);
  // the colour slot stays, and so does the line's carriage return
  expect(stripAvatarPairs('1|jane|A|/a|#FF8800|avatar=v:1,acc:crown\r')).toBe('1|jane|A|/a|#FF8800\r');
  // a log without the text `avatar=` comes back as it is
  const plain = '1|jane|A|/a||ai=co:claude\r\n2|bob|M|/b||\n';
  expect(stripAvatarPairs(plain)).toBe(plain);
  expect(stripAvatarPairs('')).toBe('');
  // stripping what the line helper wrote and writing again gives the same line
  for (const { spec, output } of vectors.lines) {
    if (output === null) continue;
    const stripped = stripAvatarPairs(output);
    expect(stripped).not.toContain('avatar=');
    expect(logLineWithAvatar(stripped, parseAvatarSpec(spec).spec!)).toBe(output);
  }
});

test('the display colour softens the tint like Gource', () => {
  expect(avatarDisplayColour('ffffff')).toBe('e6e6e6');
  expect(avatarDisplayColour('000000')).toBe('5c5c5c');
  expect(avatarDisplayColour('FF0000')).toBe('e65c5c');
  expect(avatarDisplayColour('#ff0000')).toBeNull();
});

test('default faces match the shared vectors, the engine\'s, and use only parts a default face may take', () => {
  const rows = (vectors as unknown as { defaults: Array<{ name: string; parts: Record<string, string> }> }).defaults;
  expect(rows.length).toBeGreaterThanOrEqual(8);
  for (const { name, parts } of rows) expect(defaultAvatarParts(name), name).toEqual(parts);
  for (let i = 0; i < 500; i++) {
    const face = defaultAvatarParts(`user ${i}`);
    expect(Object.keys(face)).toEqual([...AVATAR_PART_SLOTS, 'hair']);
    for (const [field, id] of Object.entries(face)) {
      const item = AVATAR_CATALOGUE.items.find((it) => it.slot === field && it.id === id)!;
      expect(item.weight, `${field}:${id}`).toBeGreaterThan(0);
    }
    // a default face is a valid spec
    expect(validateAvatarSpec({ parts: face })).toBeNull();
  }
});

test('the canonical spec made of every slot\'s longest id fits the byte limit', () => {
  const longest = (slot: string) => AVATAR_CATALOGUE.items.filter((i) => i.slot === slot).map((i) => i.id).sort((a, b) => b.length - a.length)[0]!;
  const accessories = AVATAR_ACCESSORY_SLOTS.map((slot) => longest(slot));
  const parts = Object.fromEntries([...AVATAR_PART_SLOTS, 'hair'].map((slot) => [slot, longest(slot)]));
  const text = formatAvatarSpec({ tint: 'abcdef', accessories, parts })!;
  expect(text).not.toBeNull();
  expect(text.length).toBeLessThanOrEqual(MAX_AVATAR_BYTES);
  expect(parseAvatarSpec(text).spec).not.toBeNull();
});

test('the complete writer pins every part slot and the hair colour, the rest from the default face', () => {
  const face = defaultAvatarParts('Jane Doe');
  const full = formatCompleteAvatarSpec({ accessories: ['crown'], parts: { top: 'curly' } }, 'Jane Doe')!;
  const read = parseAvatarSpec(full).spec!;
  expect(read.parts).toEqual({ ...face, top: 'curly' });
  expect(read.accessories).toEqual(['crown']);
  // An empty input is the author's default face as a spec; `none` is kept where the slot has it.
  expect(parseAvatarSpec(formatCompleteAvatarSpec({}, 'bob')!).spec!.parts).toEqual(defaultAvatarParts('bob'));
  expect(parseAvatarSpec(formatCompleteAvatarSpec({ parts: { face: 'none' } }, 'bob')!).spec!.parts.face).toBe('none');
  // Invalid input stays invalid.
  expect(formatCompleteAvatarSpec({ parts: { top: 'nope' } }, 'bob')).toBeNull();
  expect(formatCompleteAvatarSpec({ accessories: ['glasses', 'no-eyewear'] }, 'bob')).toBeNull();
  // Every complete spec fits, the longest name included.
  for (let i = 0; i < 300; i++) {
    const text = formatCompleteAvatarSpec({ tint: 'abcdef', accessories: AVATAR_ACCESSORY_SLOTS.map((slot) => AVATAR_ACCESSORIES.find((a) => a.slot === slot)!.id) }, `user ${i}`);
    expect(text, `user ${i}`).not.toBeNull();
  }
});

test('the default face pool is frozen and names only catalogue items', () => {
  expect(AVATAR_FACE_POOL.revision).toBe(1);
  expect(Object.keys(AVATAR_FACE_POOL.slots)).toEqual([...AVATAR_PART_SLOTS, 'hair']);
  for (const [slot, pool] of Object.entries(AVATAR_FACE_POOL.slots)) {
    for (const [id, weight] of pool) {
      const item = AVATAR_CATALOGUE.items.find((i) => i.slot === slot && i.id === id);
      expect(item?.weight, `${slot}:${id}`).toBe(weight);
    }
  }
});
