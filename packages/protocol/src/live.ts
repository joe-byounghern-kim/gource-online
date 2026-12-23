// SPDX-License-Identifier: MIT

/**
 * Live events: a player that is already open keeps showing new activity while an event runs (viewer#252).
 *
 * The event link is `<player>#live=<live API URL>&key=<secret>[&title=<text>]`. The secret stays in the fragment,
 * which browsers never send, and travels only to the live API, in the body of `POST <live API URL>` (the default, a
 * CORS-simple request) or in its headers. It is never written into a request path or query, a copied link, a recipe,
 * a recording or its metadata, recents or analytics.
 *
 * Each answer (a **page**) holds whole **items**: an item line `@<seq>`, then the item's custom-log lines. One item is
 * one commit; the player closes it as its own commit. The page's headers (`LIVE_HEADERS`) carry the cursor and state.
 * `LiveCursor` keeps the rules both sides follow; `parseLiveRequest`, `formatLiveHeaders` and `formatLiveItems` are the
 * service's side of the same contract.
 */
import { playerOriginAllowed } from './player.js';

/** The most bytes one page holds. Items are never split, so a page holds at least four items of the largest size. */
export const LIVE_MAX_PAGE_BYTES = 4 * 1024 * 1024;
/** The most bytes one item holds, its item line included. */
export const LIVE_MAX_ITEM_BYTES = 1024 * 1024;
/** The poll interval when the page does not say otherwise, in seconds. */
export const LIVE_DEFAULT_POLL_SECONDS = 2;
/** The interval a page may ask for is held within these bounds, in seconds. */
export const LIVE_MIN_POLL_SECONDS = 1;
export const LIVE_MAX_POLL_SECONDS = 300;
/** Back-off after an error other than 404: 2, 4, 8 … seconds, at most 30, unless `Retry-After` says otherwise. */
export const LIVE_BACKOFF_MIN_MS = 2000;
export const LIVE_BACKOFF_MAX_MS = 30_000;
/** The longest `Retry-After` the player honours, in seconds. */
export const LIVE_MAX_RETRY_AFTER_SECONDS = 3600;
/** A screen opened mid-event replays the event so far in about this many seconds at most, then follows real time. */
export const LIVE_CATCH_UP_SECONDS = 60;
/** Above this many files, those unchanged for longest leave the drawing (the log keeps every item). */
export const LIVE_DISPLAY_FILE_CAP = 100_000;
/** Reconnecting is neutral at first and a caution after this long. */
export const LIVE_RECONNECT_CAUTION_MS = 30_000;
/** The longest live API URL a link carries. */
const MAX_LIVE_URL = 2048;
const MAX_TITLE = 200;
/** C0 and C1 controls and bidirectional overrides: a title is shown as text, never reordered. */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
/** The view link's secret: base64url, 128 bits (22 characters) or more, and at most the header form's 64 bytes. */
const LIVE_KEY = /^[A-Za-z0-9_-]{22,64}$/;
const UINT = /^(?:0|[1-9][0-9]{0,15})$/;

/** The answer headers, all exposed to the player (`Access-Control-Expose-Headers: LIVE_EXPOSE_HEADERS`). */
export const LIVE_HEADERS = Object.freeze({
  /** The event's epoch: an integer that only grows; the operator's reset increments it. */
  epoch: 'Gource-Live-Epoch',
  /** The last sequence number in this page; with an empty page, the `after` that was asked. */
  next: 'Gource-Live-Next',
  /** `1` when more items are waiting beyond this page, else `0`. */
  more: 'Gource-Live-More',
  /** The last sequence number stored when this page was made. */
  head: 'Gource-Live-Head',
  /** `live` or `ended`. */
  state: 'Gource-Live-State',
  /** Server time, unix milliseconds. */
  now: 'Gource-Live-Now',
  /** Seconds until the next poll. */
  poll: 'Gource-Live-Poll',
  /** How many gaps (lost activity) were recorded; nonzero shows "Some activity may be missing". */
  gaps: 'Gource-Live-Gaps',
  /** `reached` while the event has stopped taking activity at its limit; absent otherwise. */
  limit: 'Gource-Live-Limit',
} as const);
/** The nine answer headers, for `Access-Control-Expose-Headers`. */
export const LIVE_EXPOSE_HEADERS: readonly string[] = Object.freeze(Object.values(LIVE_HEADERS));
/** The request headers of the header form. */
export const LIVE_REQUEST_HEADERS = Object.freeze({ key: 'Gource-Live-Key', after: 'Gource-Live-After' } as const);
/**
 * How the player polls: never with cookies or other credentials, never through a redirect (which could leave the
 * allowed origins), never from a cache, and with no referrer.
 */
export const LIVE_FETCH = Object.freeze({
  credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', mode: 'cors',
} as const);

/** What an event link holds. `key` is the secret: it goes to `live` only, in a poll, and nowhere else. */
export interface LiveLink {
  /** The live API URL: absolute, at an allowed origin, with no query and no fragment. It holds no secret. */
  live: string;
  key: string;
  title?: string;
}

const invalid = () => new Error('Invalid live event link.');
const loopback = (url: URL) => url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';

/** Whether `key` has the form of a view link's secret. */
export function liveKeyValid(key: unknown): key is string {
  return typeof key === 'string' && LIVE_KEY.test(key);
}

/**
 * The live API URL of a link: the player's own origin or one of `sources`, HTTPS (or HTTP on a loopback address), no
 * user name or password, and no query or fragment, so no request URL can carry a secret or an event id.
 */
function checkLiveUrl(value: unknown, player: URL, sources: readonly string[]): string {
  if (typeof value !== 'string' || !value || value.length > MAX_LIVE_URL) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url))) throw invalid();
  if (url.username || url.password || url.search || url.hash || value.includes('?') || value.includes('#')) throw invalid();
  if (url.origin !== player.origin && !playerOriginAllowed(url.origin, sources)) throw invalid();
  return url.href;
}

function checkTitle(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > MAX_TITLE || UNSAFE_TEXT.test(value)) throw invalid();
  return value;
}

/**
 * Reads an event link's fragment: null when it has no `live` key (then it is not an event link). Keys: `live`, `key`
 * and `title`, each at most once; anything else refuses the link. `player` is the player page's URL, `sources` the
 * origins it may reach.
 */
export function parseLiveFragment(hash: string, player: string, sources: readonly string[]): LiveLink | null {
  if (typeof hash !== 'string') throw invalid();
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(fragment);
  if (!params.has('live')) return null;
  if (fragment.length > 4096) throw invalid();
  const seen = new Set<string>();
  const values: Record<string, string> = {};
  for (const [name, value] of params) {
    if (seen.has(name) || !['live', 'key', 'title'].includes(name)) throw invalid();
    seen.add(name);
    values[name] = value;
  }
  if (!liveKeyValid(values.key)) throw invalid();
  const page = new URL(player);
  return {
    live: checkLiveUrl(values.live, page, sources),
    key: values.key,
    ...(values.title === undefined ? {} : { title: checkTitle(values.title) }),
  };
}

/** The event link for `link` on the player page `player`: everything in the fragment. Throws on what the player would refuse. */
export function liveEventUrl(player: string, link: LiveLink, sources: readonly string[]): string {
  if (typeof player !== 'string' || player.includes('#')) throw invalid();
  let url: URL;
  try { url = new URL(player); } catch { throw invalid(); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url))) throw invalid();
  if (!liveKeyValid(link.key)) throw invalid();
  const params = new URLSearchParams({ live: checkLiveUrl(link.live, url, sources), key: link.key });
  if (link.title !== undefined) params.set('title', checkTitle(link.title));
  url.hash = params.toString();
  return url.href;
}

/** The two ways a poll carries the secret: in a `text/plain` body (the player's default), or in headers. */
export type LiveRequestForm = 'body' | 'header';

/** One poll: `POST` to the live API URL with these headers and body, and the `LIVE_FETCH` settings. */
export interface LiveRequest {
  method: 'POST';
  headers: Readonly<Record<string, string>>;
  body: string | null;
}

function checkAfter(after: unknown): number {
  if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) throw new Error('Invalid live cursor.');
  return after;
}

/**
 * The poll for the items after `after` (0 at first). The body form is a CORS-simple request: a string body is sent
 * as `text/plain;charset=UTF-8`, no custom header, so it never needs a preflight.
 */
export function liveRequest(key: string, after: number, form: LiveRequestForm = 'body'): LiveRequest {
  if (!liveKeyValid(key)) throw new Error('Invalid live event key.');
  checkAfter(after);
  if (form === 'header') {
    return { method: 'POST', headers: { [LIVE_REQUEST_HEADERS.key]: key, [LIVE_REQUEST_HEADERS.after]: String(after) }, body: null };
  }
  return { method: 'POST', headers: {}, body: `key=${key}\nafter=${after}\n` };
}

/**
 * The service's reading of a poll: the secret and cursor from the body (`key=` then `after=`, one per line, a final
 * newline allowed) or from the two headers. Null when it is malformed, or uses both forms, or neither: answer `400`.
 * `body` is the request body as text (empty when there is none), at most 1 KiB.
 */
export function parseLiveRequest(body: string, header: (name: string) => string | null): { key: string; after: number } | null {
  const hKey = header(LIVE_REQUEST_HEADERS.key);
  const hAfter = header(LIVE_REQUEST_HEADERS.after);
  const usesHeaders = hKey !== null || hAfter !== null;
  if (typeof body !== 'string' || body.length > 1024) return null;
  if (usesHeaders) {
    if (body !== '' || hKey === null || hAfter === null || !liveKeyValid(hKey) || !UINT.test(hAfter)) return null;
    const after = Number(hAfter);
    return Number.isSafeInteger(after) ? { key: hKey, after } : null;
  }
  const match = /^key=([A-Za-z0-9_-]+)\nafter=([0-9]+)\n?$/.exec(body);
  if (!match || !liveKeyValid(match[1]) || !UINT.test(match[2]!)) return null;
  const after = Number(match[2]);
  return Number.isSafeInteger(after) ? { key: match[1]!, after } : null;
}

/** What a page's headers say. */
export interface LivePageHeaders {
  epoch: number;
  next: number;
  more: boolean;
  head: number;
  state: 'live' | 'ended';
  /** Server time, unix milliseconds. */
  now: number;
  /** Seconds until the next poll, as the page asked (`livePollDelayMs` holds it within bounds). */
  poll: number;
  gaps: number;
  limit: boolean;
}

/** Reads a page's headers; null when one is missing or malformed (the player then treats the page as an error). */
export function parseLiveHeaders(header: (name: string) => string | null): LivePageHeaders | null {
  const uint = (name: string): number | null => {
    const value = header(name);
    if (value === null || !UINT.test(value.trim())) return null;
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  };
  const epoch = uint(LIVE_HEADERS.epoch), next = uint(LIVE_HEADERS.next), head = uint(LIVE_HEADERS.head);
  const now = uint(LIVE_HEADERS.now), poll = uint(LIVE_HEADERS.poll), gaps = uint(LIVE_HEADERS.gaps);
  const more = header(LIVE_HEADERS.more)?.trim(), state = header(LIVE_HEADERS.state)?.trim();
  const limit = header(LIVE_HEADERS.limit);
  if (epoch === null || next === null || head === null || now === null || poll === null || gaps === null) return null;
  if ((more !== '0' && more !== '1') || (state !== 'live' && state !== 'ended')) return null;
  if (limit !== null && limit.trim() !== 'reached') return null;
  return { epoch, next, more: more === '1', head, state, now, poll, gaps, limit: limit !== null };
}

/** The service's headers for a page (to send with `Content-Type: text/plain` and `Cache-Control: no-store`). */
export function formatLiveHeaders(page: LivePageHeaders): Record<string, string> {
  const headers: Record<string, string> = {
    [LIVE_HEADERS.epoch]: String(page.epoch),
    [LIVE_HEADERS.next]: String(page.next),
    [LIVE_HEADERS.more]: page.more ? '1' : '0',
    [LIVE_HEADERS.head]: String(page.head),
    [LIVE_HEADERS.state]: page.state,
    [LIVE_HEADERS.now]: String(page.now),
    [LIVE_HEADERS.poll]: String(page.poll),
    [LIVE_HEADERS.gaps]: String(page.gaps),
  };
  if (page.limit) headers[LIVE_HEADERS.limit] = 'reached';
  return headers;
}

/** One item of a page: its sequence number and where its custom-log lines are in the page's bytes. */
export interface LiveItem {
  seq: number;
  /** The item's lines are `body.subarray(start, end)`: whole lines, each ending in `\n` (the page's last may not). */
  start: number;
  end: number;
}

/**
 * Splits a page's body into items: every line that starts with `@` is an item line `@<seq>`, and the lines up to the
 * next item line are the item's. Null when the body does not start with an item line (and is not empty), an item line
 * is malformed, or an item is larger than `LIVE_MAX_ITEM_BYTES`. A custom-log line starts with its timestamp, so it is
 * never taken for an item line.
 */
export function parseLiveItems(body: Uint8Array): LiveItem[] | null {
  const items: LiveItem[] = [];
  const AT = 0x40, NL = 0x0a;
  let at = 0;
  if (body.byteLength === 0) return items;
  if (body[0] !== AT) return null;
  let current: { seq: number; header: number; start: number } | null = null;
  while (at < body.byteLength) {
    let end = body.indexOf(NL, at);
    if (end < 0) end = body.byteLength;
    if (body[at] === AT) {
      if (current) {
        if (at - current.header > LIVE_MAX_ITEM_BYTES) return null;
        items.push({ seq: current.seq, start: current.start, end: at });
      }
      let text = '';
      for (let i = at + 1; i < end; i++) text += String.fromCharCode(body[i]!);
      if (text.endsWith('\r')) text = text.slice(0, -1);
      if (!UINT.test(text)) return null;
      const seq = Number(text);
      if (!Number.isSafeInteger(seq) || seq < 1) return null;
      current = { seq, header: at, start: Math.min(end + 1, body.byteLength) };
    }
    at = end + 1;
  }
  if (current) {
    if (body.byteLength - current.header > LIVE_MAX_ITEM_BYTES) return null;
    items.push({ seq: current.seq, start: current.start, end: body.byteLength });
  }
  return items;
}

/** The service's body for a page: each item's line, then its custom-log lines, one per line. */
export function formatLiveItems(items: ReadonlyArray<{ seq: number; lines: readonly string[] }>): string {
  return items.map((item) => `@${item.seq}\n${item.lines.map((line) => `${line}\n`).join('')}`).join('');
}

/** What the player does with a page (`LiveCursor.take`). */
export type LiveDecision =
  /** A page of an older epoch: changes nothing (rule 6). */
  | { kind: 'ignore' }
  /**
   * Start over in `epoch` at `after=0`, dropping the log: a page of a newer epoch (discarded unread, rule 6), or a
   * jump in the sequence numbers, which means a lost page (rule 2). Poll again at once.
   */
  | { kind: 'restart'; epoch: number; reason: 'epoch' | 'gap' }
  /**
   * Apply `items` in order, each closed as its own commit (rule 2; none for an empty page, rule 3), then close the log
   * when `close` is true (rule 5). `catchUpHead` is the first page's `Head` in this epoch (rule 4).
   */
  | { kind: 'apply'; items: LiveItem[]; close: boolean; catchUpHead: number };

/**
 * The player's side of the poll rules (1–6): which `after` to ask for, and what to do with each page. One request at a
 * time (rule 1) and the retry rules (7, 8) are the caller's.
 */
export class LiveCursor {
  private epochValue: number | null = null;
  private appliedSeq = 0;
  private head: number | null = null;
  private closedValue = false;

  /** The last item applied: the poll's `after`. */
  get after(): number {
    return this.appliedSeq;
  }

  get epoch(): number | null {
    return this.epochValue;
  }

  /** The log was closed (rule 5): no more polls. */
  get closed(): boolean {
    return this.closedValue;
  }

  /** The first page's `Head` in this epoch, once a page arrived (rule 4). */
  get catchUpHead(): number | null {
    return this.head;
  }

  /**
   * Takes a page, with its items as `parseLiveItems` read them. Items at or below `after` are skipped (a retried or
   * repeated page); a jump past `after + 1` starts the epoch over.
   */
  take(headers: LivePageHeaders, items: readonly LiveItem[]): LiveDecision {
    if (this.closedValue) return { kind: 'ignore' };
    if (this.epochValue !== null && headers.epoch < this.epochValue) return { kind: 'ignore' };
    if (this.epochValue !== null && headers.epoch > this.epochValue) {
      this.restart(headers.epoch);
      return { kind: 'restart', epoch: headers.epoch, reason: 'epoch' };
    }
    if (this.epochValue === null) this.epochValue = headers.epoch;
    if (this.head === null) this.head = headers.head;
    const apply: LiveItem[] = [];
    let last = this.appliedSeq;
    for (const item of items) {
      if (item.seq <= last) continue;
      if (item.seq !== last + 1) {
        this.restart(headers.epoch);
        return { kind: 'restart', epoch: headers.epoch, reason: 'gap' };
      }
      apply.push(item);
      last = item.seq;
    }
    this.appliedSeq = last;
    // Only with every item up to `Head`: an answer that says otherwise is not trusted to close the log.
    const close = headers.state === 'ended' && !headers.more && last >= headers.head;
    if (close) this.closedValue = true;
    return { kind: 'apply', items: apply, close, catchUpHead: this.head };
  }

  private restart(epoch: number): void {
    this.epochValue = epoch;
    this.appliedSeq = 0;
    this.head = null;
  }
}

/** How long to wait before the next poll after a page: at once while `More` is `1` (rule 1), else `Gource-Live-Poll`. */
export function livePollDelayMs(headers: LivePageHeaders): number {
  if (headers.more) return 0;
  return Math.min(LIVE_MAX_POLL_SECONDS, Math.max(LIVE_MIN_POLL_SECONDS, headers.poll)) * 1000;
}

/**
 * The wait after the `attempt`-th error in a row (from 1): 2, 4, 8 … 30 s, or what `Retry-After` says (seconds, or an
 * HTTP date relative to `nowMs`), held within `LIVE_MAX_RETRY_AFTER_SECONDS`.
 */
export function liveBackoffMs(attempt: number, retryAfter: string | null = null, nowMs = Date.now()): number {
  if (retryAfter !== null) {
    const text = retryAfter.trim();
    let ms: number | null = null;
    if (/^[0-9]{1,10}$/.test(text)) ms = Number(text) * 1000;
    else if (text) {
      const date = Date.parse(text);
      if (Number.isFinite(date)) ms = Math.max(0, date - nowMs);
    }
    // At least the shortest back-off: `Retry-After: 0` or a past date must not make a tight loop.
    if (ms !== null) return Math.min(Math.max(ms, LIVE_BACKOFF_MIN_MS), LIVE_MAX_RETRY_AFTER_SECONDS * 1000);
  }
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(LIVE_BACKOFF_MAX_MS, LIVE_BACKOFF_MIN_MS * 2 ** Math.min(n - 1, 16));
}
