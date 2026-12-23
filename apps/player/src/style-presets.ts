// SPDX-License-Identifier: GPL-3.0-or-later

// Built-in styles (#183), named by what they are for. Choosing one sets every style option: its own value, else
// Gource's default, so a style looks the same whatever was set before it, and "Default" is Gource's own look. The style
// options are the look, playback and label options, but not those about the history's content (the colour seed, user
// names, the file limit), what happens at the end, the title, pull requests or AI styling; of `hide`, only the elements
// the styles show or hide (STYLE_HIDE_ELEMENTS). No style hides the mouse pointer: a viewer who did not hide it would
// not expect it gone, so it is the viewer's own choice, as are hover and selection, which go with it. Nor does any
// style hide the progress bar, which is the page's seek bar (and in Gource without it there is no seeking): a viewer who
// chose a quiet style still needs to find their place (cloud #334). A link's own `hide=progress` still hides it. The
// panel and the record dialog offer the same styles from here.
//
// The viewer's last choice is kept with the saved settings. A link's `?preset=` names a style for the log it opens; a
// link or a page that sets a style option of its own shows its own style, and the remembered one stays out of it.

import { OPTIONS_BY_NAME, OPTION_DEFS, isDefault, normaliseHide, normaliseValue, type HideElement } from '@gource-online/viewer/options';
import { readSetting, writeSetting } from './saved-settings';

export type StylePresetId = 'calm' | 'clear' | 'abstract';
/** What the viewer can choose: a built-in style, or Gource's defaults. */
export type StyleChoice = StylePresetId | 'default';
/** What the options show: a choice, or neither (the viewer changed something since). */
export type StyleState = StyleChoice | 'custom';

export interface StylePreset {
  id: StylePresetId;
  label: string;
  /** What the style is for, shown while it is chosen. */
  intent: string;
  /** Values in Gource syntax. Every style option it leaves out takes Gource's default. */
  options: Readonly<Record<string, string>>;
}

export const STYLE_PRESETS: readonly StylePreset[] = [
  {
    id: 'calm',
    label: 'Calm',
    intent: 'Slow and quiet, for a background or a long watch.',
    options: {
      'time-scale': '0.5',
      'bloom-intensity': '0.3',
      'disable-auto-rotate': 'true',
      'max-user-speed': '250',
      hide: 'filenames',
    },
  },
  {
    id: 'clear',
    label: 'Clear',
    intent: 'What changed, where and by whom.',
    options: {
      'bloom-intensity': '0.4',
      key: 'true',
      'highlight-dirs': 'true',
      'dir-name-depth': '2',
      'font-scale': '1.2',
      'disable-auto-rotate': 'true',
      'camera-mode': 'overview',
    },
  },
  {
    id: 'abstract',
    label: 'Abstract',
    intent: 'Shape and motion only, no text.',
    options: {
      hide: 'date,usernames,filenames,dirnames',
      // Strong, at twice Gource's intensity. Its size stays Gource's: a wider bloom (bloom-multiplier 1.5) turned a
      // busy part of a large repository's tree into one white blur, the shape this style is for gone.
      'bloom-intensity': '1.5',
      elasticity: '0.5',
      'background-colour': '000000',
      'disable-auto-rotate': 'false',
    },
  },
];

/** Options of the look, playback and label sections that a style leaves alone. */
const NOT_STYLE: ReadonlySet<string> = new Set([
  // The history's content: the colour seed re-simulates, names belong to one repository, the file limit replays.
  'hash-seed',
  'follow-user',
  'highlight-user',
  'max-files',
  // What happens at the end, and to commits that go back in time.
  'loop',
  'no-time-travel',
  'title',
  // How precise the history's times are.
  'date-format',
  // Custom avatars' default faces (viewer#182), like hidden avatars, are the viewer's.
  'avatar-faces',
  // Pull requests.
  'hide-pull-requests',
  'pr-flow-hud',
  'pull-request-style',
  'pull-request-mode',
]);

/**
 * The playback speed: a style sets it (Calm is slow), but it is no part of the look. A viewer who then plays it
 * faster still sees that style.
 */
const SPEED_OPTIONS: ReadonlySet<string> = new Set(['seconds-per-day', 'time-scale']);

/** The options a style sets. */
export const STYLE_OPTIONS: readonly string[] = OPTION_DEFS.filter(
  (d) => (d.section === 'look' || d.section === 'playback' || d.section === 'visibility') && !NOT_STYLE.has(d.name),
).map((d) => d.name);

/**
 * The `hide` elements a style sets, in Gource's order: the date and the labels, those the styles show or hide.
 * Everything else a viewer hides stays their choice: the progress bar, users, files, the tree, the mouse, the root, bloom
 * (the flashing note's advice), pull requests, AI decorations, custom avatars (viewer#182), and any element added later.
 */
export const STYLE_HIDE_ELEMENTS: readonly HideElement[] = ['date', 'usernames', 'filenames', 'dirnames'];

export function stylePreset(id: string | null | undefined): StylePreset | null {
  return STYLE_PRESETS.find((p) => p.id === id) ?? null;
}

function isChoice(value: string | null): value is StyleChoice {
  return value === 'default' || stylePreset(value) !== null;
}

/** The value a style (null: Gource's defaults) gives one style option. */
export function styleValue(preset: StylePreset | null, name: string): string {
  return preset?.options[name] ?? OPTIONS_BY_NAME.get(name)?.default ?? '';
}

/** The style elements of a `hide` value, in Gource's order. */
function styleHide(value: string): string {
  return normaliseHide(value.split(',')).filter((e) => STYLE_HIDE_ELEMENTS.includes(e)).join(',');
}

/** `hide` with its style elements from `style` and the others (the progress bar, pull requests, decorations) from `current`. */
export function withStyleHide(current: string, style: string): string {
  const others = normaliseHide(current.split(',')).filter((e) => !STYLE_HIDE_ELEMENTS.includes(e));
  return normaliseHide([...others, ...styleHide(style).split(',')]).join(',');
}

/**
 * `hide` once the viewer chooses a style in the panel: as `withStyleHide`, and the progress bar shown again, so choosing
 * a style brings back a seek bar a link made while Calm or Abstract hid it (before cloud #334) still hides. Not with the
 * mouse hidden: Gource hides the progress bar with it.
 */
export function chosenStyleHide(current: string, style: string): string {
  const items = withStyleHide(current, style).split(',').filter((e) => e !== '');
  return (items.includes('mouse') ? items : items.filter((e) => e !== 'progress')).join(',');
}

/** Gource's flag syntax: an empty value is true. */
const TRUE = new Set(['', '1', 'true', 'yes']);

/** One style option's value in a form that compares: `hide` by its style elements, flags and numbers by meaning. */
function comparable(name: string, value: string): string {
  if (name === 'hide') return styleHide(value);
  const def = OPTIONS_BY_NAME.get(name);
  if (def?.kind === 'bool') return String(TRUE.has(value.trim().toLowerCase()));
  // An empty font scale is Gource's automatic one, its default.
  if (name === 'font-scale' && value.trim() === '') return normaliseValue(name, def?.default ?? '');
  return normaliseValue(name, value);
}

/** Which style the option values show: a choice, or `custom` when they match none. */
export function styleState(values: ReadonlyMap<string, string>): StyleState {
  const shows = (preset: StylePreset | null) =>
    STYLE_OPTIONS.every((name) => {
      if (SPEED_OPTIONS.has(name)) return true;
      const current = values.get(name) ?? OPTIONS_BY_NAME.get(name)?.default ?? '';
      return comparable(name, current) === comparable(name, styleValue(preset, name));
    });
  if (shows(null)) return 'default';
  return STYLE_PRESETS.find((p) => shows(p))?.id ?? 'custom';
}

/** Whether options set a style of their own: any style option, or a `hide` with a style element. */
export function setsStyle(options: Readonly<Record<string, string>>): boolean {
  return STYLE_OPTIONS.some((name) => Object.hasOwn(options, name) && (name !== 'hide' || styleHide(options[name]!) !== ''));
}

/**
 * The options a view starts with: `options` (a link's or a page's) over a style's values. The style is the link's
 * own (`?preset=`), else the viewer's remembered one, which applies only when `options` set no style of their own.
 * A `hide` in `options` that hides no style element keeps the style's elements and adds its own.
 */
export function styleStartOptions(
  options: Readonly<Record<string, string>>,
  link: StyleChoice | null,
  remembered: StyleChoice | null,
): Record<string, string> {
  const preset = stylePreset(link ?? (setsStyle(options) ? null : remembered));
  if (!preset) return { ...options };
  const start: Record<string, string> = {};
  for (const [name, value] of Object.entries(preset.options)) {
    // A speed of the link's is all of its speed: Calm's half would halve it.
    if (SPEED_OPTIONS.has(name) && [...SPEED_OPTIONS].some((speed) => Object.hasOwn(options, speed))) continue;
    if (!isDefault(name, value)) start[name] = value;
  }
  Object.assign(start, options);
  if (options.hide !== undefined && styleHide(options.hide) === '') start.hide = withStyleHide(options.hide, styleValue(preset, 'hide'));
  return start;
}

/** `?preset=<style>` in a page's query: a choice, or null for none or an unknown value. */
export function linkStyle(search: string): StyleChoice | null {
  const value = new URLSearchParams(search).get('preset');
  return isChoice(value) ? value : null;
}

const STORAGE_KEY = 'gource.style.v1';

/** The viewer's last choice, or null when there is none (or storage is unavailable). */
export function loadStoredStyle(): StyleChoice | null {
  try {
    const value = readSetting(STORAGE_KEY);
    return isChoice(value) ? value : null;
  } catch {
    return null;
  }
}

/** Remembers a choice the viewer made. Only the viewer's own choices are stored, never a link's. */
export function storeStyle(choice: StyleChoice): void {
  try {
    writeSetting(STORAGE_KEY, choice);
  } catch {
    // Storage is unavailable or full: the style still applies to this view.
  }
}
