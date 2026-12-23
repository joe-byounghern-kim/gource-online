// SPDX-License-Identifier: MIT
import { test, expect } from '@playwright/test';
import {
  LIVE_BACKOFF_MAX_MS, LIVE_EXPOSE_HEADERS, LIVE_FETCH, LIVE_HEADERS, LiveCursor, formatLiveHeaders, formatLiveItems, liveBackoffMs,
  liveEventUrl, liveKeyValid, livePollDelayMs, liveRequest, parseLiveFragment, parseLiveHeaders, parseLiveItems, parseLiveRequest,
  parsePlayerFragment, type LivePageHeaders,
} from '../src/index.js';

const PLAYER = 'https://viewer.example.test/';
const SOURCES = ['https://app.example.test'];
const LIVE = 'https://app.example.test/api/live/log';
const KEY = 'AAAAAAAAAAAAAAAAAAAAAA';
const enc = (text: string) => new TextEncoder().encode(text);
const page = (over: Partial<LivePageHeaders> = {}): LivePageHeaders => ({
  epoch: 1, next: 0, more: false, head: 0, state: 'live', now: 1_700_000_000_000, poll: 2, gaps: 0, limit: false, ...over,
});
const items = (...seqs: number[]) => parseLiveItems(enc(formatLiveItems(seqs.map((seq) => ({ seq, lines: [`${seq}|a|A|/f${seq}`] })))))!;

test('an event link round-trips, keeps the secret in the fragment and refuses anything else', () => {
  const url = liveEventUrl(PLAYER, { live: LIVE, key: KEY, title: 'Hack night' }, SOURCES);
  expect(new URL(url).search).toBe('');
  expect(new URL(url).hash).toContain(`key=${KEY}`);
  expect(parseLiveFragment(new URL(url).hash, PLAYER, SOURCES)).toEqual({ live: LIVE, key: KEY, title: 'Hack night' });
  // Not an event link: the ordinary player link reader takes it, and refuses `live` and `key`.
  expect(parseLiveFragment('#src=%2Flog', PLAYER, SOURCES)).toBeNull();
  expect(() => parsePlayerFragment(`#live=${encodeURIComponent(LIVE)}&key=${KEY}`, PLAYER, SOURCES)).toThrow();
  for (const hash of [
    `#live=${encodeURIComponent(LIVE)}`, // no key
    `#live=${encodeURIComponent(LIVE)}&key=short`,
    `#live=${encodeURIComponent(LIVE)}&key=${KEY}&key=${KEY}`,
    `#live=${encodeURIComponent(LIVE)}&key=${KEY}&src=%2Flog`,
    `#live=${encodeURIComponent(LIVE)}&key=${KEY}&o.repo-areas=false`,
    `#live=${encodeURIComponent('https://evil.example.test/api/live/log')}&key=${KEY}`,
    `#live=${encodeURIComponent(`${LIVE}?key=${KEY}`)}&key=${KEY}`, // a query could carry the secret
    `#live=${encodeURIComponent('http://app.example.test/api/live/log')}&key=${KEY}`,
    `#live=${encodeURIComponent('https://u:p@app.example.test/api/live/log')}&key=${KEY}`,
    `#live=${encodeURIComponent(LIVE)}&key=${KEY}&title=${encodeURIComponent('a\u202eb')}`,
  ]) expect(() => parseLiveFragment(hash, PLAYER, SOURCES), hash).toThrow();
  // The player's own origin, and a loopback address in development.
  expect(() => parseLiveFragment(`#live=%2Fapi%2Flive%2Flog&key=${KEY}`, PLAYER, SOURCES)).toThrow();
  expect(parseLiveFragment(`#live=${encodeURIComponent(`${PLAYER}live`)}&key=${KEY}`, PLAYER, [])?.live).toBe(`${PLAYER}live`);
  expect(parseLiveFragment(`#live=${encodeURIComponent('http://127.0.0.1:9/live')}&key=${KEY}`, 'http://127.0.0.1:8/', ['http://127.0.0.1:9'])?.live)
    .toBe('http://127.0.0.1:9/live');
  expect(liveKeyValid(KEY)).toBe(true);
  expect(liveKeyValid('x'.repeat(65))).toBe(false);
  // 128 bits of base64url at least.
  expect(liveKeyValid('x'.repeat(21))).toBe(false);
  expect(liveKeyValid('x'.repeat(22))).toBe(true);
  expect(LIVE_FETCH).toEqual({ credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', mode: 'cors' });
});

test('the body form is the default and needs no preflight; both forms read back on the service side', () => {
  const body = liveRequest(KEY, 7);
  expect(body).toEqual({ method: 'POST', headers: {}, body: `key=${KEY}\nafter=7\n` });
  const none = () => null;
  expect(parseLiveRequest(body.body!, none)).toEqual({ key: KEY, after: 7 });
  expect(parseLiveRequest(`key=${KEY}\nafter=7`, none)).toEqual({ key: KEY, after: 7 });
  const header = liveRequest(KEY, 0, 'header');
  expect(header.body).toBeNull();
  expect(parseLiveRequest('', (name) => header.headers[name] ?? null)).toEqual({ key: KEY, after: 0 });
  // Both forms, neither, or a malformed one: 400.
  expect(parseLiveRequest(body.body!, (name) => header.headers[name] ?? null)).toBeNull();
  expect(parseLiveRequest('', none)).toBeNull();
  expect(parseLiveRequest(`after=1\nkey=${KEY}\n`, none)).toBeNull();
  expect(parseLiveRequest(`key=${KEY}\nafter=01\n`, none)).toBeNull();
  expect(parseLiveRequest(`key=${KEY}\nafter=-1\n`, none)).toBeNull();
  expect(parseLiveRequest('', (name) => (name === 'Gource-Live-Key' ? KEY : null))).toBeNull();
  expect(() => liveRequest('bad', 0)).toThrow();
  expect(() => liveRequest(KEY, -1)).toThrow();
});

test('the nine headers round-trip and are all exposed', () => {
  expect(LIVE_EXPOSE_HEADERS).toHaveLength(9);
  const h = page({ epoch: 3, next: 12, more: true, head: 40, state: 'ended', poll: 5, gaps: 2, limit: true });
  const sent = formatLiveHeaders(h);
  expect(Object.keys(sent).sort()).toEqual([...LIVE_EXPOSE_HEADERS].sort());
  const lower = new Map(Object.entries(sent).map(([k, v]) => [k.toLowerCase(), v]));
  expect(parseLiveHeaders((name) => lower.get(name.toLowerCase()) ?? null)).toEqual(h);
  const noLimit = formatLiveHeaders(page());
  expect(noLimit[LIVE_HEADERS.limit]).toBeUndefined();
  expect(parseLiveHeaders((name) => noLimit[name] ?? null)?.limit).toBe(false);
  for (const [name, value] of [[LIVE_HEADERS.more, '2'], [LIVE_HEADERS.state, 'paused'], [LIVE_HEADERS.epoch, '-1'], [LIVE_HEADERS.limit, 'no']]) {
    const bad = { ...noLimit, [name!]: value! };
    expect(parseLiveHeaders((n) => bad[n] ?? null), `${name}: ${value}`).toBeNull();
  }
  const missing = { ...noLimit };
  delete missing[LIVE_HEADERS.now];
  expect(parseLiveHeaders((n) => missing[n] ?? null)).toBeNull();
});

test('a body splits into whole items', () => {
  const body = enc(formatLiveItems([
    { seq: 4, lines: ['100|Ann|A|/o:r/a', '100|Ann|M|/o:r/b'] },
    { seq: 5, lines: ['100|Ann|A|/o:r/.pull-requests/#3 Title||ev=pr-opened;pr=3;pr-author=Ann;pr-created=99;pr-state=open;pr-initial=0'] },
  ]));
  const parsed = parseLiveItems(body)!;
  expect(parsed.map((i) => i.seq)).toEqual([4, 5]);
  const text = (i: number) => new TextDecoder().decode(body.subarray(parsed[i]!.start, parsed[i]!.end));
  expect(text(0)).toBe('100|Ann|A|/o:r/a\n100|Ann|M|/o:r/b\n');
  expect(text(1)).toContain('ev=pr-opened');
  expect(parseLiveItems(new Uint8Array(0))).toEqual([]);
  expect(parseLiveItems(enc('@1'))).toEqual([{ seq: 1, start: 2, end: 2 }]);
  expect(parseLiveItems(enc('1|a|A|/x\n'))).toBeNull();
  expect(parseLiveItems(enc('@x\n1|a|A|/x\n'))).toBeNull();
  expect(parseLiveItems(enc('@0\n'))).toBeNull();
  expect(parseLiveItems(enc(`@1\n${'x'.repeat(1024 * 1024)}\n`))).toBeNull();
});

test('rule 2: one page or two give the same items, and retried pages apply nothing twice', () => {
  const one = new LiveCursor();
  const whole = one.take(page({ next: 3, head: 3 }), items(1, 2, 3));
  const two = new LiveCursor();
  const first = two.take(page({ next: 2, head: 3, more: true }), items(1, 2));
  const retried = two.take(page({ next: 2, head: 3, more: true }), items(1, 2));
  const second = two.take(page({ next: 3, head: 3 }), items(2, 3));
  const seqs = (d: ReturnType<LiveCursor['take']>) => (d.kind === 'apply' ? d.items.map((i) => i.seq) : d.kind);
  expect(seqs(whole)).toEqual([1, 2, 3]);
  expect([...(seqs(first) as number[]), ...(seqs(retried) as number[]), ...(seqs(second) as number[])]).toEqual([1, 2, 3]);
  expect(one.after).toBe(3);
  expect(two.after).toBe(3);
});

test('rule 2: a jump means a lost page and starts the epoch over', () => {
  const cursor = new LiveCursor();
  cursor.take(page({ next: 2, head: 9 }), items(1, 2));
  expect(cursor.take(page({ next: 5, head: 9 }), items(4, 5))).toEqual({ kind: 'restart', epoch: 1, reason: 'gap' });
  expect(cursor.after).toBe(0);
  const again = cursor.take(page({ next: 5, head: 9 }), items(1, 2, 3, 4, 5));
  expect(again.kind === 'apply' && again.items.length).toBe(5);
});

test('rules 3–5: empty pages change nothing, the catch-up head is the first page\'s, ended with More reads on', () => {
  const cursor = new LiveCursor();
  expect(cursor.take(page({ head: 0 }), [])).toEqual({ kind: 'apply', items: [], close: false, catchUpHead: 0 });
  expect(cursor.take(page({ next: 0 }), [])).toEqual({ kind: 'apply', items: [], close: false, catchUpHead: 0 });
  expect(cursor.after).toBe(0);
  const live = new LiveCursor();
  live.take(page({ next: 1, head: 2, more: true }), items(1));
  const later = live.take(page({ next: 2, head: 5 }), items(2));
  expect(later.kind === 'apply' && later.catchUpHead).toBe(2);
  const ended = new LiveCursor();
  const more = ended.take(page({ state: 'ended', more: true, next: 1, head: 2 }), items(1));
  expect(more.kind === 'apply' && more.close).toBe(false);
  expect(ended.closed).toBe(false);
  const last = ended.take(page({ state: 'ended', next: 2, head: 2 }), items(2));
  expect(last.kind === 'apply' && last.close).toBe(true);
  // `ended` without `More` but short of `Head` is not trusted to close.
  const short = new LiveCursor();
  const early = short.take(page({ state: 'ended', next: 1, head: 2 }), items(1));
  expect(early.kind === 'apply' && early.close).toBe(false);
  expect(short.closed).toBe(false);
  expect(ended.closed).toBe(true);
  // Closed once: later pages change nothing.
  expect(ended.take(page({ state: 'ended', next: 3, head: 3 }), items(3))).toEqual({ kind: 'ignore' });
});

test('rule 6: a newer epoch is discarded unread and starts over; an older one is ignored', () => {
  const cursor = new LiveCursor();
  cursor.take(page({ epoch: 2, next: 2, head: 2 }), items(1, 2));
  expect(cursor.take(page({ epoch: 1, next: 9, head: 9 }), items(3))).toEqual({ kind: 'ignore' });
  expect(cursor.after).toBe(2);
  expect(cursor.take(page({ epoch: 3, next: 1, head: 1 }), items(1))).toEqual({ kind: 'restart', epoch: 3, reason: 'epoch' });
  expect(cursor.epoch).toBe(3);
  expect(cursor.after).toBe(0);
  expect(cursor.catchUpHead).toBeNull();
});

test('rules 1 and 8: the next poll and the back-off', () => {
  expect(livePollDelayMs(page({ more: true, poll: 30 }))).toBe(0);
  expect(livePollDelayMs(page({ poll: 2 }))).toBe(2000);
  expect(livePollDelayMs(page({ poll: 0 }))).toBe(1000);
  expect(livePollDelayMs(page({ poll: 100_000 }))).toBe(300_000);
  expect([1, 2, 3, 4, 5, 6, 40].map((n) => liveBackoffMs(n))).toEqual([2000, 4000, 8000, 16000, LIVE_BACKOFF_MAX_MS, LIVE_BACKOFF_MAX_MS, LIVE_BACKOFF_MAX_MS]);
  expect(liveBackoffMs(1, '7')).toBe(7000);
  // Never sooner than the shortest back-off.
  expect(liveBackoffMs(9, '0')).toBe(2000);
  expect(liveBackoffMs(1, new Date(1_000_000 - 5_000).toUTCString(), 1_000_000)).toBe(2000);
  expect(liveBackoffMs(1, new Date(1_000_000 + 12_000).toUTCString(), 1_000_000)).toBe(12_000);
  expect(liveBackoffMs(1, 'soon')).toBe(2000);
  expect(liveBackoffMs(1, '999999')).toBe(3_600_000);
});
