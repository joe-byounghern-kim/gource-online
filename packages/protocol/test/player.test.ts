// SPDX-License-Identifier: MIT
import { Buffer } from 'node:buffer';
import { test, expect } from '@playwright/test';
import {
  PLAYER_LOG_FETCH, PLAYER_MAX_CHUNK_BYTES, PLAYER_MAX_FRAGMENT, PLAYER_MAX_LOG_BYTES, PLAYER_MIN_CHUNK_BYTES, PLAYER_PROTOCOL,
  PLAYER_MAX_AVATAR_PREVIEW_TEXT, PLAYER_PROTOCOL_VERSION, PlayerHandoffReceiver, PLAYER_FEATURES, PLAYER_MAX_AVATAR_ENTRIES,
  PLAYER_MAX_AVATAR_NAME, PLAYER_MAX_AVATAR_DATA_BYTES, parsePlayerAvatarData, playerAvatarData, playerAvatarsMessage, playerSupports, parsePlayerFragment, parsePlayerMessage, parsePlayerOrigins, playerHandoffMessages,
  playerMessage, playerOriginAllowed, playerShareUrl, playerUrl, PLAYER_EVENTS, SIZE_CLASSES, type HandoffResult, type PlayerMessage,
} from '../src/index.js';

const PLAYER = 'https://viewer.example.test/';
const SOURCES = ['https://app.example.test'];
const envelope = { protocol: PLAYER_PROTOCOL, version: PLAYER_PROTOCOL_VERSION };
const K = PLAYER_MIN_CHUNK_BYTES;
const bytes = (length: number) => Uint8Array.from({ length }, (_, i) => i % 251);
/** As the player receives it: through structured clone, buffers transferred. */
const delivered = (messages: PlayerMessage[]): unknown[] => messages.map((m) => structuredClone(m, { transfer: m.type === 'chunk' ? [m.data] : [] }));
const deliver = (receiver: PlayerHandoffReceiver, messages: unknown[]) => messages.map((m) => receiver.receive(m));
const outcome = (results: HandoffResult[]) => results.find((r) => r.kind === 'error' || r.kind === 'complete') ?? results.at(-1);

test('a public log URL round-trips through the fragment, with its title and options', () => {
  const url = playerUrl(PLAYER, { src: 'https://app.example.test/api/log?x=1&y=2', title: 'owner/repo & 저장소', options: { 'seconds-per-day': '0.5', hide: 'date,files' } }, SOURCES);
  expect(new URL(url).search).toBe('');
  expect(parsePlayerFragment(new URL(url).hash, PLAYER, SOURCES)).toEqual({
    src: 'https://app.example.test/api/log?x=1&y=2', title: 'owner/repo & 저장소', options: { 'seconds-per-day': '0.5', hide: 'date,files' } });
  // The player's own origin is always a source, for a log it serves itself.
  expect(parsePlayerFragment('#src=%2Flog', PLAYER, [])).toEqual({ src: 'https://viewer.example.test/log', options: {} });
  expect(PLAYER_LOG_FETCH).toEqual({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
});

test('every URL playerUrl builds is one the player reads, and one past the limit is refused when built', () => {
  // Percent-encoding multiplies non-ASCII values; the cap applies to the encoded fragment.
  const options: Record<string, string> = {};
  for (let i = 0; i < 64; i++) options[`o${i}`] = '가'.repeat(1024);
  expect(() => playerUrl(PLAYER, { src: '/log', options }, [])).toThrow('Invalid player handoff.');
  const fit: Record<string, string> = {};
  let built = '';
  for (let i = 0; i < 64; i++) {
    try { built = playerUrl(PLAYER, { src: '/log', options: { ...fit, [`o${i}`]: 'x'.repeat(1024) } }, []); } catch { break; }
    fit[`o${i}`] = 'x'.repeat(1024);
  }
  expect(Object.keys(fit).length).toBeGreaterThan(1);
  expect(new URL(built).hash.length - 1).toBeLessThanOrEqual(PLAYER_MAX_FRAGMENT);
  expect(Object.keys(parsePlayerFragment(new URL(built).hash, PLAYER, []).options).length).toBe(Object.keys(fit).length);
});

test('the fragment refuses other origins, credentials, odd schemes, unknown or repeated keys and bad options', () => {
  for (const hash of [
    '', '#title=x', '#src=', '#src=.', '#src=%2F', '#src=https%3A%2F%2Fevil.example.test%2Flog', '#src=https%3A%2F%2Fapp.example.test.evil.test%2Flog',
    '#src=%2F%2Fevil.example.test%2Flog', '#src=%5C%5Cevil.example.test%2Flog', '#src=data%3Atext%2Fplain%2Cx', '#src=javascript%3Aalert(1)',
    '#src=https%3A%2F%2Fuser%3Apass%40app.example.test%2Flog', '#src=https%3A%2F%2Fapp.example.test%2Flog%23x',
    '#src=%2Flog&src=%2Fother', '#src=%2Flog&extra=1', '#src=%2Flog&o.Bad=1', '#src=%2Flog&o.=1', '#src=%2Flog&o.__proto__=x',
    `#src=%2Flog&title=${'x'.repeat(201)}`, '#src=%2Flog&title=%E2%80%AEevil', '#src=%2Flog&title=a%0Ab',
    `#src=%2Flog&o.hide=${'x'.repeat(1025)}`, `#src=%2F${'x'.repeat(2048)}`, `#src=%2Flog&title=${'x'.repeat(PLAYER_MAX_FRAGMENT)}`,
  ]) expect(() => parsePlayerFragment(hash, PLAYER, SOURCES), hash).toThrow('Invalid player handoff.');
  for (const player of ['http://viewer.example.test/', `${PLAYER}#x`, `${PLAYER}#`, 'not a url'])
    expect(() => playerUrl(player, { src: '/log', options: {} }, []), player).toThrow('Invalid player handoff.');
  expect(() => playerUrl(PLAYER, { src: 'https://evil.example.test/log', options: {} }, SOURCES)).toThrow();
  expect(() => playerUrl(PLAYER, { src: '/log', title: '‮evil', options: {} }, [])).toThrow();
});

test('allowed origins are exact HTTPS origins, loopback only when asked for, and match only exactly', () => {
  expect(parsePlayerOrigins(['https://APP.example.test', 'https://app.example.test:443', 'https://[::1]:8443'])).toEqual(['https://app.example.test', 'https://[::1]:8443']);
  expect(() => parsePlayerOrigins(['http://127.0.0.1:8443'])).toThrow();
  expect(parsePlayerOrigins(['http://127.0.0.1:8443', 'http://localhost:5173'], { loopback: true })).toEqual(['http://127.0.0.1:8443', 'http://localhost:5173']);
  for (const bad of ['http://app.example.test', 'https://app.example.test/', 'https://*.example.test', 'https://app.example.test/path', 'null', '',
    'https://a.test:99999', 'https://[1]', 'https://a..b', 'https://.a.test'])
    expect(() => parsePlayerOrigins([bad], { loopback: true }), bad).toThrow('Invalid player handoff.');
  expect(() => parsePlayerOrigins(Array.from({ length: 17 }, (_, i) => `https://a${i}.test`))).toThrow();
  expect(playerOriginAllowed('https://app.example.test', SOURCES)).toBe(true);
  for (const origin of ['https://app.example.test.evil.test', 'https://evil.test', 'null'])
    expect(playerOriginAllowed(origin, [...SOURCES, 'null'])).toBe(false);
});

test('messages of other protocols are ignored, and a wrong version or shape is refused', () => {
  for (const data of [null, 'gource-player', [], { type: 'ready' }, { protocol: 'other', version: 1, type: 'ready' }]) expect(parsePlayerMessage(data)).toBeNull();
  expect(parsePlayerMessage({ ...envelope, version: 2, type: 'ready' })).toEqual({ code: 'version' });
  const begin = { ...envelope, type: 'begin', id: 'handoff-1', bytes: 3 * K, chunk_bytes: K, chunks: 3, options: {} };
  expect(parsePlayerMessage(begin)).toEqual({ message: begin });
  for (const data of [
    { ...envelope, type: 'nope' },
    { ...envelope, type: 'ready', extra: 1 },
    { ...begin, bytes: 0 },
    { ...begin, chunks: 4 },
    { ...begin, chunks: 2 },
    { ...begin, chunk_bytes: K - 1, chunks: 4 },
    { ...begin, chunk_bytes: PLAYER_MAX_CHUNK_BYTES + 1, chunks: 1 },
    { ...begin, id: 'short' },
    { ...begin, bytes: PLAYER_MAX_LOG_BYTES + 1, chunk_bytes: PLAYER_MAX_CHUNK_BYTES, chunks: 65 },
    { ...begin, options: { 'Bad Name': 'x' } },
    { ...begin, bytes: 1.5, chunks: 1 },
    { ...begin, title: '‮' },
    { ...envelope, type: 'chunk', id: 'handoff-1', seq: 0, data: 'text' },
    { ...envelope, type: 'chunk', id: 'handoff-1', seq: 0, data: new Uint8Array(4) },
    { ...envelope, type: 'chunk', id: 'handoff-1', seq: 0, data: new SharedArrayBuffer(4) },
    { ...envelope, type: 'chunk', id: 'handoff-1', seq: -1, data: new ArrayBuffer(1) },
    { ...envelope, type: 'error', code: 'other' },
  ]) expect(parsePlayerMessage(data), JSON.stringify(data)).toEqual({ code: 'invalid' });
  expect(parsePlayerMessage({ ...begin, bytes: PLAYER_MAX_LOG_BYTES, chunk_bytes: PLAYER_MAX_CHUNK_BYTES, chunks: 64 })).not.toBeNull();
  expect(parsePlayerMessage(playerMessage({ type: 'error', id: 'handoff-1', code: 'size' }))).toEqual({ message: { ...envelope, type: 'error', id: 'handoff-1', code: 'size' } });
});

test('the player’s events carry only their own properties, each a fixed word, a short code or a bounded number', () => {
  const started = playerMessage({ type: 'event', event: 'playback_started', props: { first_frame_ms: 1200, fps_p50_5s: 59.5 } });
  expect(parsePlayerMessage(structuredClone(started))).toEqual({ message: { ...envelope, type: 'event', event: 'playback_started', props: { first_frame_ms: 1200, fps_p50_5s: 59.5 } } });
  expect(PLAYER_EVENTS).toEqual(['log_opened', 'playback_started', 'playback_ended', 'recording_started', 'recording_finished', 'recording_failed']);
  expect(SIZE_CLASSES).toEqual(['<10KB', '<100KB', '<1MB', '<10MB', '<100MB', '>=100MB']);
  const accepted = [
    { event: 'log_opened', props: {} },
    ...['url', 'message', 'file'].flatMap((source) => SIZE_CLASSES.map((log_size) => ({ event: 'log_opened', props: { source, log_size, commits: 1200 } }))),
    { event: 'playback_ended', props: { watched_s: 0 } }, // Older sender
    { event: 'playback_ended', props: { watched_s: 1, completed: true } },
    { event: 'playback_ended', props: { watched_s: 2, completed: false } },
    { event: 'recording_started', props: { resolution: '1920x1080', fps: 60, duration_s: 30 } },
    { event: 'recording_finished', props: { resolution: '1080x1920', fps: 30, duration_s: 15, branding: true } },
    { event: 'recording_finished', props: { resolution: '1080x1080', fps: 60, branding: false } },
    { event: 'recording_failed', props: { resolution: '1280x720', fps: 30, reason: 'encoder_unavailable' } },
    { event: 'recording_failed', props: { reason: 'x'.padEnd(64, 'y') } },
  ];
  for (const event of accepted) expect(parsePlayerMessage({ ...envelope, type: 'event', ...event }), JSON.stringify(event)).toEqual({ message: { ...envelope, type: 'event', ...event } });
  const event = { ...envelope, type: 'event', event: 'log_opened', props: { source: 'file' } };
  const failed = { ...envelope, type: 'event', event: 'recording_failed', props: { reason: 'internal' } };
  for (const data of [
    // Only the player's events: never an analysis, a page view or the page's other events.
    { ...envelope, type: 'event', event: 'analysis_started', props: { host: 'github.com' } },
    { ...envelope, type: 'event', event: 'page_view', props: {} },
    { ...envelope, type: 'event', event: 'client_error', props: { kind: 'unhandled' } },
    { ...event, event: 'file_name' },
    { ...event, event: 'toString' },
    { ...event, props: { source: 'file', path: '/secret.rs' } },
    // The page adds these itself.
    { ...event, props: { screen: 'viewer' } },
    { ...event, props: { app_version: '1' } },
    // Text holds only its fixed words or a short code.
    { ...event, props: { source: 'link' } },
    { ...event, props: { log_size: '<2MB' } },
    { ...failed, props: { reason: 'my_secret_repo_name_src_main_rs_'.repeat(3) } },
    { ...failed, props: { reason: 'Secret' } },
    { ...failed, props: { reason: 'a b' } },
    { ...failed, props: { reason: 22 } },
    { ...failed, props: { resolution: '1920x1080 ' } },
    { ...failed, props: { resolution: '0x0' } },
    ...[1, 0, 'true', null, {}, []].map(completed => ({ ...event, event: 'playback_ended', props: { completed } })),
    { ...event, event: 'playback_started', props: { completed: true } },
    // `branding` is a boolean, and only `recording_finished` has it.
    { ...envelope, type: 'event', event: 'recording_finished', props: { branding: 'on' } },
    { ...envelope, type: 'event', event: 'recording_finished', props: { branding: 1 } },
    { ...failed, props: { branding: true } },
    // Numbers are bounded counts and durations.
    { ...event, props: { commits: -1 } },
    { ...event, props: { commits: 1e9 + 1 } },
    { ...event, props: { commits: Number.NaN } },
    { ...event, props: { commits: '3' } },
    { ...event, props: { source: 3 } },
    { ...event, props: [] },
    { ...event, props: null },
    { ...event, extra: 1 },
    { ...envelope, type: 'event', props: {} },
  ]) expect(parsePlayerMessage(data), JSON.stringify(data)).toEqual({ code: 'invalid' });
});

test('a log sent in chunks arrives whole through structured clone, with its title and options', () => {
  const log = bytes(3 * K + 100);
  const messages = playerHandoffMessages(log, { id: 'handoff-1', title: 'Mine', options: { hide: 'date' } }, K);
  expect(messages.map((m) => m.type)).toEqual(['begin', 'chunk', 'chunk', 'chunk', 'chunk', 'end']);
  const receiver = new PlayerHandoffReceiver();
  const results = deliver(receiver, delivered(messages));
  expect(results.slice(0, -1).every((r) => r.kind === 'pending')).toBe(true);
  expect(results.at(-1)).toEqual({ kind: 'complete', id: 'handoff-1', log, title: 'Mine', options: { hide: 'date' } });
  // Done once: anything later, a second log included, changes nothing and is not an error.
  expect(deliver(receiver, delivered(playerHandoffMessages(log, { id: 'handoff-2', options: {} }, K)))).toEqual(Array(6).fill({ kind: 'ignored' }));
  expect(receiver.timeout()).toEqual({ kind: 'ignored' });
});

test('a chunk is exactly its bytes, even from a view of a larger buffer such as a Node Buffer', () => {
  // Node keeps small Buffers in one shared pool: this one's buffer holds other data too.
  const pooled = Buffer.from(bytes(100));
  const sub = new Uint8Array(new ArrayBuffer(4 * K)).subarray(K + 3, 3 * K);
  sub.set(bytes(sub.byteLength));
  for (const log of [pooled, sub]) {
    expect(log.buffer.byteLength).toBeGreaterThan(log.byteLength);
    const messages = playerHandoffMessages(log, { id: 'handoff-1', options: {} }, K);
    const data = messages.flatMap((m) => (m.type === 'chunk' ? [new Uint8Array(m.data)] : []));
    expect(data.map((d) => d.buffer.byteLength)).toEqual(log.byteLength > K ? [K, log.byteLength - K] : [log.byteLength]);
    expect(Buffer.concat(data).equals(Buffer.from(log))).toBe(true);
    expect(outcome(deliver(new PlayerHandoffReceiver(), delivered(messages)))).toMatchObject({ kind: 'complete' });
  }
  expect(() => playerHandoffMessages(new Uint8Array(new SharedArrayBuffer(8)), { id: 'handoff-1', options: {} })).toThrow();
});

test('out-of-order, mismatched, wrongly sized and short handoffs fail once, then everything is ignored', () => {
  const sent = () => delivered(playerHandoffMessages(bytes(3 * K), { id: 'handoff-1', options: {} }, K));
  const [b, c0, c1, c2, end] = [0, 1, 2, 3, 4];
  const cases: Array<[(m: unknown[]) => unknown[], HandoffResult]> = [
    [(m) => [m[b], m[c1], m[c0], m[c2], m[end]], { kind: 'error', id: 'handoff-1', code: 'order' }],
    [(m) => [m[c0]], { kind: 'error', code: 'order' }],
    [(m) => [m[b], m[c0], m[end]], { kind: 'error', id: 'handoff-1', code: 'order' }],
    [(m) => [m[b], m[b]], { kind: 'error', id: 'handoff-1', code: 'order' }],
    [(m) => [m[b], { ...(m[c0] as object), id: 'handoff-2' }], { kind: 'error', id: 'handoff-1', code: 'order' }],
    [(m) => [m[b], { ...(m[c0] as object), data: new ArrayBuffer(K - 1) }], { kind: 'error', id: 'handoff-1', code: 'size' }],
    [(m) => [m[b], m[c0], m[c1], { ...(m[c2] as object), data: new ArrayBuffer(K + 1) }], { kind: 'error', id: 'handoff-1', code: 'size' }],
    [(m) => [m[b], { ...envelope, version: 9, type: 'end', id: 'handoff-1' }], { kind: 'error', id: 'handoff-1', code: 'version' }],
    [(m) => [m[b], { ...envelope, type: 'chunk', id: 'handoff-1', seq: 0, data: 'x' }], { kind: 'error', id: 'handoff-1', code: 'invalid' }],
  ];
  for (const [edit, expected] of cases) {
    const receiver = new PlayerHandoffReceiver();
    expect(outcome(deliver(receiver, edit(sent())))).toEqual(expected);
    expect(deliver(receiver, sent())).toEqual(Array(5).fill({ kind: 'ignored' }));
  }
});

test('the player’s own messages and other protocols never disturb a handoff', () => {
  const receiver = new PlayerHandoffReceiver();
  const log = bytes(10);
  const noise = [playerMessage({ type: 'ready' }), playerMessage({ type: 'ack', id: 'handoff-1' }), playerMessage({ type: 'error', code: 'timeout' }),
    playerMessage({ type: 'event', event: 'playback_ended', props: { watched_s: 4 } }), { type: 'other' }, 'x'];
  expect(deliver(receiver, noise)).toEqual(Array(noise.length).fill({ kind: 'ignored' }));
  const [begin, chunk, end] = delivered(playerHandoffMessages(log, { id: 'handoff-1', options: {} }));
  expect(deliver(receiver, [begin, ...noise, chunk, ...noise, end]).at(-1)).toEqual({ kind: 'complete', id: 'handoff-1', log, options: {} });
});

test('a sender that gives up ends its own handoff at once, and no other', () => {
  const receiver = new PlayerHandoffReceiver();
  const [begin, chunk] = delivered(playerHandoffMessages(bytes(10), { id: 'handoff-1', options: {} }));
  receiver.receive(begin);
  expect(receiver.receive(playerMessage({ type: 'error', id: 'handoff-2', code: 'timeout' }))).toEqual({ kind: 'ignored' });
  expect(receiver.receive(playerMessage({ type: 'error', id: 'handoff-1', code: 'size' }))).toEqual({ kind: 'error', id: 'handoff-1', code: 'size' });
  expect(receiver.receive(chunk)).toEqual({ kind: 'ignored' });
});

test('a handoff that does not finish times out, once', () => {
  const receiver = new PlayerHandoffReceiver();
  const [begin] = playerHandoffMessages(bytes(10), { id: 'handoff-1', options: {} });
  receiver.receive(begin);
  expect(receiver.timeout()).toEqual({ kind: 'error', id: 'handoff-1', code: 'timeout' });
  expect(receiver.timeout()).toEqual({ kind: 'ignored' });
  expect(new PlayerHandoffReceiver().timeout()).toEqual({ kind: 'error', code: 'timeout' });
});

test('the player can cancel a handoff, once, and a sender reads the code', () => {
  const receiver = new PlayerHandoffReceiver();
  const [begin, chunk] = playerHandoffMessages(bytes(10), { id: 'handoff-1', options: {} });
  receiver.receive(begin);
  expect(receiver.cancel()).toEqual({ kind: 'error', id: 'handoff-1', code: 'cancelled' });
  expect(receiver.cancel()).toEqual({ kind: 'ignored' });
  expect(receiver.receive(chunk)).toEqual({ kind: 'ignored' });
  expect(parsePlayerMessage(playerMessage({ type: 'error', id: 'handoff-1', code: 'cancelled' }))).toHaveProperty('message');
  expect(parsePlayerMessage({ ...playerMessage({ type: 'error', code: 'timeout' }), code: 'gone' })).toEqual({ code: 'invalid' });
});

test('the sender refuses an empty log and a bad id, title or chunk size', () => {
  expect(() => playerHandoffMessages(new Uint8Array(0), { id: 'handoff-1', options: {} })).toThrow();
  expect(() => playerHandoffMessages(bytes(1), { id: 'bad id', options: {} })).toThrow();
  expect(() => playerHandoffMessages(bytes(1), { id: 'handoff-1', title: '', options: {} })).toThrow();
  expect(() => playerHandoffMessages(bytes(1), { id: 'handoff-1', options: {} }, K - 1)).toThrow();
  expect(() => playerHandoffMessages(bytes(1), { id: 'handoff-1', options: {} }, PLAYER_MAX_CHUNK_BYTES + 1)).toThrow();
});

test('avatar preview messages', () => {
  const envelope = { protocol: 'gource-player', version: 1 };
  const preview = playerMessage({ type: 'avatar-preview', seq: 3, spec: 'v:2,acc:crown,top:curly', name: 'Jane Doe', view: 'ai', background: '1a1a1a' });
  expect(parsePlayerMessage(preview)).toEqual({ message: { ...envelope, type: 'avatar-preview', seq: 3, spec: 'v:2,acc:crown,top:curly', name: 'Jane Doe', view: 'ai', background: '1a1a1a' } });
  // an empty spec is the default look, an empty name is fine; view and background are optional
  expect(parsePlayerMessage({ ...envelope, type: 'avatar-preview', seq: 0, spec: '', name: '' })).toHaveProperty('message');
  expect(parsePlayerMessage(playerMessage({ type: 'avatar-preview-ready', spec: 2, revision: 1 }))).toHaveProperty('message');
  const state = playerMessage({ type: 'avatar-preview-state', seq: 3, ok: true, applied: 'v:2,acc:crown,top:curly', dropped: ['laser'] });
  expect(parsePlayerMessage(state)).toEqual({ message: state });
  expect(parsePlayerMessage({ ...envelope, type: 'avatar-preview-state', seq: 0, ok: false, applied: '', dropped: [] })).toHaveProperty('message');
  for (const data of [
    { ...envelope, type: 'avatar-preview', seq: 0, spec: 'v:2' },
    { ...envelope, type: 'avatar-preview', spec: 'v:2', name: '' },
    { ...envelope, type: 'avatar-preview', seq: -1, spec: '', name: '' },
    { ...envelope, type: 'avatar-preview', seq: 2 ** 31, spec: '', name: '' },
    { ...envelope, type: 'avatar-preview', seq: 0, spec: 3, name: '' },
    { ...envelope, type: 'avatar-preview', seq: 0, spec: 'x'.repeat(PLAYER_MAX_AVATAR_PREVIEW_TEXT + 1), name: '' },
    { ...envelope, type: 'avatar-preview', seq: 0, spec: '', name: 'jane‮' },
    { ...envelope, type: 'avatar-preview', seq: 0, spec: '', name: '', extra: 1 },
    { ...envelope, type: 'avatar-preview', seq: 0, spec: '', name: '', view: 'left' },
    { ...envelope, type: 'avatar-preview', seq: 0, spec: '', name: '', background: '#fff' },
    { ...envelope, type: 'avatar-preview-state', seq: 0, ok: 'yes', applied: '', dropped: [] },
    { ...envelope, type: 'avatar-preview-state', seq: 0, ok: true, applied: 'a|b', dropped: [] },
    { ...envelope, type: 'avatar-preview-state', seq: 0, ok: true, applied: '', dropped: ['Not An Id'] },
    { ...envelope, type: 'avatar-preview-state', ok: true },
    { ...envelope, type: 'avatar-preview-ready' },
    { ...envelope, type: 'avatar-preview-ready', spec: 2, revision: 0 },
  ]) expect(parsePlayerMessage(data), JSON.stringify(data)).toEqual({ code: 'invalid' });
});

test('a log handoff ignores the avatar preview messages and the player’s features', () => {
  const receiver = new PlayerHandoffReceiver();
  for (const body of [
    { type: 'avatar-preview', seq: 1, spec: 'v:2,acc:crown', name: 'jane' },
    { type: 'avatar-preview-ready', spec: 2, revision: 1 },
    { type: 'avatar-preview-state', seq: 1, ok: true, applied: 'v:2,acc:crown', dropped: [] },
    { type: 'features', features: PLAYER_FEATURES },
    { type: 'replay-ended' },
  ] as const) expect(receiver.receive(playerMessage(body))).toEqual({ kind: 'ignored' });
});

// Supplemental avatar data: declared between `begin` and `end`, sent once, before or after the log.

const JANE: readonly [string, string] = ['Jane Doe', 'v:2,tint:3366cc,acc:crown,top:curly'];
const BOB: readonly [string, string] = ['bob', 'v:1,acc:glasses'];

test('the end of a replay carries nothing', () => {
  const ended = playerMessage({ type: 'replay-ended' });
  expect(parsePlayerMessage(structuredClone(ended))).toEqual({ message: ended });
  expect(parsePlayerMessage({ ...ended, id: 'handoff-1' })).toEqual({ code: 'invalid' });
});

test('the player announces its features, and a sender reads them; unknown words still read', () => {
  const features = playerMessage({ type: 'features', features: PLAYER_FEATURES });
  expect(PLAYER_FEATURES).toEqual(['avatars', 'partial-history']);
  const parsed = parsePlayerMessage(structuredClone(features));
  expect(parsed).toEqual({ message: features });
  expect(playerSupports((parsed as { message: PlayerMessage }).message, 'avatars')).toBe(true);
  expect(playerSupports(playerMessage({ type: 'ready' }), 'avatars')).toBe(false);
  expect(parsePlayerMessage({ ...envelope, type: 'features', features: ['avatars', 'later-thing'] })).toHaveProperty('message');
  for (const data of [
    { ...envelope, type: 'features' },
    { ...envelope, type: 'features', features: 'avatars' },
    { ...envelope, type: 'features', features: ['avatars', 'avatars'] },
    { ...envelope, type: 'features', features: ['Avatars'] },
    { ...envelope, type: 'features', features: Array.from({ length: 17 }, (_, i) => `f${i}`) },
    { ...envelope, type: 'features', features: [], extra: 1 },
  ]) expect(parsePlayerMessage(data), JSON.stringify(data)).toEqual({ code: 'invalid' });
});

test('avatar data checks its names, specs and size', () => {
  const ok = playerAvatarsMessage('handoff-1', [JANE, BOB]);
  expect(parsePlayerMessage(structuredClone(ok))).toEqual({ message: ok });
  expect(parsePlayerMessage(playerAvatarsMessage('handoff-1', []))).toHaveProperty('message');
  const full = Array.from({ length: PLAYER_MAX_AVATAR_ENTRIES }, (_, i) => [`user ${i}`, 'v:2,acc:crown,top:curly'] as const);
  expect(parsePlayerMessage(playerAvatarsMessage('handoff-1', full))).toHaveProperty('message');
  // Unknown ids and newer versions are the engine's to drop: the protocol checks only the text's shape.
  expect(() => playerAvatarsMessage('handoff-1', [['jane', 'v:9,laser:on']])).not.toThrow();
  for (const avatars of [
    [...full, ['one more', 'v:2']],
    [['', 'v:2']],
    [['x'.repeat(PLAYER_MAX_AVATAR_NAME + 1), 'v:2']],
    [['a|b', 'v:2']],
    [['line\nbreak', 'v:2']],
    [['bidi‮', 'v:2']],
    [['jane', '']],
    [['jane', 'v:2,tint:' + 'a'.repeat(190)]],
    [['jane', 'v:2;acc:crown']],
    [['jane', 'v:2,acc:cröwn']],
    [['jane', 'v 2']],
    [['jane']],
    [['jane', 'v:2', 'extra']],
    [['jane', 2]],
  ] as unknown as Array<Array<readonly [string, string]>>) {
    expect(() => playerAvatarsMessage('handoff-1', avatars), JSON.stringify(avatars).slice(0, 80)).toThrow();
    expect(parsePlayerMessage({ ...envelope, type: 'avatars', id: 'handoff-1', avatars })).toEqual({ code: 'invalid' });
  }
  expect(() => playerAvatarsMessage('bad id', [])).toThrow();
  expect(parsePlayerMessage({ ...envelope, type: 'avatars', id: 'handoff-1' })).toEqual({ code: 'invalid' });
  expect(parsePlayerMessage({ ...envelope, type: 'avatars-pending', id: 'handoff-1', extra: 1 })).toEqual({ code: 'invalid' });
});

/** The log's messages with `avatars-pending` after `begin`, and `extra` before `end`. */
const withAvatars = (log: Uint8Array, extra: PlayerMessage[] = []): PlayerMessage[] => {
  const [begin, ...rest] = playerHandoffMessages(log, { id: 'handoff-1', options: {} }, K);
  const end = rest.pop()!;
  return [begin!, playerMessage({ type: 'avatars-pending', id: 'handoff-1' }), ...rest, ...extra, end];
};

test('avatar data sent with the log arrives with it, first pair per name', () => {
  const log = bytes(2 * K + 7);
  const receiver = new PlayerHandoffReceiver();
  const results = deliver(receiver, delivered(withAvatars(log, [playerAvatarsMessage('handoff-1', [JANE, BOB, ['bob', 'v:2,acc:crown']])])));
  expect(results.at(-1)).toEqual({ kind: 'complete', id: 'handoff-1', log, options: {}, avatars: [JANE, BOB] });
  expect(receiver.receive(playerAvatarsMessage('handoff-1', [JANE]))).toEqual({ kind: 'ignored' });
});

test('avatar data declared but not yet sent follows the log, once', () => {
  const log = bytes(10);
  const receiver = new PlayerHandoffReceiver();
  expect(deliver(receiver, delivered(withAvatars(log))).at(-1)).toEqual({ kind: 'complete', id: 'handoff-1', log, options: {}, avatars: 'pending' });
  // The player's own messages, another log's data and other noise change nothing; the handoff's clock is over.
  for (const noise of [playerMessage({ type: 'ack', id: 'handoff-1' }), playerAvatarsMessage('handoff-2', [JANE]), { type: 'other' }, 'x',
    { ...envelope, type: 'begin' }, playerMessage({ type: 'avatars-pending', id: 'handoff-1' })]) {
    expect(receiver.receive(noise)).toEqual({ kind: 'ignored' });
  }
  expect(receiver.timeout()).toEqual({ kind: 'ignored' });
  expect(receiver.receive(structuredClone(playerAvatarsMessage('handoff-1', [JANE, JANE])))).toEqual({ kind: 'avatars', id: 'handoff-1', avatars: [JANE] });
  expect(receiver.receive(playerAvatarsMessage('handoff-1', [BOB]))).toEqual({ kind: 'ignored' });
});

test('after the log, bad avatar data or a sender that gives up is no avatar data; the player can stop waiting quietly', () => {
  const pending = () => {
    const receiver = new PlayerHandoffReceiver();
    expect(deliver(receiver, delivered(withAvatars(bytes(10)))).at(-1)).toMatchObject({ avatars: 'pending' });
    return receiver;
  };
  const none = { kind: 'avatars', id: 'handoff-1', avatars: [] };
  expect(pending().receive({ ...envelope, type: 'avatars', id: 'handoff-1', avatars: [['a|b', 'v:2']] })).toEqual(none);
  expect(pending().receive(playerMessage({ type: 'error', id: 'handoff-1', code: 'cancelled' }))).toEqual(none);
  expect(pending().receive(playerAvatarsMessage('handoff-1', []))).toEqual(none);
  const stopped = pending();
  expect(stopped.cancel()).toEqual({ kind: 'ignored' });
  expect(stopped.receive(playerAvatarsMessage('handoff-1', [JANE]))).toEqual({ kind: 'ignored' });
});

test('bad avatar data never fails the log: with a declaration it is none, without one it is ignored', () => {
  const log = bytes(2 * K);
  const [begin, c0, c1, end] = delivered(playerHandoffMessages(log, { id: 'handoff-1', options: {} }, K));
  const pendingMsg = playerMessage({ type: 'avatars-pending', id: 'handoff-1' });
  const data = playerAvatarsMessage('handoff-1', [JANE]);
  const malformed = { ...envelope, type: 'avatars', id: 'handoff-1', avatars: 'x' };
  const badPending = { ...envelope, type: 'avatars-pending', id: 'bad id' };
  const complete = (avatars?: readonly (readonly [string, string])[]): HandoffResult =>
    ({ kind: 'complete', id: 'handoff-1', log, options: {}, ...(avatars === undefined ? {} : { avatars }) });
  const cases: Array<[unknown[], HandoffResult]> = [
    // Without a declaration: ignored, the log arrives as if nothing was sent.
    [[pendingMsg, begin, c0, c1, end], complete()],
    [[begin, data, c0, c1, end], complete()],
    [[begin, playerMessage({ type: 'avatars-pending', id: 'handoff-2' }), c0, c1, end], complete()],
    [[begin, badPending, c0, c1, end], complete()],
    [[begin, malformed, c0, c1, end], complete()],
    // With one: none, and a good list after the fault does not bring it back.
    [[begin, pendingMsg, pendingMsg, c0, c1, end], complete([])],
    [[begin, pendingMsg, data, data, c0, c1, end], complete([])],
    [[begin, pendingMsg, malformed, c0, c1, end], complete([])],
    [[begin, pendingMsg, malformed, data, c0, c1, end], complete([])],
    [[begin, pendingMsg, playerAvatarsMessage('handoff-2', [JANE]), c0, data, c1, end], complete([])],
    [[begin, pendingMsg, data, badPending, c0, c1, end], complete([])],
    // The log's own messages out of order still fail it.
    [[begin, pendingMsg, data, c1], { kind: 'error', id: 'handoff-1', code: 'order' }],
  ];
  for (const [messages, expected] of cases) {
    const results = deliver(new PlayerHandoffReceiver(), messages);
    expect(results.filter((r) => r.kind === 'error' && expected.kind !== 'error'), JSON.stringify(messages.map((m) => (m as { type?: string }).type))).toEqual([]);
    expect(outcome(results)).toEqual(expected);
  }
  // Declared at any point between begin and end.
  expect(outcome(deliver(new PlayerHandoffReceiver(), [begin, c0, c1, pendingMsg, end]))).toMatchObject({ kind: 'complete', avatars: 'pending' });
});

test('without a declaration nothing changes: no avatars key, and later avatar data is ignored', () => {
  const log = bytes(10);
  const receiver = new PlayerHandoffReceiver();
  const result = deliver(receiver, delivered(playerHandoffMessages(log, { id: 'handoff-1', options: {} }))).at(-1);
  expect(result).toEqual({ kind: 'complete', id: 'handoff-1', log, options: {} });
  expect(receiver.receive(playerAvatarsMessage('handoff-1', [JANE]))).toEqual({ kind: 'ignored' });
});

test('a link carries the URL of its avatar data, under the same source rules as the log', () => {
  const url = playerUrl(PLAYER, { src: '/log', avatars: 'https://app.example.test/api/avatars?k=1&x=2', title: 'Repo', options: { hide: 'date' } }, SOURCES);
  expect(new URLSearchParams(new URL(url).hash.slice(1)).get('avatars')).toBe('https://app.example.test/api/avatars?k=1&x=2');
  expect(parsePlayerFragment(new URL(url).hash, PLAYER, SOURCES)).toEqual({
    src: 'https://viewer.example.test/log', avatars: 'https://app.example.test/api/avatars?k=1&x=2', title: 'Repo', options: { hide: 'date' } });
  // A path is the player's own origin, as for the log.
  expect(parsePlayerFragment('#src=%2Flog&avatars=%2Favatars.json', PLAYER, [])).toEqual({
    src: 'https://viewer.example.test/log', avatars: 'https://viewer.example.test/avatars.json', options: {} });
  // Without it, nothing changes.
  expect(parsePlayerFragment('#src=%2Flog', PLAYER, SOURCES)).not.toHaveProperty('avatars');
});

test('an avatar data URL the log could not come from is left out, and the log still plays; building one throws', () => {
  for (const bad of [
    'https://evil.example.test/avatars', 'https://app.example.test.evil.test/avatars', '//evil.example.test/avatars', 'data:application/json,{}',
    'javascript:alert(1)', 'https://user:pass@app.example.test/avatars', 'https://app.example.test/avatars#x', '', 'x'.repeat(2049), '/',
  ]) {
    const hash = `#${new URLSearchParams({ src: '/log', avatars: bad })}`;
    expect(parsePlayerFragment(hash, PLAYER, SOURCES), bad).toEqual({ src: 'https://viewer.example.test/log', options: {} });
    expect(() => playerUrl(PLAYER, { src: '/log', avatars: bad, options: {} }, SOURCES), bad).toThrow('Invalid player handoff.');
  }
  // Like every key, a repeated one refuses the link.
  expect(() => parsePlayerFragment('#src=%2Flog&avatars=%2Fa&avatars=%2Fb', PLAYER, SOURCES)).toThrow('Invalid player handoff.');
});

test('a link carries the page people share, on a source and never the player itself; any other is left out', () => {
  const share = 'https://app.example.test/github/owner/repo?branch=dev';
  const url = playerUrl(PLAYER, { src: 'https://app.example.test/log', share, options: { hide: 'date' } }, SOURCES);
  expect(parsePlayerFragment(new URL(url).hash, PLAYER, SOURCES)).toEqual({ src: 'https://app.example.test/log', share, options: { hide: 'date' } });
  expect(parsePlayerFragment('#src=%2Flog', PLAYER, SOURCES)).not.toHaveProperty('share');
  for (const bad of [
    'https://evil.example.test/a/b', 'https://app.example.test.evil.test/', '//app.example.test/a', '/github/a/b', 'http://app.example.test/a', 'https://viewer.example.test/',
    'javascript:alert(1)', 'https://user:pass@app.example.test/a', 'https://app.example.test/a#x', 'https://app.example.test/a#', '', `https://app.example.test/${'x'.repeat(2048)}`,
  ]) {
    const hash = `#${new URLSearchParams({ src: '/log', share: bad })}`;
    expect(parsePlayerFragment(hash, PLAYER, SOURCES), bad).toEqual({ src: 'https://viewer.example.test/log', options: {} });
    expect(() => playerUrl(PLAYER, { src: '/log', share: bad, options: {} }, SOURCES), bad).toThrow('Invalid player handoff.');
  }
  expect(() => parsePlayerFragment('#src=%2Flog&share=https%3A%2F%2Fapp.example.test%2Fa&share=x', PLAYER, SOURCES)).toThrow('Invalid player handoff.');
});

test('the link to share is the page, with the options in its fragment', () => {
  const page = 'https://app.example.test/github/owner/repo';
  expect(playerShareUrl(page, {})).toBe(page);
  expect(playerShareUrl(`${page}?branch=dev`, { 'seconds-per-day': '1', 'file-filter': 'a|b c' })).toBe(`${page}?branch=dev#seconds-per-day=1&file-filter=a%7Cb+c`);
  expect(() => playerShareUrl(page, { 'Bad Name': '1' })).toThrow('Invalid player handoff.');
});

test('avatar data documents are exactly {"avatars": [[name, spec], ...]} within the message limits', () => {
  expect(parsePlayerAvatarData('{"avatars":[]}')).toEqual([]);
  expect(parsePlayerAvatarData(playerAvatarData([JANE, BOB, ['bob', 'v:2,acc:crown']]))).toEqual([JANE, BOB]);
  expect(parsePlayerAvatarData(' {"avatars" : [["jane","v:2,acc:crown"]]}\n')).toEqual([['jane', 'v:2,acc:crown']]);
  const full = Array.from({ length: PLAYER_MAX_AVATAR_ENTRIES }, (_, i) => [`user ${i}`, 'v:2,acc:crown,top:curly'] as const);
  expect(parsePlayerAvatarData(playerAvatarData(full))).toHaveLength(PLAYER_MAX_AVATAR_ENTRIES);
  for (const bad of [
    '', 'null', '[]', '{}', '"x"', '{"avatars":{}}', '{"avatars":null}', '{"avatars":[],"extra":1}', '{"avatars":[],"__proto__":{}}',
    '{"avatars":[["jane"]]}', '{"avatars":[["jane","v:2",1]]}', '{"avatars":[["","v:2"]]}', '{"avatars":[["a|b","v:2"]]}',
    '{"avatars":[["line\\nbreak","v:2"]]}', '{"avatars":[["jane",""]]}', '{"avatars":[["jane","v:2;acc:crown"]]}', '{"avatars":[["jane",2]]}',
    '{"avatars":[]', JSON.stringify({ avatars: [...full, ['one more', 'v:2']] }),
    JSON.stringify({ avatars: [['x'.repeat(PLAYER_MAX_AVATAR_NAME + 1), 'v:2']] }),
  ]) expect(parsePlayerAvatarData(bad), bad.slice(0, 80)).toBeNull();
  expect(() => playerAvatarData([['', 'v:2']])).toThrow('Invalid player handoff.');
});

test('avatar data text over the byte cap is none, however valid its document', () => {
  // A real pair padded with JSON whitespace: at the cap it reads, one unit past it it does not.
  const start = '{"avatars":[["jane","v:2,acc:crown"]', end = ']}';
  const padded = (length: number) => start + ' '.repeat(length - start.length - end.length) + end;
  expect(parsePlayerAvatarData(padded(PLAYER_MAX_AVATAR_DATA_BYTES))).toEqual([['jane', 'v:2,acc:crown']]);
  expect(parsePlayerAvatarData(padded(PLAYER_MAX_AVATAR_DATA_BYTES + 1))).toBeNull();
});

test('the largest avatar data within the limits fits under the byte cap', () => {
  // The longest names: of surrogate pairs (4 bytes per 2 units), of three-byte characters and of quotes JSON escapes.
  const spec = 'v:2,' + 'a'.repeat(188);
  for (const char of ['😀', '가', '"']) {
    const name = (i: number) => String(i).padStart(4, '0') + char.repeat((PLAYER_MAX_AVATAR_NAME - 4) / char.length);
    const list = Array.from({ length: PLAYER_MAX_AVATAR_ENTRIES }, (_, i) => [name(i), spec] as const);
    const text = playerAvatarData(list);
    expect(new TextEncoder().encode(text).byteLength, char).toBeLessThanOrEqual(PLAYER_MAX_AVATAR_DATA_BYTES);
    expect(parsePlayerAvatarData(text), char).toHaveLength(PLAYER_MAX_AVATAR_ENTRIES);
  }
});

test('a partial history travels in the link (`partial=1`) and in begin (`partial: true`), and nothing else reads as one', () => {
  const url = playerUrl(PLAYER, { src: '/log', title: 'owner/repo', options: {}, partial: true }, []);
  expect(new URL(url).hash).toContain('partial=1');
  expect(parsePlayerFragment(new URL(url).hash, PLAYER, [])).toEqual({ src: 'https://viewer.example.test/log', title: 'owner/repo', options: {}, partial: true });
  // `partial: false` writes nothing; only `1` reads.
  expect(new URL(playerUrl(PLAYER, { src: '/log', options: {}, partial: false }, [])).hash).not.toContain('partial');
  for (const hash of ['#src=%2Flog&partial=0', '#src=%2Flog&partial=true', '#src=%2Flog&partial=1&partial=1'])
    expect(() => parsePlayerFragment(hash, PLAYER, []), hash).toThrow('Invalid player handoff.');

  const log = bytes(K + 1);
  const messages = playerHandoffMessages(log, { id: 'handoff-p', options: {}, partial: true }, K);
  expect(messages[0]).toMatchObject({ type: 'begin', partial: true });
  expect(outcome(deliver(new PlayerHandoffReceiver(), delivered(messages)))).toEqual({ kind: 'complete', id: 'handoff-p', log, options: {}, partial: true });
  const whole = playerHandoffMessages(log, { id: 'handoff-w', options: {} }, K);
  expect('partial' in whole[0]!).toBe(false);
  expect(outcome(deliver(new PlayerHandoffReceiver(), delivered(whole)))).toEqual({ kind: 'complete', id: 'handoff-w', log, options: {} });
  for (const partial of [false, 1, 'yes']) {
    const begin = { ...messages[0]!, partial };
    expect(parsePlayerMessage(begin), String(partial)).toEqual({ code: 'invalid' });
  }
});
