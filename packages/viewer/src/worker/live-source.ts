// SPDX-License-Identifier: GPL-3.0-or-later

// The polling source of a live event (viewer#252), run in the parser worker.
// It keeps the poll rules of `@gource-online/protocol`'s live contract:
//
// 1. one request at a time, the next only after the page was applied or
//    failed; at once while `More` is 1, else after `Gource-Live-Poll`;
// 2–6. items, empty pages, the catch-up head, ending and epochs, through
//    `LiveCursor`;
// 7. a 404 stops polling for good;
// 8. any other error (network, 429, 5xx, a malformed page) backs off
//    2, 4, 8 … 30 s, or as `Retry-After` says, from the same cursor.
//
// Its I/O (fetch, timers, clock) is injected, so tests run it against a local
// server that speaks the contract.

import {
  LIVE_FETCH,
  LIVE_MAX_PAGE_BYTES,
  LiveCursor,
  liveBackoffMs,
  livePollDelayMs,
  liveRequest,
  parseLiveHeaders,
  parseLiveItems,
  type LiveItem,
  type LivePageHeaders,
  type LiveRequestForm,
} from '@gource-online/protocol';

/** What the page learns from each page that was taken. */
export interface LivePageStatus {
  epoch: number;
  state: 'live' | 'ended';
  more: boolean;
  head: number;
  /** The last item applied (the next poll's `after`). */
  after: number;
  /** The first page's `Head` in this epoch (rule 4). */
  catchUpHead: number;
  /** Server time (unix ms) and the local time (`now()`) its headers arrived at. */
  serverNow: number;
  receivedAt: number;
  poll: number;
  gaps: number;
  limit: boolean;
  /** The received second of the first item of this epoch, once one arrived. */
  firstTime: number | null;
  /** The received second of the last item applied in this epoch, once one arrived. */
  lastTime: number | null;
}

export interface LiveSink {
  /** Apply these items of `body`, in order, each closed as its own commit. */
  items(body: Uint8Array, items: readonly LiveItem[]): void;
  /** Drop the log and start over at `after=0` (a newer epoch, or a lost page). */
  reset(epoch: number, reason: 'epoch' | 'gap'): void;
  /** A page was taken (after its items were applied). */
  page(status: LivePageStatus): void;
  /** A poll failed; the next one goes after `waitMs`. `since`: when the run of errors began (`now()`). */
  retrying(info: { attempt: number; waitMs: number; since: number; status: number | null }): void;
  /** The event ended and every item is applied (rule 5): the log is complete. */
  closed(): void;
  /** `404`: the event is unknown, cut, deleted or expired (rule 7). */
  unavailable(): void;
}

export interface LiveIo {
  fetch: typeof fetch;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Local wall-clock time, unix ms. */
  now(): number;
}

export interface LiveSourceOptions {
  url: string;
  key: string;
  form?: LiveRequestForm;
  signal: AbortSignal;
  sink: LiveSink;
  io: LiveIo;
}

class PageError extends Error {
  constructor(readonly status: number | null, readonly retryAfter: string | null = null) {
    super('The live page could not be read.');
  }
}

/** The received second of an item: its first line's timestamp, when it is a plain number. */
function itemTime(body: Uint8Array, item: LiveItem): number | null {
  let value = 0;
  let digits = 0;
  for (let i = item.start; i < item.end; i++) {
    const c = body[i]!;
    if (c === 0x7c) return digits > 0 ? value : null; // '|'
    if (c < 0x30 || c > 0x39 || digits > 15) return null;
    value = value * 10 + (c - 0x30);
    digits++;
  }
  return null;
}

async function readBody(res: Response): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > LIVE_MAX_PAGE_BYTES) throw new PageError(res.status);
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > LIVE_MAX_PAGE_BYTES) throw new PageError(res.status);
    return bytes;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIVE_MAX_PAGE_BYTES) {
        await reader.cancel();
        throw new PageError(res.status);
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.byteLength;
  }
  return body;
}

/** Polls until the event's log is closed, the event is unavailable, or `signal` aborts. */
export async function pollLive(opts: LiveSourceOptions): Promise<void> {
  const { url, key, signal, sink, io } = opts;
  const cursor = new LiveCursor();
  let attempt = 0;
  let failingSince: number | null = null;
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  /** Answered pages in a row that brought nothing new (a restart, an older epoch, `More` without items). */
  let stalled = 0;
  /**
   * Gap restarts in this epoch since the cursor last got past the item where one happened (`gapAt`): pages that bring
   * items in between do not end the run, so a server missing one item for good is not read again in a tight loop.
   */
  let gapRestarts = 0;
  let gapAt = 0;
  /** Sleeps `ms` unless aborted; true when aborted. */
  const pause = async (ms: number): Promise<boolean> => {
    if (ms <= 0) return false;
    try {
      await io.sleep(ms, signal);
      return false;
    } catch {
      return true;
    }
  };

  while (!signal.aborted) {
    const request = liveRequest(key, cursor.after, opts.form ?? 'body');
    let headers: LivePageHeaders;
    let body: Uint8Array;
    let receivedAt: number;
    try {
      let res: Response;
      try {
        res = await io.fetch(url, { ...LIVE_FETCH, method: request.method, headers: request.headers, body: request.body, signal });
      } catch (err) {
        if (signal.aborted) return;
        throw new PageError(null);
      }
      receivedAt = io.now();
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        sink.unavailable();
        return;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new PageError(res.status, res.headers.get('retry-after'));
      }
      const type = res.headers.get('content-type') ?? '';
      const parsed = parseLiveHeaders((name) => res.headers.get(name));
      if (!parsed || !type.toLowerCase().startsWith('text/plain')) {
        await res.body?.cancel().catch(() => {});
        throw new PageError(res.status);
      }
      headers = parsed;
      body = await readBody(res);
    } catch (err) {
      if (signal.aborted) return;
      const failure = err instanceof PageError ? err : new PageError(null);
      attempt += 1;
      failingSince ??= io.now();
      const waitMs = liveBackoffMs(attempt, failure.retryAfter, io.now());
      sink.retrying({ attempt, waitMs, since: failingSince, status: failure.status });
      try {
        await io.sleep(waitMs, signal);
      } catch {
        return;
      }
      continue;
    }

    const items = parseLiveItems(body);
    if (items === null) {
      // A malformed page is an error like any other: back off and ask again from the same cursor.
      attempt += 1;
      failingSince ??= io.now();
      const waitMs = liveBackoffMs(attempt, null, io.now());
      sink.retrying({ attempt, waitMs, since: failingSince, status: 200 });
      try {
        await io.sleep(waitMs, signal);
      } catch {
        return;
      }
      continue;
    }
    attempt = 0;
    failingSince = null;

    const before = cursor.after;
    const decision = cursor.take(headers, items);
    // The first such page goes on at once (a new epoch is normal); a run of them backs off like errors do, so a
    // server that keeps restarting or repeating itself is not polled in a tight loop.
    const progress = decision.kind === 'apply' && (decision.items.length > 0 || !headers.more);
    stalled = progress ? 0 : stalled + 1;
    const stallWait = stalled > 1 ? liveBackoffMs(stalled - 1, null, io.now()) : 0;
    if (decision.kind === 'restart') {
      if (decision.reason === 'epoch') gapRestarts = 0;
      else {
        gapRestarts += 1;
        gapAt = before;
      }
      const gapWait = gapRestarts > 1 ? liveBackoffMs(gapRestarts - 1, null, io.now()) : 0;
      firstTime = null;
      lastTime = null;
      sink.reset(decision.epoch, decision.reason);
      if (await pause(Math.max(stallWait, gapWait))) return;
      continue;
    }
    if (gapRestarts > 0 && cursor.after > gapAt) gapRestarts = 0;
    if (decision.kind === 'apply') {
      if (decision.items.length > 0) {
        firstTime ??= itemTime(body, decision.items[0]!);
        lastTime = itemTime(body, decision.items[decision.items.length - 1]!) ?? lastTime;
        sink.items(body, decision.items);
      }
      sink.page({
        epoch: headers.epoch, state: headers.state, more: headers.more, head: headers.head, after: cursor.after,
        catchUpHead: decision.catchUpHead, serverNow: headers.now, receivedAt, poll: headers.poll, gaps: headers.gaps,
        limit: headers.limit, firstTime, lastTime,
      });
      if (decision.close) {
        sink.closed();
        return;
      }
    }
    if (await pause(stalled > 1 ? stallWait : livePollDelayMs(headers))) return;
  }
}
