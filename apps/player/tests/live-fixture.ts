// SPDX-License-Identifier: GPL-3.0-or-later

// A local live API that speaks the poll contract of `@gource-online/protocol` (viewer#252): `POST /api/live/log` with
// the secret in the body (or the header form), answered with whole items and the nine `Gource-Live-*` headers, CORS
// for one origin, and faults a test can script (errors, dropped connections, repeated, malformed or skipping pages).
// The player's unit tests poll it from Node; its browser specs from the page.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  LIVE_EXPOSE_HEADERS,
  LIVE_REQUEST_HEADERS,
  formatLiveHeaders,
  formatLiveItems,
  parseLiveRequest,
  type LivePageHeaders,
} from '@gource-online/protocol';

export const LIVE_KEY = 'TESTtestTESTtestTESTte';
export const LIVE_PATH = '/api/live/log';

export type LiveFault =
  /** Answer with this status (and `Retry-After`, when given), as a 429 or 5xx would. */
  | { kind: 'status'; status: number; retryAfter?: string }
  /** Close the connection without an answer. */
  | { kind: 'drop' }
  /** A 200 whose body is not whole items. */
  | { kind: 'malformed' }
  /** The page for an `after` this many items back, as a retried or cached answer would be. */
  | { kind: 'stale'; back: number }
  /** A page that starts one item past `after + 1`, as if a page were lost. */
  | { kind: 'skip' };

export interface LiveRequestRecord {
  url: string;
  form: 'body' | 'header' | 'bad';
  after: number | null;
  /** Whether the secret was right; the secret itself is never recorded. */
  known: boolean;
}

interface Item {
  seq: number;
  lines: string[];
}

export interface LiveFixture {
  readonly url: string;
  readonly requests: LiveRequestRecord[];
  /** Adds one item (one commit) of custom-log lines; returns its sequence number. */
  push(lines: string[]): number;
  /** Ends the event. */
  end(): void;
  /** The operator's reset: a new epoch, with the items in `items` (default none). */
  reset(items?: string[][]): void;
  setLimit(reached: boolean): void;
  addGap(): void;
  /** The most bytes of items per page (a page always holds at least one item). */
  setPageBytes(bytes: number): void;
  setPoll(seconds: number): void;
  /** Answers the next requests with these faults, in order. */
  fail(...faults: LiveFault[]): void;
  /** Cuts the event: every read answers 404. */
  cut(): void;
  close(): Promise<void>;
}

export interface LiveFixtureOptions {
  port?: number;
  /** The player origin CORS allows (none: no CORS headers). */
  origin?: string;
  /** Server time, unix ms (default `Date.now()`). */
  now?: () => number;
}

export async function startLiveFixture(opts: LiveFixtureOptions = {}): Promise<LiveFixture> {
  const now = opts.now ?? (() => Date.now());
  let epoch = 1;
  let items: Item[] = [];
  let state: 'live' | 'ended' = 'live';
  let limit = false;
  let gaps = 0;
  let pageBytes = 4 * 1024 * 1024;
  let poll = 2;
  let cut = false;
  const faults: LiveFault[] = [];
  const requests: LiveRequestRecord[] = [];

  const cors = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Vary', 'Origin');
    if (opts.origin && req.headers.origin === opts.origin) {
      res.setHeader('Access-Control-Allow-Origin', opts.origin);
      res.setHeader('Access-Control-Expose-Headers', LIVE_EXPOSE_HEADERS.join(', '));
    }
  };
  const json = (res: ServerResponse, status: number, code: string) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: { code, message: code } }));
  };

  const page = (after: number, start = after): { headers: LivePageHeaders; body: string } => {
    const chosen: Item[] = [];
    let size = 0;
    for (const item of items) {
      if (item.seq <= start) continue;
      const text = formatLiveItems([item]);
      if (chosen.length > 0 && size + text.length > pageBytes) break;
      chosen.push(item);
      size += text.length;
    }
    const last = chosen.at(-1)?.seq ?? after;
    const head = items.at(-1)?.seq ?? 0;
    return {
      headers: { epoch, next: last, more: last < head, head, state, now: now(), poll, gaps, limit },
      body: formatLiveItems(chosen),
    };
  };

  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    cors(req, res);
    if (path !== LIVE_PATH) return json(res, 404, 'not_found');
    if (req.method === 'OPTIONS') {
      // The header form's preflight, answered for the exact player origin only.
      if (opts.origin && req.headers.origin === opts.origin) {
        res.setHeader('Access-Control-Allow-Methods', 'POST');
        res.setHeader('Access-Control-Allow-Headers', `${LIVE_REQUEST_HEADERS.key}, ${LIVE_REQUEST_HEADERS.after}`);
        res.setHeader('Access-Control-Max-Age', '7200');
      }
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') return json(res, 405, 'method');
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 1024) chunks.push(chunk);
    });
    req.on('end', () => {
      const header = (name: string) => {
        const value = req.headers[name.toLowerCase()];
        return typeof value === 'string' ? value : null;
      };
      const parsed = size > 1024 ? null : parseLiveRequest(Buffer.concat(chunks).toString('utf8'), header);
      const form = parsed === null ? 'bad' : header(LIVE_REQUEST_HEADERS.key) !== null ? 'header' : 'body';
      requests.push({ url: req.url ?? '', form, after: parsed?.after ?? null, known: parsed?.key === LIVE_KEY });
      if (!parsed) return json(res, 400, 'bad_request');
      if (parsed.key !== LIVE_KEY || cut) return json(res, 404, 'not_found');
      const fault = faults.shift();
      if (fault?.kind === 'drop') {
        req.socket.destroy();
        return;
      }
      if (fault?.kind === 'status') {
        res.writeHead(fault.status, { 'Content-Type': 'application/json', ...(fault.retryAfter ? { 'Retry-After': fault.retryAfter } : {}) });
        res.end('{"error":{"code":"busy","message":"busy"}}');
        return;
      }
      let answer = page(parsed.after);
      if (fault?.kind === 'stale') answer = page(Math.max(0, parsed.after - fault.back));
      if (fault?.kind === 'skip') answer = page(parsed.after, parsed.after + 1);
      if (fault?.kind === 'malformed') answer = { ...answer, body: `no item line\n${answer.body}` };
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...formatLiveHeaders(answer.headers) });
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}${LIVE_PATH}`,
    requests,
    push(lines) {
      const seq = (items.at(-1)?.seq ?? 0) + 1;
      items.push({ seq, lines });
      return seq;
    },
    end() {
      state = 'ended';
    },
    reset(next = []) {
      epoch += 1;
      items = next.map((lines, i) => ({ seq: i + 1, lines }));
    },
    setLimit(reached) {
      limit = reached;
    },
    addGap() {
      gaps += 1;
    },
    setPageBytes(bytes) {
      pageBytes = bytes;
    },
    setPoll(seconds) {
      poll = seconds;
    },
    fail(...more) {
      faults.push(...more);
    },
    cut() {
      cut = true;
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
