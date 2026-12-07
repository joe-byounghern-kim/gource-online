// SPDX-License-Identifier: MIT

// Custom avatars (viewer#182): a contributor's tint, face parts and accessories, carried in a custom log's meta
// field under the key `avatar`, on a line of the contributor it describes:
//
//   1790942378|jane|A|/src/a.rs||avatar=v:2,tint:3366cc,acc:crown+glasses,top:curly,eyes:round,hair:auburn
//
// The engine reads the same grammar (gource-core `avatar.rs`, gource-sources `meta.rs`), and both pass the shared
// vectors in vectors/avatar-specs.json:
//
//   avatar = field *( "," field )      ; at most 192 bytes of ASCII 0x21-0x7E
//                                      ; except % ; | =; fields after the 12th are not read
//   field  = name ":" value
//   name   = lower *( lower / DIGIT / "-" )            ; 1 to 16 bytes
//   v      = "1" / "2"                                 ; required: the format version
//   tint   = 6HEXDIG                                   ; RRGGBB, either case
//   acc    = id *( "+" id )                            ; ids after the 8th are not read
//   top / eyes / mouth / face / body = id              ; one part of that slot
//   hair   = id                                        ; a hair colour
//   id     = lower *( lower / DIGIT / "-" )            ; 1 to 24 bytes
//
// The ids are the catalogue's (AVATAR_CATALOGUE, generated from the engine's part sources). Version 1 specs (tint and
// accessories) read the same way. Reading never costs a line or playback: what a reader cannot use falls back to the
// default look (README.md, "Custom avatars"). Accessories are drawn only while the contributor's work on screen is
// AI-assisted.

import { AVATAR_CATALOGUE, AVATAR_FACE_POOL } from './avatar-catalogue.js';

/** The text form's format version: what `formatAvatarSpec` writes. Readers also accept version 1. */
export const AVATAR_VERSION = 2;
/** Longest spec text, in bytes. */
export const MAX_AVATAR_BYTES = 192;
/** Fields read from one spec. */
export const MAX_AVATAR_FIELDS = 12;
/** Ids read from one `acc` value. */
export const MAX_ACCESSORY_IDS = 8;
/** User names of one log the engine keeps a spec for; later ones keep the default look. */
export const MAX_AVATARS = 4096;
/** Longest meta field (everything after the colour slot) the engine reads, in bytes. */
export const MAX_META_BYTES = 512;
/** Meta pairs the engine reads from one line. */
export const MAX_META_PAIRS = 8;

const MAX_NAME_BYTES = 16;
const MAX_ID_BYTES = 24;

/** Where an accessory sits. A spec holds at most one accessory per slot. */
export type AccessorySlot = 'head' | 'eyewear' | 'neck' | 'chest';
/** The accessory slots in canonical (and draw) order. */
export const AVATAR_ACCESSORY_SLOTS: readonly AccessorySlot[] = Object.freeze(['head', 'eyewear', 'neck', 'chest']);

/** An accessory id of the catalogue, for example `crown`. */
export type AccessoryId = string;

export interface AvatarAccessory {
  readonly id: AccessoryId;
  readonly slot: AccessorySlot;
  /** The colour it is drawn in, `rrggbb`; null for one without art (`no-eyewear`), which takes its slot and draws nothing. */
  readonly colour: string | null;
}

/** A part slot: the field it takes in the text form. `top` is the hairstyle; `face` holds freckles, beards and the like; `body` a shirt detail. */
export type AvatarPartSlot = 'top' | 'eyes' | 'mouth' | 'face' | 'body';
/** The part slots in text order. */
export const AVATAR_PART_SLOTS: readonly AvatarPartSlot[] = Object.freeze(['top', 'eyes', 'mouth', 'face', 'body']);

/** A spec's parts and hair colour by field, each a catalogue id. */
export type AvatarParts = { [K in AvatarPartSlot | 'hair']?: string };

/** The accessories in catalogue order (the engine's bit order). Canonical order is slot order, then this order. */
export const AVATAR_ACCESSORIES: readonly AvatarAccessory[] = Object.freeze(
  AVATAR_CATALOGUE.items
    .filter((i) => i.kind === 'accessory')
    .map((i) => Object.freeze({ id: i.id, slot: i.slot as AccessorySlot, colour: i.colour })),
);

/** A contributor's custom avatar as this module returns it. */
export interface AvatarSpec {
  /** `rrggbb` in lower case; it replaces the name colour. Null keeps the name colour. */
  tint: string | null;
  /** In canonical order, at most one per slot. */
  accessories: AccessoryId[];
  /** Only the fields the spec sets, in text order. */
  parts: AvatarParts;
}

/** A spec to check or write, for example from an editor or storage: a tint in either case, accessories in any order. */
export interface AvatarSpecInput {
  tint?: string | null;
  accessories?: readonly string[];
  parts?: AvatarParts | null;
}

/**
 * Why a spec cannot be written: no tint, accessory or part; a tint that is not six hex digits; an unknown accessory
 * id; two accessories for one slot; a part field or id the catalogue does not have; or a canonical text longer than
 * `MAX_AVATAR_BYTES` (which no catalogue revision allows: a test holds every slot's longest id under it).
 */
export type AvatarSpecError = 'empty' | 'tint' | 'accessory' | 'slot' | 'part' | 'length';

export interface AvatarRead {
  /** Null: the default look. */
  spec: AvatarSpec | null;
  /** Whether the engine counts the text as a malformed meta value (`bad_meta`). The spec may still be usable. */
  malformed: boolean;
}

const CHARSET = /^[\x21-\x7e]*$/;
const RESERVED = /[%;|=]/;
const WORD = /^[a-z][a-z0-9-]*$/;
const VERSION = /^[1-9][0-9]{0,2}$/;
const HEX6 = /^[0-9a-fA-F]{6}$/;
const LINE_BREAK = /[\r\n]/;
const KINDS = ['', 'A', 'M', 'D'];
const PART_FIELDS: readonly (AvatarPartSlot | 'hair')[] = [...AVATAR_PART_SLOTS, 'hair'];

const INDEX = new Map<string, number>(AVATAR_ACCESSORIES.map((a, i) => [a.id, i]));
/** Ids by part field. */
const PART_IDS = new Map<string, Set<string>>(
  PART_FIELDS.map((f) => [f, new Set(AVATAR_CATALOGUE.items.filter((i) => i.slot === f).map((i) => i.id))]),
);
/** Accessory indices in canonical order. */
const CANONICAL = AVATAR_ACCESSORIES.map((a, i) => [AVATAR_ACCESSORY_SLOTS.indexOf(a.slot), i] as const)
  .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  .map(([, i]) => i);
const utf8 = new TextEncoder();

const isWord = (s: string, max: number) => s.length <= max && WORD.test(s);
const isPart = (field: string, id: unknown) => typeof id === 'string' && PART_IDS.get(field)?.has(id) === true;
/** Whether accessory `i` shares a slot with one in the bit set `worn`. */
const slotTaken = (worn: Set<number>, i: number) =>
  [...worn].some((j) => AVATAR_ACCESSORIES[j]!.slot === AVATAR_ACCESSORIES[i]!.slot);
const canonical = (worn: Set<number>) => CANONICAL.filter((i) => worn.has(i)).map((i) => AVATAR_ACCESSORIES[i]!.id);
const ordered = (parts: AvatarParts): AvatarParts => {
  const out: AvatarParts = {};
  for (const f of PART_FIELDS) if (parts[f] !== undefined) out[f] = parts[f];
  return out;
};

/**
 * Read a spec's text as the engine does. A malformed text (too long, a byte outside the charset, a field without `:`
 * or with a bad name, no `v`, a `v` that is not a number) gives no spec; a newer version gives none silently. Inside a
 * version 1 or 2 spec a bad tint or a value that is not an id is dropped (malformed), and an unknown field or id, a
 * repeated field and a second accessory for a taken slot are dropped silently: the first wins.
 */
export function parseAvatarSpec(text: string): AvatarRead {
  const malformed: AvatarRead = { spec: null, malformed: true };
  // `length` counts UTF-16 units, but any non-ASCII text fails the charset test anyway.
  if (text.length === 0 || text.length > MAX_AVATAR_BYTES || !CHARSET.test(text) || RESERVED.test(text)) {
    return malformed;
  }
  const seen: string[] = [];
  let version: number | undefined;
  let tint: string | null = null;
  const worn = new Set<number>();
  const parts: AvatarParts = {};
  let bad = false;
  for (const field of text.split(',').slice(0, MAX_AVATAR_FIELDS)) {
    const colon = field.indexOf(':');
    if (colon < 0) return malformed;
    const name = field.slice(0, colon);
    const value = field.slice(colon + 1);
    if (!isWord(name, MAX_NAME_BYTES)) return malformed;
    if (seen.includes(name)) continue;
    seen.push(name);
    if (name === 'v') {
      if (!VERSION.test(value)) return malformed;
      version = Number(value);
    } else if (name === 'tint') {
      if (HEX6.test(value)) tint = value.toLowerCase();
      else bad = true;
    } else if (name === 'acc') {
      for (const id of value.split('+').slice(0, MAX_ACCESSORY_IDS)) {
        if (!isWord(id, MAX_ID_BYTES)) {
          bad = true;
          continue;
        }
        const i = INDEX.get(id);
        if (i !== undefined && !slotTaken(worn, i)) worn.add(i);
      }
    } else if (PART_IDS.has(name)) {
      if (!isWord(value, MAX_ID_BYTES)) bad = true;
      else if (isPart(name, value)) parts[name as keyof AvatarParts] = value;
    }
    // Phase 1's reserved `parts` field and fields of later writers are ignored.
  }
  if (version === undefined) return malformed;
  if (version !== 1 && version !== 2) return { spec: null, malformed: false };
  const spec: AvatarSpec = { tint, accessories: canonical(worn), parts: ordered(parts) };
  const empty = tint === null && worn.size === 0 && Object.keys(parts).length === 0;
  return { spec: empty ? null : spec, malformed: bad };
}

/** Check a spec before writing it. Null when it is valid. Stricter than reading: nothing is dropped. */
export function validateAvatarSpec(input: AvatarSpecInput): AvatarSpecError | null {
  if (typeof input !== 'object' || input === null) return 'empty';
  const tint: unknown = input.tint ?? null;
  const accessories: unknown = input.accessories ?? [];
  const parts: unknown = input.parts ?? {};
  if (tint !== null && (typeof tint !== 'string' || !HEX6.test(tint))) return 'tint';
  if (!Array.isArray(accessories)) return 'accessory';
  const worn = new Set<number>();
  for (const id of accessories) {
    const i = typeof id === 'string' ? INDEX.get(id) : undefined;
    if (i === undefined) return 'accessory';
    if (slotTaken(worn, i)) return 'slot';
    worn.add(i);
  }
  if (typeof parts !== 'object' || parts === null || Array.isArray(parts)) return 'part';
  let partCount = 0;
  for (const [field, id] of Object.entries(parts)) {
    if (id === undefined || id === null) continue;
    if (!PART_IDS.has(field) || !isPart(field, id)) return 'part';
    partCount++;
  }
  if (tint === null && worn.size === 0 && partCount === 0) return 'empty';
  return canonicalText(input).length > MAX_AVATAR_BYTES ? 'length' : null;
}

/**
 * The canonical text of a valid spec: `v:2`, then the tint in lower case, the accessories in canonical order, the
 * parts in text order and the hair colour, each only when set. Null when `validateAvatarSpec` rejects it.
 */
export function formatAvatarSpec(input: AvatarSpecInput): string | null {
  return validateAvatarSpec(input) === null ? canonicalText(input) : null;
}

/**
 * The canonical text of a complete spec for the author named `name`, for an editor that saves a look: every part slot
 * and the hair colour, the ones `input` leaves out taken from `defaultAvatarParts(name)`, so the saved look never
 * changes with `avatar-faces` or the default faces. Null when `validateAvatarSpec` rejects the completed spec (the
 * longest complete spec fits: a test holds it). An empty `input` gives the author's default face as a spec.
 */
export function formatCompleteAvatarSpec(input: AvatarSpecInput, name: string): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const given = input.parts ?? {};
  const parts: Record<string, string> = { ...defaultAvatarParts(name) };
  for (const [field, id] of Object.entries(given)) if (id !== undefined && id !== null) parts[field] = id;
  return formatAvatarSpec({ ...input, parts: parts as AvatarParts });
}

/** The canonical text of a spec whose fields `validateAvatarSpec` checked. */
function canonicalText(input: AvatarSpecInput): string {
  const worn = new Set((input.accessories ?? []).map((id) => INDEX.get(id)!));
  const fields = [`v:${AVATAR_VERSION}`];
  if (input.tint) fields.push(`tint:${input.tint.toLowerCase()}`);
  if (worn.size) fields.push(`acc:${canonical(worn).join('+')}`);
  const parts = input.parts ?? {};
  for (const f of PART_FIELDS) {
    const id = parts[f];
    if (typeof id === 'string') fields.push(`${f}:${id}`);
  }
  return fields.join(',');
}

/** The colour, `rrggbb`, the engine draws a user of tint `tint` in: Gource's softening of name colours (mixed 60/40 with white, then dimmed by 0.9). Null for a bad tint. */
export function avatarDisplayColour(tint: string): string | null {
  if (!HEX6.test(tint)) return null;
  return [0, 2, 4]
    .map((i) => {
      const c = parseInt(tint.slice(i, i + 2), 16) / 255;
      return Math.round((c * 0.6 + 0.4) * 0.9 * 255)
        .toString(16)
        .padStart(2, '0');
    })
    .join('');
}

/**
 * `line`, one custom log line without its line break, carrying `spec` in its meta field: after the colour slot
 * (an empty one when the line has none), or after the other pairs in place of any `avatar` pair. Null when the
 * spec cannot be written (`validateAvatarSpec`) or the line cannot carry it: not a custom log line (the shape
 * `timestamp|user|A/M/D|/path` with a timestamp and a path; the timestamp's value is not checked), a PR event
 * line (an `ev` pair), or a meta field that would pass `MAX_META_BYTES` or `MAX_META_PAIRS`.
 */
export function logLineWithAvatar(line: string, spec: AvatarSpecInput): string | null {
  const text = formatAvatarSpec(spec);
  if (text === null || LINE_BREAK.test(line)) return null;
  const start = line.startsWith('﻿') ? 1 : 0;
  const stampEnd = line.indexOf('|', start);
  if (stampEnd <= start) return null;
  const userEnd = line.indexOf('|', stampEnd + 1);
  const kindEnd = userEnd < 0 ? -1 : line.indexOf('|', userEnd + 1);
  if (kindEnd < 0 || !KINDS.includes(line.slice(userEnd + 1, kindEnd))) return null;
  const pathEnd = line.indexOf('|', kindEnd + 1);
  if ((pathEnd < 0 ? line.length : pathEnd) === kindEnd + 1) return null;
  const pair = `avatar=${text}`;
  if (pathEnd < 0) return `${line}||${pair}`;
  const slotEnd = line.indexOf('|', pathEnd + 1);
  if (slotEnd < 0) return `${line}|${pair}`;
  const meta = line.slice(slotEnd + 1);
  const pairs = meta === '' ? [] : meta.split(';');
  if (pairs.some((p) => p.startsWith('ev='))) return null;
  const kept = pairs.filter((p) => !p.startsWith('avatar='));
  kept.push(pair);
  const field = kept.join(';');
  if (kept.length > MAX_META_PAIRS || utf8.encode(field).length > MAX_META_BYTES) return null;
  return line.slice(0, slotEnd + 1) + field;
}

/**
 * `log`, one custom log line or a whole log, without its `avatar` pairs: every meta pair whose key is exactly
 * `avatar`, on every line that has a meta field and in every position, PR event lines, pairs past the eighth and
 * fields over `MAX_META_BYTES` included. Pairs are found the way the engine reads them: lines end at `\n`, a line's
 * one trailing `\r` is not part of it, the meta field is everything after the fifth `|`
 * (`timestamp|user|A/M/D|/path|colour|meta`) and pairs are split on `;`. The value is never looked at: the engine
 * percent-decodes and trims it, so `avatar=%20v%3A1%2Cacc%3Aglasses` is a spec. A line that loses pairs keeps the
 * others in order and drops the `|` that an emptied meta field, and then an empty colour slot, leave behind. Every
 * other line is returned unchanged, whether or not the engine would read it.
 *
 * A spec is decoration, not proof of identity: anyone who writes a log line can write one for any name. A host that
 * shows looks as people's own strips a log first and then adds the specs it verified (README.md, "Custom
 * avatars"). Removing a pair can bring a later pair into the first `MAX_META_PAIRS` or a long field under
 * `MAX_META_BYTES`, so other checks of the meta field belong after this.
 */
export function stripAvatarPairs(log: string): string {
  if (!log.includes('avatar=')) return log;
  return log.split('\n').map(stripLine).join('\n');
}

function stripLine(line: string): string {
  if (!line.includes('avatar=')) return line;
  const end = line.endsWith('\r') ? line.length - 1 : line.length;
  let pathEnd = -1;
  for (let n = 0; n < 4; n++) {
    pathEnd = line.indexOf('|', pathEnd + 1);
    if (pathEnd < 0) return line;
  }
  const slotEnd = line.indexOf('|', pathEnd + 1);
  if (slotEnd < 0) return line;
  const pairs = line.slice(slotEnd + 1, end).split(';');
  const kept = pairs.filter((p) => !p.startsWith('avatar='));
  if (kept.length === pairs.length) return line;
  const meta = kept.join(';');
  let head: string;
  if (meta !== '') head = line.slice(0, slotEnd + 1) + meta;
  else if (slotEnd > pathEnd + 1) head = line.slice(0, slotEnd);
  else head = line.slice(0, pathEnd);
  return head + line.slice(end);
}

// Default faces: the parts and hair colour the player gives an author for each slot its spec leaves out (option
// `avatar-faces`). Each slot's pick is a weighted draw over a frozen pool by a keyed hash of the name's UTF-8 bytes
// (64-bit FNV-1a, then SplitMix64 finalisers), with a fixed key, so the same name always gets the same face, and
// `hash-seed` does not change it. The draw is over the frozen pool `AVATAR_FACE_POOL`, so adding parts never changes it.

const M64 = (1n << 64n) - 1n;
const GOLDEN_GAMMA = 0x9e3779b97f4a7c15n;
function mix64(z: bigint): bigint {
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M64;
  return z ^ (z >> 31n);
}
function fnv1a64(bytes: Uint8Array): bigint {
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & M64;
  return h;
}
function keyed(seed: bigint, key: bigint, counter: bigint): bigint {
  const base = mix64(seed ^ mix64((key + GOLDEN_GAMMA) & M64));
  return mix64((base + (((counter + 1n) * GOLDEN_GAMMA) & M64)) & M64);
}
const FACE_SEED = fnv1a64(utf8.encode('avatar.face.v1'));

/** The default face of the author named `name`: one id for every part slot and the hair colour. */
export function defaultAvatarParts(name: string): Required<AvatarParts> {
  const key = fnv1a64(utf8.encode(name));
  const pick = (field: string, counter: number): string => {
    const pool = AVATAR_FACE_POOL.slots[field]!;
    const total = pool.reduce((sum, [, w]) => sum + w, 0);
    let r = keyed(FACE_SEED, key, BigInt(counter)) % BigInt(Math.max(total, 1));
    for (const [id, weight] of pool) {
      const w = BigInt(weight);
      if (r < w) return id;
      r -= w;
    }
    return pool[0]![0];
  };
  const out = {} as Required<AvatarParts>;
  AVATAR_PART_SLOTS.forEach((slot, i) => { out[slot] = pick(slot, i); });
  out.hair = pick('hair', AVATAR_PART_SLOTS.length);
  return out;
}
