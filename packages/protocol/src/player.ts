// SPDX-License-Identifier: MIT

/**
 * How a page gives the player a log to play. A public log goes by URL, in the player's fragment.
 * A log that must stay out of URLs goes by `postMessage`, from the page that opened or embeds the player.
 * Pages talk to the player only through this protocol.
 */
import { ANALYTICS_COMMON_PROPS, ANALYTICS_EVENTS, SIZE_CLASSES, type AnalyticsEvent, type PropType, type PropValue } from './analytics.js';

export const PLAYER_PROTOCOL = 'gource-player';
export const PLAYER_PROTOCOL_VERSION = 1;
/** The hosted service's log cap: the player takes no more than the service would serve. */
export const PLAYER_MAX_LOG_BYTES = 256 * 1024 * 1024;
/** Every chunk but the last has the size `begin` declares, within these bounds. */
export const PLAYER_MIN_CHUNK_BYTES = 64 * 1024;
export const PLAYER_MAX_CHUNK_BYTES = 4 * 1024 * 1024;
/** From the player's `ready` to the sender's `end`; the player gives up after it. */
export const PLAYER_HANDOFF_TIMEOUT_MS = 60_000;
/**
 * What this player understands beyond the base handoff, announced in `features` before `ready`. `avatars`: the
 * supplemental avatar data (`avatars-pending`, `avatars`) that may follow a log handed over by `postMessage`.
 */
export const PLAYER_FEATURES: readonly PlayerFeature[] = Object.freeze(['avatars', 'partial-history'] as const);
/** `partial-history`: the player reads `partial` in `begin` (a link's `partial=1` needs no announcement, only a player that knows it). */
export type PlayerFeature = 'avatars' | 'partial-history';
/** Most `[name, spec]` pairs in one `avatars` message: the engine's cap on names with a custom avatar. */
export const PLAYER_MAX_AVATAR_ENTRIES = 4096;
/** Longest author name in an `avatars` message, in UTF-16 units. */
export const PLAYER_MAX_AVATAR_NAME = 256;
/** Longest spec in an `avatars` message, in bytes (the `avatar` meta value's limit). */
export const PLAYER_MAX_AVATAR_SPEC = 192;
/**
 * How long the player waits, from the moment the log can play, for supplemental avatar data the sender declared
 * before it offers to start without it, and before it starts without it.
 */
export const PLAYER_AVATARS_NOTICE_MS = 1000;
export const PLAYER_AVATARS_LIMIT_MS = 4000;
/**
 * The largest avatar data document the player reads from a link's `avatars` URL, in bytes: every list within the
 * protocol's limits fits when `JSON.stringify` writes it (4096 pairs of a 256-unit name, at most 768 bytes of UTF-8,
 * and a 192-byte spec).
 */
export const PLAYER_MAX_AVATAR_DATA_BYTES = 4 * 1024 * 1024;
/** The longest fragment `playerUrl` builds and `parsePlayerFragment` reads. */
export const PLAYER_MAX_FRAGMENT = 16384;
/**
 * How the player fetches a `src` log: never with cookies or other credentials, so a link can only
 * ever play what anyone could download, and never through a redirect, which could leave the allowed
 * sources. Owner-only logs go by `postMessage` instead.
 */
export const PLAYER_LOG_FETCH = Object.freeze({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' } as const);

const MAX_OPTIONS = 64;
const MAX_OPTION_VALUE = 1024;
const MAX_TITLE = 200;
const MAX_SRC = 2048;
const OPTION_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const HANDOFF_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** C0 and C1 controls and bidirectional overrides: a title is shown as text, never reordered. */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

/** One author's custom avatar in an `avatars` message: the log's author name, and the text form of an `avatar` meta value. */
export type PlayerAvatarEntry = readonly [name: string, spec: string];

/** Gource option values by option name, applied before playback starts. */
export type PlayerOptions = Readonly<Record<string, string>>;

export interface PlayerUrlHandoff {
  /** The URL the player fetches the log from: absolute, or a path on the player's own origin. */
  src: string;
  title?: string;
  options: PlayerOptions;
  /**
   * The URL of the log's supplemental avatar data (`parsePlayerAvatarData`), fetched beside the log under the same
   * rules as `src`. `parsePlayerFragment` leaves out one that `src` would refuse, so the log plays without avatars.
   */
  avatars?: string;
  /**
   * The page people open to see this log, at one of the sources: "Copy link" gives its address (`playerShareUrl`)
   * instead of the player's own long link. `parsePlayerFragment` leaves out one that is not, and the player's own
   * link is copied.
   */
  share?: string;
  /**
   * The log holds only the most recent part of the history (a service's limit). The player then states no years or
   * contributors of it, in a recording's cards. Fragment `partial=1`; a player older than the `partial-history` feature
   * refuses a link with it.
   */
  partial?: boolean;
}

/** `cancelled`: the player gave up waiting, because the person opened another log. */
export type PlayerErrorCode = 'version' | 'invalid' | 'size' | 'order' | 'timeout' | 'cancelled';

interface Envelope { protocol: typeof PLAYER_PROTOCOL; version: typeof PLAYER_PROTOCOL_VERSION }
export type PlayerMessage = Envelope & (
  /** Player to sender: loaded and waiting for a log. */
  | { type: 'ready' }
  /** Sender to player: a log of `bytes` bytes follows in `chunks` chunks of `chunk_bytes` (the last may be shorter). */
  | { type: 'begin'; id: string; bytes: number; chunk_bytes: number; chunks: number; title?: string; options: PlayerOptions;
    /** Only the most recent part of the history; only to a player that announced `partial-history`. */
    partial?: true }
  /** Sender to player: chunk `seq` (from 0), transferred. */
  | { type: 'chunk'; id: string; seq: number; data: ArrayBuffer }
  | { type: 'end'; id: string }
  /** Player to sender: the whole log arrived and playback starts. */
  | { type: 'ack'; id: string }
  | { type: 'error'; id?: string; code: PlayerErrorCode }
  /**
   * Player to sender: how playback went, as one of `PLAYER_EVENTS` with only that event's own properties, never
   * the page's common ones, each a fixed word, a short code or a bounded number. The sender may count it under its
   * own policy, or ignore it.
   */
  | { type: 'event'; event: AnalyticsEvent; props: Readonly<Record<string, PropValue>> }
  /**
   * Player to sender: the replay on screen reached its end and stopped there, by playing or by the person moving to it,
   * so a page that embeds the player may show what comes next. Sent again each time; never while a recording runs or
   * with `loop`. It carries nothing, and is not a count: `playback_ended` says how the whole session went.
   */
  | { type: 'replay-ended' }
  /**
   * Player to sender, just before `ready`: the features of `PLAYER_FEATURES` this player has. An old player sends
   * none, so a sender sends the messages of a feature only to a player that announced it.
   */
  | { type: 'features'; features: readonly PlayerFeature[] }
  /**
   * Sender to player, between `begin` and `end` of log `id`, at most once: supplemental avatar data for this log
   * follows in one `avatars` message. Only to a player that announced the `avatars` feature. Avatar data never fails
   * the log: a declaration out of place is ignored, and a second one makes the data none.
   */
  | { type: 'avatars-pending'; id: string }
  /**
   * Sender to player, once, after `avatars-pending` (before or after `end`): each author's custom avatar by author
   * name, applied as an `avatar` meta value on that author's log lines would be, and in place of any the log gives
   * that name. An empty list: there is none. The first pair of a name wins. A malformed, repeated or undeclared
   * list never fails the log: after a declaration it makes the data none, without one it is ignored.
   */
  | { type: 'avatars'; id: string; avatars: readonly PlayerAvatarEntry[] }
  /**
   * The avatar preview (`?avatar-preview`, viewer#182). Sender to player: show `spec`, the text form of an `avatar`
   * meta value (empty: the default look), for the log name `name`, which seeds the default face; `view` picks the
   * avatars drawn and `background` the colour behind them. `seq` is echoed by `avatar-preview-state`.
   */
  | { type: 'avatar-preview'; seq: number; spec: string; name: string; view?: AvatarPreviewView; background?: string }
  /** Player to sender: the avatar preview is drawn and takes `avatar-preview` messages; the spec version and catalogue revision it reads. */
  | { type: 'avatar-preview-ready'; spec: number; revision: number }
  /**
   * Player to sender, after each `avatar-preview`: its `seq`, whether the spec gives an avatar (false: the default
   * look shows), the canonical text of what is drawn (empty for the default look) and the ids the player dropped.
   */
  | { type: 'avatar-preview-state'; seq: number; ok: boolean; applied: string; dropped: readonly string[] }
);
/** The longest `spec` and `name` of an `avatar-preview` message. */
export const PLAYER_MAX_AVATAR_PREVIEW_TEXT = 256;
/** Which avatars the preview draws: as it always shows, as it shows during AI-assisted work, or both side by side. */
export type AvatarPreviewView = 'both' | 'base' | 'ai';
const PREVIEW_VIEWS: readonly string[] = ['both', 'base', 'ai'];
const MAX_SEQ = 2 ** 31 - 1;
const MAX_DROPPED = 32;
type Body<T extends PlayerMessage['type']> = Omit<Extract<PlayerMessage, { type: T }>, keyof Envelope>;

export function playerMessage<T extends PlayerMessage['type']>(body: Body<T> & { type: T }): PlayerMessage {
  return { protocol: PLAYER_PROTOCOL, version: PLAYER_PROTOCOL_VERSION, ...body } as PlayerMessage;
}

const invalid = () => new Error('Invalid player handoff.');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) =>
  required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const count = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const title = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_TITLE && !UNSAFE_TEXT.test(value);

const previewText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= PLAYER_MAX_AVATAR_PREVIEW_TEXT && !UNSAFE_TEXT.test(value);
const SPEC_TEXT = /^[\x21-\x7e]*$/;
const SPEC_RESERVED = /[%;|=]/;
const HEX6 = /^[0-9a-fA-F]{6}$/;
const WORD = /^[a-z][a-z0-9-]{0,23}$/;
/** An author name as a custom log line can carry it, shown as text: no `|`, no line break, no control or bidi override. */
const avatarName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= PLAYER_MAX_AVATAR_NAME && !UNSAFE_TEXT.test(value) && !value.includes('|');
/** A spec's text: what an `avatar` meta value may hold. The engine's parser decides whether it gives an avatar. */
const avatarSpecText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= PLAYER_MAX_AVATAR_SPEC && SPEC_TEXT.test(value) && !SPEC_RESERVED.test(value);

function validAvatarEntries(value: unknown): value is readonly PlayerAvatarEntry[] {
  return Array.isArray(value) && value.length <= PLAYER_MAX_AVATAR_ENTRIES && value.every((entry) =>
    Array.isArray(entry) && entry.length === 2 && avatarName(entry[0]) && avatarSpecText(entry[1]));
}

function validFeatures(value: unknown): value is readonly PlayerFeature[] {
  // Words this version does not know are allowed, so a newer player's announcement still reads.
  return Array.isArray(value) && value.length <= 16 && value.every((f) => typeof f === 'string' && WORD.test(f))
    && new Set(value).size === value.length;
}

function validOptions(value: unknown): value is PlayerOptions {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= MAX_OPTIONS && entries.every(([name, option]) =>
    OPTION_NAME.test(name) && typeof option === 'string' && option.length <= MAX_OPTION_VALUE);
}

/** The events a player sends the page that opened or embeds it: a log, its playback and its recording. */
export const PLAYER_EVENTS: readonly AnalyticsEvent[] = Object.freeze([
  'log_opened', 'playback_started', 'playback_ended', 'recording_started', 'recording_finished', 'recording_failed',
] as const);
/** The largest number a player event carries: counts, milliseconds, seconds and frame rates are below it. */
const MAX_EVENT_NUMBER = 1e9;
/** What each text property of a player event may hold: a fixed word or a short code, never a name, a path or a URL. */
const EVENT_TEXT: Readonly<Record<string, (value: string) => boolean>> = Object.freeze({
  source: (value: string) => value === 'url' || value === 'message' || value === 'file',
  log_size: (value: string) => SIZE_CLASSES.includes(value),
  resolution: (value: string) => /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/.test(value),
  reason: (value: string) => /^[a-z][a-z0-9_]{0,63}$/.test(value),
});

/** A player event with only its own properties, each of its type and within its values. */
function validEvent(event: unknown, props: unknown): boolean {
  if (typeof event !== 'string' || !PLAYER_EVENTS.includes(event as AnalyticsEvent) || !isRecord(props)) return false;
  const schema: Readonly<Record<string, PropType>> = ANALYTICS_EVENTS[event as AnalyticsEvent];
  return Object.entries(props).every(([key, value]) => {
    if (ANALYTICS_COMMON_PROPS.includes(key) || !Object.hasOwn(schema, key)) return false;
    if (schema[key] === 'string') return typeof value === 'string' && Object.hasOwn(EVENT_TEXT, key) && EVENT_TEXT[key]!(value);
    if (schema[key] === 'number') return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_EVENT_NUMBER;
    return typeof value === 'boolean';
  });
}

const loopback = (url: URL) => url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';

/**
 * Exact origins allowed to hand the player a log, or to serve one by URL. HTTPS only; `loopback`
 * also allows http://localhost, 127.0.0.1 and [::1], for development only. No paths or wildcards.
 */
export function parsePlayerOrigins(value: readonly string[], { loopback: allowLoopback = false } = {}): readonly string[] {
  if (!Array.isArray(value) || value.length > 16) throw invalid();
  const origins: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !/^https?:\/\/(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)(?::[0-9]{1,5})?$/.test(entry)) throw invalid();
    let url: URL;
    try { url = new URL(entry); } catch { throw invalid(); }
    if (url.protocol !== 'https:' && !(allowLoopback && loopback(url))) throw invalid();
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  return Object.freeze(origins);
}

/** Whether a message or log source comes from an allowed origin: an exact match, never a prefix. */
export function playerOriginAllowed(origin: string, allowed: readonly string[]): boolean {
  return origin !== 'null' && allowed.includes(origin);
}

function checkSrc(src: unknown, player: URL, sources: readonly string[]): string {
  if (typeof src !== 'string' || !src || src.length > MAX_SRC) throw invalid();
  let url: URL;
  // A path is the player's own origin: a log it serves itself, as the CLI does.
  try { url = new URL(src, player); } catch { throw invalid(); }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.hash) throw invalid();
  if (url.origin !== player.origin && !playerOriginAllowed(url.origin, sources)) throw invalid();
  if (url.origin === player.origin && url.pathname === player.pathname && url.search === player.search) throw invalid();
  return url.href;
}

/** A page on one of the sources: never the player's own origin, so a link to it can always be told from the player's. */
function checkShare(share: unknown, sources: readonly string[]): string {
  if (typeof share !== 'string' || !share || share.length > MAX_SRC) throw invalid();
  let url: URL;
  try { url = new URL(share); } catch { throw invalid(); }
  if (url.username || url.password || share.includes('#') || !playerOriginAllowed(url.origin, sources)) throw invalid();
  return url.href;
}

function playerPage(player: string): URL {
  if (typeof player !== 'string' || player.includes('#')) throw invalid();
  let url: URL;
  try { url = new URL(player); } catch { throw invalid(); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url))) throw invalid();
  return url;
}

/**
 * The player URL for a public log: everything goes in the fragment, which is never sent to a server.
 * Refuses a handoff whose fragment would exceed `PLAYER_MAX_FRAGMENT`, so the player can read every URL it builds.
 */
export function playerUrl(player: string, handoff: PlayerUrlHandoff, sources: readonly string[]): string {
  const url = playerPage(player);
  const params = new URLSearchParams({ src: checkSrc(handoff.src, url, sources) });
  if (handoff.title !== undefined) {
    if (!title(handoff.title)) throw invalid();
    params.set('title', handoff.title);
  }
  if (handoff.avatars !== undefined) params.set('avatars', checkSrc(handoff.avatars, url, sources));
  if (handoff.share !== undefined) params.set('share', checkShare(handoff.share, sources));
  if (handoff.partial !== undefined && typeof handoff.partial !== 'boolean') throw invalid();
  if (handoff.partial) params.set('partial', '1');
  if (!validOptions(handoff.options)) throw invalid();
  for (const [name, value] of Object.entries(handoff.options)) params.set(`o.${name}`, value);
  const fragment = params.toString();
  if (fragment.length > PLAYER_MAX_FRAGMENT) throw invalid();
  url.hash = fragment;
  return url.href;
}

/**
 * The address "Copy link" gives for a log with a `share` page: that page, with the option values that make this view in
 * its fragment (`#seconds-per-day=1`), where no server sees them. The page gives them back as a handoff's `options`.
 */
export function playerShareUrl(share: string, options: PlayerOptions): string {
  if (!validOptions(options)) throw invalid();
  const url = new URL(share);
  url.hash = new URLSearchParams(options).toString();
  return url.href;
}

/**
 * Reads the player's own fragment. `player` is the player page's URL; `sources` the origins it may fetch logs from.
 * Keys: `src`, `title`, `o.<option>`, `avatars`, `share` and `partial` (only `1`); any other, or a repeated one,
 * refuses the link. An
 * `avatars` URL that `src` would refuse is left out, and the log plays without avatars. A `share` page that is not on
 * one of the sources is left out too.
 */
export function parsePlayerFragment(hash: string, player: string, sources: readonly string[]): PlayerUrlHandoff {
  if (typeof hash !== 'string') throw invalid();
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash;
  if (fragment.length > PLAYER_MAX_FRAGMENT) throw invalid();
  const page = new URL(player);
  page.hash = '';
  const seen = new Set<string>(), options: Record<string, string> = {};
  let src: string | undefined, name: string | undefined, avatars: string | undefined, share: string | undefined;
  let partial = false;
  for (const [key, value] of new URLSearchParams(fragment)) {
    if (seen.has(key)) throw invalid();
    seen.add(key);
    if (key === 'src') src = value;
    else if (key === 'title') name = value;
    else if (key === 'avatars') avatars = value;
    else if (key === 'share') share = value;
    else if (key === 'partial' && value === '1') partial = true;
    // Checked before it is a key, so `o.__proto__` cannot slip past as a prototype assignment.
    else if (key.startsWith('o.') && OPTION_NAME.test(key.slice(2))) options[key.slice(2)] = value;
    else throw invalid();
  }
  if (name !== undefined && !title(name)) throw invalid();
  if (!validOptions(options)) throw invalid();
  const handoff: PlayerUrlHandoff = { src: checkSrc(src, page, sources), ...(name === undefined ? {} : { title: name }), options,
    ...(partial ? { partial: true } : {}) };
  if (avatars !== undefined) {
    try { handoff.avatars = checkSrc(avatars, page, sources); } catch { /* Not an allowed source: no avatars. */ }
  }
  if (share !== undefined) {
    try { handoff.share = checkShare(share, sources); } catch { /* Not a page of an allowed source: the player's own link. */ }
  }
  return handoff;
}

/**
 * Reads the avatar data document a link's `avatars` URL serves: exactly `{"avatars": [[name, spec], ...]}`, with the
 * limits and rules of the `avatars` message, the first pair of a name winning. Null for anything else, which the
 * player treats as no avatar data. `text` is the response body, at most `PLAYER_MAX_AVATAR_DATA_BYTES` bytes.
 */
export function parsePlayerAvatarData(text: string): readonly PlayerAvatarEntry[] | null {
  if (typeof text !== 'string' || text.length > PLAYER_MAX_AVATAR_DATA_BYTES) return null;
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  if (!isRecord(data) || !exactKeys(data, ['avatars']) || !validAvatarEntries(data.avatars)) return null;
  return firstPerName(data.avatars);
}

/** The avatar data document for `avatars`, as `parsePlayerAvatarData` reads it. Throws on a list outside the limits. */
export function playerAvatarData(avatars: readonly PlayerAvatarEntry[]): string {
  if (!validAvatarEntries(avatars)) throw invalid();
  return JSON.stringify({ avatars: avatars.map(([name, spec]) => [name, spec]) });
}

/**
 * Validates one `postMessage` payload. Null for anything that is not this protocol, which the receiver
 * ignores. An error code for this protocol in a wrong version or shape.
 */
export function parsePlayerMessage(data: unknown): { message: PlayerMessage } | { code: PlayerErrorCode } | null {
  if (!isRecord(data) || data.protocol !== PLAYER_PROTOCOL) return null;
  if (data.version !== PLAYER_PROTOCOL_VERSION) return { code: 'version' };
  const base = ['protocol', 'version', 'type'];
  const id = (value: unknown) => typeof value === 'string' && HANDOFF_ID.test(value);
  let ok: boolean;
  switch (data.type) {
    case 'ready': case 'replay-ended': ok = exactKeys(data, base); break;
    case 'begin':
      ok = exactKeys(data, [...base, 'id', 'bytes', 'chunk_bytes', 'chunks', 'options'], ['title', 'partial']) && id(data.id)
        && (data.partial === undefined || data.partial === true)
        && count(data.bytes, 1, PLAYER_MAX_LOG_BYTES) && count(data.chunk_bytes, PLAYER_MIN_CHUNK_BYTES, PLAYER_MAX_CHUNK_BYTES)
        && data.chunks === Math.ceil((data.bytes as number) / (data.chunk_bytes as number))
        && (data.title === undefined || title(data.title)) && validOptions(data.options);
      break;
    case 'chunk':
      ok = exactKeys(data, [...base, 'id', 'seq', 'data']) && id(data.id) && count(data.seq, 0, PLAYER_MAX_LOG_BYTES)
        && data.data instanceof ArrayBuffer;
      break;
    case 'end': case 'ack': ok = exactKeys(data, [...base, 'id']) && id(data.id); break;
    case 'error':
      ok = exactKeys(data, [...base, 'code'], ['id']) && (data.id === undefined || id(data.id))
        && ['version', 'invalid', 'size', 'order', 'timeout', 'cancelled'].includes(data.code as string);
      break;
    case 'event': ok = exactKeys(data, [...base, 'event', 'props']) && validEvent(data.event, data.props); break;
    case 'features': ok = exactKeys(data, [...base, 'features']) && validFeatures(data.features); break;
    case 'avatars-pending': ok = exactKeys(data, [...base, 'id']) && id(data.id); break;
    case 'avatars': ok = exactKeys(data, [...base, 'id', 'avatars']) && id(data.id) && validAvatarEntries(data.avatars); break;
    case 'avatar-preview':
      ok = exactKeys(data, [...base, 'seq', 'spec', 'name'], ['view', 'background']) && count(data.seq, 0, MAX_SEQ)
        && previewText(data.spec) && previewText(data.name)
        && (data.view === undefined || PREVIEW_VIEWS.includes(data.view as string))
        && (data.background === undefined || (typeof data.background === 'string' && HEX6.test(data.background)));
      break;
    case 'avatar-preview-ready':
      ok = exactKeys(data, [...base, 'spec', 'revision']) && count(data.spec, 1, 999) && count(data.revision, 1, MAX_SEQ);
      break;
    case 'avatar-preview-state':
      ok = exactKeys(data, [...base, 'seq', 'ok', 'applied', 'dropped']) && count(data.seq, 0, MAX_SEQ) && typeof data.ok === 'boolean'
        && (data.applied === '' || avatarSpecText(data.applied))
        && Array.isArray(data.dropped) && data.dropped.length <= MAX_DROPPED
        && data.dropped.every((d: unknown) => typeof d === 'string' && WORD.test(d));
      break;
    default: ok = false;
  }
  return ok ? { message: data as unknown as PlayerMessage } : { code: 'invalid' };
}

export type HandoffResult =
  /** Not this protocol, a player-to-sender message, or anything after the handoff ended: nothing changed. */
  | { kind: 'ignored' }
  | { kind: 'pending' }
  /**
   * The log arrived. `avatars` is absent when the sender declared no supplemental avatar data, the list when it
   * arrived with the log, and `pending` when it is still to come: then the receiver takes one more message, reported
   * as `avatars`.
   */
  | { kind: 'complete'; id: string; log: Uint8Array; title?: string; options: PlayerOptions; avatars?: readonly PlayerAvatarEntry[] | 'pending';
    partial?: true }
  /** The supplemental avatar data declared for log `id`, after the log: empty when the sender sent none, gave up or sent a bad list. */
  | { kind: 'avatars'; id: string; avatars: readonly PlayerAvatarEntry[] }
  /** The handoff failed. Reported once; everything after it is ignored. */
  | { kind: 'error'; id?: string; code: PlayerErrorCode };

/** `entries` with only the first pair of each name. */
function firstPerName(entries: readonly PlayerAvatarEntry[]): readonly PlayerAvatarEntry[] {
  const seen = new Set<string>();
  return entries.filter(([name]) => !seen.has(name) && (seen.add(name), true));
}

/**
 * The player's side of a `postMessage` handoff: one log, in order, with the protocol's fixed limits, and the
 * supplemental avatar data its sender declares for it. The first error in the log's own messages ends it, and so does
 * completion, unless avatar data is still to come: then only that one message counts. Avatar data never ends it: a
 * bad supplement is none. Later messages are ignored. Origin and source checks belong to the caller, before this.
 */
export class PlayerHandoffReceiver {
  private begin: Extract<PlayerMessage, { type: 'begin' }> | null = null;
  private readonly parts: Uint8Array[] = [];
  private received = 0;
  private state: 'waiting' | 'receiving' | 'supplement' | 'closed' = 'waiting';
  private declared = false;
  private avatars: readonly PlayerAvatarEntry[] | null = null;

  receive(data: unknown): HandoffResult {
    if (this.state === 'closed') return { kind: 'ignored' };
    const parsed = parsePlayerMessage(data);
    if (parsed === null) return { kind: 'ignored' };
    if (this.state === 'supplement') return this.supplement(data, parsed);
    // Avatar data is supplemental: whatever is wrong with it, the log still arrives.
    const type = (data as Record<string, unknown>).type;
    if (type === 'avatars-pending' || type === 'avatars') return this.early(type, parsed);
    if ('code' in parsed) return this.fail(parsed.code, this.begin?.id);
    const message = parsed.message;
    // A sender that gives up says so for its handoff; the player's own messages change nothing.
    if (message.type === 'error' && this.begin && message.id === this.begin.id) return this.fail(message.code, message.id);
    if (message.type === 'ready' || message.type === 'ack' || message.type === 'error' || message.type === 'event'
      || message.type === 'features' || message.type === 'replay-ended') return { kind: 'ignored' };
    // The avatar preview's messages are another mode's (apps/player, `?avatar-preview`).
    if (message.type === 'avatar-preview' || message.type === 'avatar-preview-ready' || message.type === 'avatar-preview-state') {
      return { kind: 'ignored' };
    }
    if (message.type === 'begin') {
      if (this.state !== 'waiting') return this.fail('order', this.begin?.id);
      this.begin = message;
      this.state = 'receiving';
      return { kind: 'pending' };
    }
    const begin = this.begin;
    if (!begin || !('id' in message) || message.id !== begin.id) return this.fail('order', begin?.id);
    if (message.type === 'chunk') {
      if (message.seq !== this.parts.length || message.seq >= begin.chunks) return this.fail('order', begin.id);
      const size = message.data.byteLength;
      const expected = message.seq === begin.chunks - 1 ? begin.bytes - begin.chunk_bytes * (begin.chunks - 1) : begin.chunk_bytes;
      if (size !== expected) return this.fail('size', begin.id);
      this.parts.push(new Uint8Array(message.data));
      this.received += size;
      return { kind: 'pending' };
    }
    if (this.parts.length !== begin.chunks || this.received !== begin.bytes) return this.fail('order', begin.id);
    const log = new Uint8Array(this.received);
    let at = 0;
    for (const part of this.parts.splice(0)) { log.set(part, at); at += part.byteLength; }
    const avatars = !this.declared ? undefined : this.avatars ?? 'pending';
    this.state = avatars === 'pending' ? 'supplement' : 'closed';
    return {
      kind: 'complete', id: begin.id, log, ...(begin.title === undefined ? {} : { title: begin.title }), options: begin.options,
      ...(avatars === undefined ? {} : { avatars }), ...(begin.partial ? { partial: true } : {}),
    };
  }

  /**
   * `avatars-pending` or `avatars` before the log is complete. A declaration for this log, once, and one good list
   * after it are taken. Anything else (malformed, before `begin`, another id, a repeat, a list without a declaration)
   * never fails the log: once a declaration stands it makes the supplement none, and without one it is ignored.
   */
  private early(type: 'avatars-pending' | 'avatars', parsed: { message: PlayerMessage } | { code: PlayerErrorCode }): HandoffResult {
    const message = 'code' in parsed ? null : parsed.message;
    const ours = message !== null && this.begin !== null && 'id' in message && message.id === this.begin.id;
    if (type === 'avatars-pending' && ours && !this.declared) {
      this.declared = true;
      return { kind: 'pending' };
    }
    if (type === 'avatars' && ours && this.declared && this.avatars === null && message.type === 'avatars') {
      this.avatars = firstPerName(message.avatars);
      return { kind: 'pending' };
    }
    if (!this.declared) return { kind: 'ignored' };
    this.avatars = [];
    return { kind: 'pending' };
  }

  /** After the log: only the declared `avatars` message counts. A bad one, or the sender giving up, is none. */
  private supplement(data: unknown, parsed: { message: PlayerMessage } | { code: PlayerErrorCode }): HandoffResult {
    const id = this.begin!.id;
    const done = (avatars: readonly PlayerAvatarEntry[]): HandoffResult => {
      this.state = 'closed';
      return { kind: 'avatars', id, avatars };
    };
    if ('code' in parsed) {
      const record = data as Record<string, unknown>;
      return record.type === 'avatars' && record.id === id ? done([]) : { kind: 'ignored' };
    }
    const message = parsed.message;
    if (message.type === 'avatars' && message.id === id) return done(firstPerName(message.avatars));
    if (message.type === 'error' && message.id === id) return done([]);
    return { kind: 'ignored' };
  }

  /** The handoff did not finish in time. Waiting for avatar data after the log is the caller's own clock. */
  timeout(): HandoffResult {
    return this.state === 'closed' || this.state === 'supplement' ? { kind: 'ignored' } : this.fail('timeout', this.begin?.id);
  }

  /** The player stops waiting for this handoff (another log was opened), or for its avatar data, which it then never reports. */
  cancel(): HandoffResult {
    if (this.state === 'supplement') {
      this.state = 'closed';
      return { kind: 'ignored' };
    }
    return this.state === 'closed' ? { kind: 'ignored' } : this.fail('cancelled', this.begin?.id);
  }

  private fail(code: PlayerErrorCode, id?: string): HandoffResult {
    this.state = 'closed';
    this.parts.length = 0;
    return { kind: 'error', ...(id === undefined ? {} : { id }), code };
  }
}

/** Whether a player's `features` message announces `feature`: only then may a sender use that feature's messages. */
export function playerSupports(message: PlayerMessage, feature: PlayerFeature): boolean {
  return message.type === 'features' && message.features.includes(feature);
}

/**
 * The sender's `avatars` message for log `id`: each author's spec by author name. Throws on a bad id, more than
 * `PLAYER_MAX_AVATAR_ENTRIES` pairs, or a name or spec outside the protocol's limits; send `[]` for none. Send it
 * only after `avatars-pending`, and only to a player that announced the `avatars` feature.
 */
export function playerAvatarsMessage(id: string, avatars: readonly PlayerAvatarEntry[]): PlayerMessage {
  if (!HANDOFF_ID.test(id) || !validAvatarEntries(avatars)) throw invalid();
  return playerMessage({ type: 'avatars', id, avatars: avatars.map(([name, spec]) => [name, spec] as const) });
}

/**
 * The sender's messages for one log: `begin`, the chunks and `end`. Each chunk's buffer is a fresh copy of
 * exactly its bytes (never the log's whole underlying buffer, which a view such as Node's `Buffer` shares
 * with other data), so it can be transferred.
 */
/** `partial`: send only to a player that announced `partial-history`. */
export function playerHandoffMessages(log: Uint8Array, handoff: { id: string; title?: string; options: PlayerOptions; partial?: boolean },
  chunkBytes = PLAYER_MAX_CHUNK_BYTES): PlayerMessage[] {
  if (!HANDOFF_ID.test(handoff.id) || !count(chunkBytes, PLAYER_MIN_CHUNK_BYTES, PLAYER_MAX_CHUNK_BYTES)
    || !(log.buffer instanceof ArrayBuffer) || !count(log.byteLength, 1, PLAYER_MAX_LOG_BYTES)
    || (handoff.title !== undefined && !title(handoff.title)) || !validOptions(handoff.options)) throw invalid();
  const chunks: PlayerMessage[] = [];
  for (let at = 0; at < log.byteLength; at += chunkBytes) {
    const data = log.buffer.slice(log.byteOffset + at, log.byteOffset + Math.min(at + chunkBytes, log.byteLength));
    chunks.push(playerMessage({ type: 'chunk', id: handoff.id, seq: chunks.length, data }));
  }
  return [
    playerMessage({ type: 'begin', id: handoff.id, bytes: log.byteLength, chunk_bytes: chunkBytes, chunks: chunks.length,
      ...(handoff.title === undefined ? {} : { title: handoff.title }), options: handoff.options,
      ...(handoff.partial ? { partial: true as const } : {}) }),
    ...chunks,
    playerMessage({ type: 'end', id: handoff.id }),
  ];
}
