// SPDX-License-Identifier: GPL-3.0-or-later

// Built-in styles (#183): each value is a known style option within its range; a style sets only look, playback and
// label options; the state the values show; the options a view starts with; the remembered choice.

import { expect, test } from '@playwright/test';

import { OPTIONS_BY_NAME, RESTART_OPTIONS, isColour, normaliseHide } from '@gource-online/viewer/options';
import { keepSettingsInMemory } from '../../src/saved-settings';
import {
  STYLE_HIDE_ELEMENTS,
  STYLE_OPTIONS,
  STYLE_PRESETS,
  linkStyle,
  loadStoredStyle,
  setsStyle,
  storeStyle,
  styleStartOptions,
  styleState,
  styleValue,
  withStyleHide,
  chosenStyleHide,
  type StylePreset,
} from '../../src/style-presets';

const storage = new Map<string, string>();
(globalThis as unknown as { window: unknown }).window = {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
  },
};

test.beforeEach(() => {
  storage.clear();
  keepSettingsInMemory(false);
});

const preset = (id: string): StylePreset => STYLE_PRESETS.find((p) => p.id === id)!;

test('every value of a style is a known style option, within its range', () => {
  expect(STYLE_PRESETS.map((p) => p.id)).toEqual(['calm', 'clear', 'abstract']);
  for (const p of STYLE_PRESETS) {
    expect(p.label).not.toBe('');
    expect(p.intent).not.toBe('');
    for (const [name, value] of Object.entries(p.options)) {
      const where = `${p.id}: ${name}=${value}`;
      expect(STYLE_OPTIONS, where).toContain(name);
      const def = OPTIONS_BY_NAME.get(name)!;
      switch (def.kind) {
        case 'range': {
          const n = Number(value);
          expect(Number.isFinite(n), where).toBe(true);
          expect(n, where).toBeGreaterThanOrEqual(def.min);
          expect(n, where).toBeLessThanOrEqual(def.max);
          // On the slider's steps, so the panel shows the value itself (a log slider has no fixed steps).
          const steps = (n - def.min) / def.step;
          if (!def.log) expect(Math.abs(steps - Math.round(steps)), where).toBeLessThan(1e-9);
          break;
        }
        case 'colour':
          expect(isColour(value), where).toBe(true);
          break;
        case 'bool':
          expect(['true', 'false'], where).toContain(value);
          break;
        case 'select':
          expect(def.choices.map((c) => c.value), where).toContain(value);
          break;
        default: {
          expect(name, where).toBe('hide');
          const items = value.split(',');
          // Known elements, each once, in Gource's order, and only those a style sets.
          expect(normaliseHide(items), where).toEqual(items);
          for (const item of items) expect(STYLE_HIDE_ELEMENTS, where).toContain(item);
        }
      }
    }
  }
});

test('a style sets only look, playback and label options: never filters, the title, pull requests or AI styling', () => {
  for (const name of STYLE_OPTIONS) {
    expect(['look', 'playback', 'visibility'], name).toContain(OPTIONS_BY_NAME.get(name)?.section);
    // Choosing a style never re-simulates the history.
    expect(RESTART_OPTIONS.has(name), name).toBe(false);
  }
  for (const name of ['title', 'hide-pull-requests', 'pr-flow-hud', 'pull-request-style', 'pull-request-mode', 'hash-seed', 'max-files', 'follow-user', 'highlight-user', 'loop', 'no-time-travel', 'avatar-faces']) {
    expect(OPTIONS_BY_NAME.has(name), name).toBe(true);
    expect(STYLE_OPTIONS, name).not.toContain(name);
  }
  expect(STYLE_OPTIONS).toEqual(expect.arrayContaining(['background-colour', 'bloom-intensity', 'seconds-per-day', 'time-scale', 'camera-mode', 'hide', 'key', 'font-scale', 'user-scale']));
  // Of `hide`, a style sets exactly the elements the styles show or hide, in Gource's order: never the mouse (a viewer
  // would not expect the pointer gone), bloom (the flashing note's advice), pull requests, AI decorations or custom
  // avatars (viewer#182), nor an element added later.
  const used = new Set(STYLE_PRESETS.flatMap((p) => (p.options.hide ?? '').split(',').filter((e) => e !== '')));
  expect(normaliseHide(used)).toEqual([...STYLE_HIDE_ELEMENTS]);
  for (const kept of ['mouse', 'bloom', 'users', 'files', 'tree', 'root', 'pull-requests', 'decorations', 'avatars']) {
    expect(STYLE_HIDE_ELEMENTS, kept).not.toContain(kept);
  }
  // Calm stays free of strong bloom; Abstract's is strong (the flashing note shows with it).
  expect(Number(styleValue(preset('calm'), 'bloom-intensity'))).toBeLessThan(Number(styleValue(null, 'bloom-intensity')));
  expect(Number(styleValue(preset('abstract'), 'bloom-intensity'))).toBeGreaterThan(1);
  // ...at Gource's size: a wider bloom blurred a busy part of a large repository's tree into white.
  expect(styleValue(preset('abstract'), 'bloom-multiplier')).toBe('1');
});

test('a style\'s value is its own, else Gource\'s default', () => {
  expect(styleValue(null, 'bloom-intensity')).toBe('0.75');
  expect(styleValue(preset('calm'), 'bloom-intensity')).toBe('0.3');
  expect(styleValue(preset('calm'), 'user-scale')).toBe('1');
  expect(styleValue(preset('clear'), 'hide')).toBe('');
});

test('the values show Default, a style, or Custom once anything a style sets differs', () => {
  expect(styleState(new Map())).toBe('default');
  for (const p of STYLE_PRESETS) expect(styleState(new Map(Object.entries(p.options))), p.id).toBe(p.id);
  // As the engine reads them back: numbers by value, `hide` in any order.
  const calm = new Map([
    ['time-scale', '0.50'],
    ['bloom-intensity', '0.30'],
    ['disable-auto-rotate', 'true'],
    ['max-user-speed', '250'],
    ['hide', 'progress,filenames'],
  ]);
  expect(styleState(calm)).toBe('calm');
  expect(styleState(new Map([...calm, ['bloom-intensity', '0.35']]))).toBe('custom');
  expect(styleState(new Map([...calm, ['hide', 'date,filenames']]))).toBe('custom');
  expect(styleState(new Map([...calm, ['hide', '']]))).toBe('custom');
  expect(styleState(new Map([['user-scale', '2']]))).toBe('custom');
  // The speed is no part of the look: played faster, or at the speed Calm once had, it is Calm still.
  expect(styleState(new Map([...calm, ['time-scale', '2']]))).toBe('calm');
  expect(styleState(new Map([...calm, ['time-scale', '1'], ['seconds-per-day', '20']]))).toBe('calm');
  expect(styleState(new Map([['time-scale', '2'], ['seconds-per-day', '3']]))).toBe('default');
  // What a style leaves alone changes nothing.
  const alone = new Map([['title', 'x'], ['file-filter', 'a'], ['ai-style', 'hat'], ['hide', 'pull-requests,decorations,avatars'], ['hash-seed', '7'], ['loop', 'true'], ['pull-request-mode', 'full']]);
  expect(styleState(alone)).toBe('default');
  expect(styleState(new Map([...calm, ['hide', 'filenames,progress,decorations'], ['title', 'x']]))).toBe('calm');
  // Hidden bloom and custom avatars are the viewer's, whatever the style.
  expect(styleState(new Map([['hide', 'bloom,avatars']]))).toBe('default');
  expect(styleState(new Map([...Object.entries(preset('abstract').options), ['hide', 'date,usernames,filenames,dirnames,progress,bloom,avatars']]))).toBe('abstract');
  // So are a hidden mouse and a hidden progress bar (the seek bar; cloud #334), whatever the style.
  expect(styleState(new Map([['hide', 'mouse']]))).toBe('default');
  expect(styleState(new Map([['hide', 'progress']]))).toBe('default');
  expect(styleState(new Map([['hide', 'progress,mouse']]))).toBe('default');
  expect(styleState(new Map([...Object.entries(preset('clear').options), ['hide', 'progress,mouse']]))).toBe('clear');
  expect(styleState(new Map([...calm, ['hide', 'mouse,progress,filenames']]))).toBe('calm');
  expect(styleState(new Map([...calm, ['hide', 'filenames,mouse']]))).toBe('calm');
  expect(styleState(new Map([...calm, ['hide', 'filenames']]))).toBe('calm');
  expect(styleState(new Map([...calm, ['hide', 'progress,mouse']]))).toBe('custom');
  // Links made while Calm and Abstract hid the progress bar or the mouse show their style, and what they hid stays
  // hidden as the viewer's own.
  expect(styleState(new Map([...calm, ['hide', 'filenames,progress,mouse']]))).toBe('calm');
  expect(styleState(new Map([...Object.entries(preset('abstract').options), ['hide', 'date,usernames,filenames,dirnames,progress,mouse']]))).toBe('abstract');
  // An explicit default, the automatic font scale and Gource's flag syntax are what they mean.
  expect(styleState(new Map([['font-scale', ''], ['bloom-intensity', '0.75'], ['key', 'false'], ['background-colour', '#0b0c0e']]))).toBe('default');
  expect(styleState(new Map([...Object.entries(preset('clear').options), ['key', '1'], ['highlight-dirs', 'yes']]))).toBe('clear');
});

test('hide: a style sets its elements and keeps the viewer\'s others', () => {
  expect(withStyleHide('date,pull-requests,decorations,avatars', 'filenames')).toBe('filenames,pull-requests,decorations,avatars');
  // Hidden bloom stays hidden under Abstract's strong bloom; so do hidden users, files, the tree and the root.
  expect(withStyleHide('bloom,avatars', 'date,usernames,filenames,dirnames')).toBe('date,usernames,filenames,dirnames,bloom,avatars');
  // A hidden mouse or progress bar is the viewer's: choosing a style, or Default, never shows nor hides it, and a style
  // that once hid the progress bar (Calm, Abstract before cloud #334) no longer does.
  expect(withStyleHide('', 'filenames')).toBe('filenames');
  expect(withStyleHide('', 'filenames,progress')).toBe('filenames');
  expect(withStyleHide('progress', '')).toBe('progress');
  expect(withStyleHide('progress,mouse', '')).toBe('progress,mouse');
  expect(withStyleHide('progress,mouse', 'filenames')).toBe('filenames,progress,mouse');
  expect(withStyleHide('filenames,progress,mouse', 'date,usernames,filenames,dirnames')).toBe('date,usernames,filenames,dirnames,progress,mouse');
  expect(withStyleHide('users,files,tree,root,date', '')).toBe('users,tree,files,root');
  expect(withStyleHide('date,filenames', '')).toBe('');
  expect(withStyleHide('', 'date')).toBe('date');
});

test('choosing a style shows the progress bar again, unless the mouse is hidden (Gource hides it with the mouse)', () => {
  expect(chosenStyleHide('filenames,progress', '')).toBe('');
  expect(chosenStyleHide('date,usernames,filenames,dirnames,progress', 'filenames')).toBe('filenames');
  expect(chosenStyleHide('progress,avatars', 'date')).toBe('date,avatars');
  expect(chosenStyleHide('filenames,progress,mouse', '')).toBe('progress,mouse');
});

test('options set a style when they set a style option, or hide a style element', () => {
  expect(setsStyle({})).toBe(false);
  expect(setsStyle({ title: 'x', 'file-filter': 'a', 'ai-style': 'hat', 'hash-seed': '5', hide: 'pull-requests,decorations,avatars' })).toBe(false);
  expect(setsStyle({ 'bloom-intensity': '1' })).toBe(true);
  expect(setsStyle({ hide: 'date' })).toBe(true);
  expect(setsStyle({ hide: 'avatars' })).toBe(false);
  expect(setsStyle({ hide: 'bloom' })).toBe(false);
  // The mouse and the progress bar are the viewer's.
  expect(setsStyle({ hide: 'mouse' })).toBe(false);
  expect(setsStyle({ hide: 'progress,mouse' })).toBe(false);
  expect(setsStyle({ hide: 'progress' })).toBe(false);
  expect(setsStyle({ hide: 'filenames,progress,mouse' })).toBe(true);
});

test('start options: the link\'s style under its options, else the remembered one when they set no style', () => {
  // A link's ?preset=, under the link's own options.
  expect(styleStartOptions({ 'bloom-intensity': '1' }, 'calm', null)).toEqual({
    'time-scale': '0.5',
    'bloom-intensity': '1',
    'disable-auto-rotate': 'true',
    'max-user-speed': '250',
    hide: 'filenames',
  });
  // A link's speed is all of its speed, not half of it in Calm.
  expect(styleStartOptions({ 'seconds-per-day': '3' }, 'calm', null)).toMatchObject({ 'seconds-per-day': '3', 'bloom-intensity': '0.3' });
  expect(styleStartOptions({ 'seconds-per-day': '3' }, 'calm', null)).not.toHaveProperty('time-scale');
  expect(styleStartOptions({ 'time-scale': '2' }, 'calm', null)['time-scale']).toBe('2');
  expect(styleStartOptions({ hide: 'date' }, 'calm', 'clear').hide).toBe('date');
  // Default names no values, and the remembered style stays out.
  expect(styleStartOptions({ title: 'x' }, 'default', 'calm')).toEqual({ title: 'x' });

  // The remembered style, for options that set none of their own.
  expect(styleStartOptions({ title: 'x', 'file-filter': 'a' }, null, 'abstract')).toEqual({
    title: 'x',
    'file-filter': 'a',
    hide: 'date,usernames,filenames,dirnames',
    'bloom-intensity': '1.5',
    elasticity: '0.5',
    'background-colour': '000000',
  });
  // Its defaults are no start options (Clear's camera is Gource's overview).
  expect(styleStartOptions({}, null, 'clear')).not.toHaveProperty('camera-mode');
  // A hide of only elements a style leaves alone is no style: the style's elements join it, the link's style or the
  // remembered one.
  expect(styleStartOptions({ hide: 'decorations' }, null, 'calm').hide).toBe('filenames,decorations');
  expect(styleStartOptions({ hide: 'avatars' }, null, 'abstract')).toEqual({
    hide: 'date,usernames,filenames,dirnames,avatars',
    'bloom-intensity': '1.5',
    elasticity: '0.5',
    'background-colour': '000000',
  });
  expect(styleStartOptions({ hide: 'avatars' }, 'calm', null).hide).toBe('filenames,avatars');
  expect(styleStartOptions({ hide: 'bloom' }, 'abstract', null).hide).toBe('date,usernames,filenames,dirnames,bloom');
  // No style hides the mouse or the progress bar (the page's seek bar; cloud #334), remembered or named by a link; a
  // link's own hidden mouse or progress bar stays hidden under the link's style or the remembered one.
  for (const p of STYLE_PRESETS) {
    expect(styleStartOptions({}, p.id, null).hide ?? '', p.id).not.toContain('mouse');
    expect(styleStartOptions({}, p.id, null).hide ?? '', p.id).not.toContain('progress');
    expect(styleStartOptions({}, null, p.id).hide ?? '', p.id).not.toContain('progress');
  }
  expect(styleStartOptions({ hide: 'mouse' }, 'calm', null).hide).toBe('filenames,mouse');
  expect(styleStartOptions({ hide: 'progress' }, 'calm', null).hide).toBe('filenames,progress');
  expect(styleStartOptions({ hide: 'progress,mouse' }, null, 'abstract').hide).toBe('date,usernames,filenames,dirnames,progress,mouse');
  expect(styleStartOptions({ hide: 'mouse' }, null, 'clear').hide).toBe('mouse');
  // A link made while Calm hid the mouse: its own style, its hidden mouse with it.
  expect(styleStartOptions({ 'seconds-per-day': '20', hide: 'filenames,progress,mouse' }, null, 'abstract')).toEqual({ 'seconds-per-day': '20', hide: 'filenames,progress,mouse' });
  // Options with a style of their own show it, as the link was made.
  expect(styleStartOptions({ 'seconds-per-day': '1' }, null, 'abstract')).toEqual({ 'seconds-per-day': '1' });
  expect(styleStartOptions({ hide: 'date' }, null, 'calm')).toEqual({ hide: 'date' });
  expect(styleStartOptions({}, null, null)).toEqual({});
});

test('?preset= names a style; anything else names none', () => {
  expect(linkStyle('?preset=calm')).toBe('calm');
  expect(linkStyle('?mock=1&preset=abstract')).toBe('abstract');
  expect(linkStyle('?preset=default')).toBe('default');
  for (const search of ['', '?preset=', '?preset=Calm', '?preset=custom', '?preset=__proto__', '?preset=calm%20', '?style=calm']) {
    expect(linkStyle(search), search).toBeNull();
  }
});

test('the viewer\'s choice is kept with the saved settings, and in memory while a handed-over log plays', () => {
  expect(loadStoredStyle()).toBeNull();
  storeStyle('clear');
  expect(loadStoredStyle()).toBe('clear');
  expect([...storage]).toEqual([['gource.style.v1', 'clear']]);
  storage.set('gource.style.v1', 'something else');
  expect(loadStoredStyle()).toBeNull();

  storage.set('gource.style.v1', 'calm');
  keepSettingsInMemory(true);
  expect(loadStoredStyle()).toBe('calm');
  storeStyle('abstract');
  expect(loadStoredStyle()).toBe('abstract');
  expect(storage.get('gource.style.v1')).toBe('calm');
  keepSettingsInMemory(false);
  expect(loadStoredStyle()).toBe('calm');
});
