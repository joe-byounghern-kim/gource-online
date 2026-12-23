// SPDX-License-Identifier: GPL-3.0-or-later

// Real HTTP origins for the player's browser specs, with no request interception:
// - player: the test build of apps/player, served with its own _headers;
// - sender, sender2: pages allowed to hand it a log;
// - logs: an allowed log source, which answers with CORS, and serves avatar data under /avatars/;
// - hostile: an origin that is neither.
// The build fixes the origins, so the servers listen before it runs.

import { expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { headersFor } from '../src/headers';

export const LOG = '1704067200|Alice|A|/src/a.rs\n1704070800|Bob|A|/src/b.rs\n1704074400|Alice|M|/src/a.rs\n';
const MIME: Record<string, string> = { '.json': 'application/json', '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.ttf': 'font/ttf', '.png': 'image/png' };

/** A page that records every message it receives, with whether it came from the player window. */
const RECORDER = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>sender</title><script>
window.got = [];
addEventListener('message', (e) => {
  const player = document.querySelector('iframe.player')?.contentWindow ?? window.player;
  window.got.push({ origin: e.origin, type: e.data?.type, code: e.data?.code, id: e.data?.id, event: e.data?.event, props: e.data?.props, features: e.data?.features, fromPlayer: e.source === player });
});
</script>`;

/** The avatar data document `/avatars/ok.json` serves: Alice gets a crown and a blue tint, Bob nothing usable. */
export const AVATAR_DATA = '{"avatars":[["Alice","v:2,tint:3366cc,acc:crown,top:curly"],["Bob","v:9,laser:on"]]}';

/**
 * The logs origin's avatar data, by path: [status, content type, body]. `/avatars/held-*` answers only when the
 * spec calls `releaseAvatars`; `/no-cors…` paths get no CORS header; `/avatars/redirect.json` redirects to ok.json.
 */
const AVATAR_ANSWERS: Record<string, [number, string, string | Buffer]> = {
  '/avatars/ok.json': [200, 'application/json; charset=utf-8', AVATAR_DATA],
  '/no-cors/avatars.json': [200, 'application/json', AVATAR_DATA],
  '/avatars/text.json': [200, 'text/plain', AVATAR_DATA],
  '/avatars/missing.json': [404, 'application/json', AVATAR_DATA],
  '/avatars/extra-key.json': [200, 'application/json', '{"avatars":[["Alice","v:2,acc:crown"]],"more":1}'],
  '/avatars/bad-pair.json': [200, 'application/json', '{"avatars":[["Alice","v:2,acc:crown"],["a|b","v:2"]]}'],
  '/avatars/not-json.json': [200, 'application/json', '{"avatars":['],
  '/avatars/not-utf8.json': [200, 'application/json', Buffer.from([0x7b, 0xff, 0x7d])],
  // A real pair, padded past the 4 MiB cap: sent whole, with its Content-Length.
  '/avatars/too-big.json': [200, 'application/json', `{"avatars":[["Alice","v:2,acc:crown"]${' '.repeat(4 * 1024 * 1024)}]}`],
};

export interface Request { path: string; cookie?: string; referer?: string }

/** The start of an avatar data document with a real pair, which `/avatars/declared-*` and `/avatars/endless-*` pad. */
const PADDED_START = '{"avatars":[["Alice","v:2,acc:crown"]';
export interface Origins { player: string; sender: string; sender2: string; logs: string; hostile: string }

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** Recorder pages: /page.html sends the hosted sender's COOP (same-origin-allow-popups), /plain.html none. */
const pages = (name: string, extra?: Handler): Handler => (req, res) => {
  const path = new URL(req.url!, 'http://x').pathname;
  if (path === '/page.html' || path === '/plain.html') {
    if (path === '/page.html') res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Content-Type', 'text/html');
    res.end(RECORDER.replace('<title>sender</title>', `<title>${name}</title>`));
    return;
  }
  if (extra) extra(req, res);
  else { res.writeHead(404); res.end(); }
};

/** A log large enough to play before it has all arrived, for `/dropping-*` paths. */
const BIG_LOG = Array.from({ length: 4000 }, (_, i) => `${1_230_000_000 + i * 3600}|User ${i % 7}|A|/dir${i % 13}/file${i}.c\n`).join('');

export async function startOrigins(): Promise<{
  origins: Origins; requests: Request[]; releaseAvatars(): void;
  /** Paths of the never-ending avatar data answers whose connection the player closed. */
  closedEarly: string[];
  /** Drops the half-sent `/dropping-*` logs; with `complete`, later requests get the whole log. */
  dropLogs(complete: boolean): void;
  stop(): Promise<void>;
}> {
  const servers: Server[] = [];
  /** Answers to `/avatars/held-*` requests, sent by `releaseAvatars`. */
  const held: ServerResponse[] = [];
  /** Half-sent `/dropping-*` logs, and whether later requests get the whole log. */
  const dropping: ServerResponse[] = [];
  let droppingComplete = false;
  /** Avatar data answers that never end on their own: `/avatars/declared-*` and `/avatars/endless-*`. */
  const streams: ServerResponse[] = [];
  /** Paths of those answers whose connection the player closed before the server ended them. */
  const closedEarly: string[] = [];
  const dropLogs = (complete: boolean) => {
    droppingComplete = complete;
    for (const res of dropping.splice(0)) res.socket?.destroy();
  };
  const releaseAvatars = () => {
    for (const res of held.splice(0)) { res.setHeader('Content-Type', 'application/json'); res.end(AVATAR_DATA); }
  };
  const requests: Request[] = [];
  const serve = async (name: string, handler: Handler) => {
    const server = createServer((req, res) => {
      requests.push({ path: `${name}:${new URL(req.url!, 'http://x').pathname}`, cookie: req.headers.cookie, referer: req.headers.referer });
      handler(req, res);
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  const o = {} as Origins;
  o.sender = await serve('sender', pages('sender'));
  o.sender2 = await serve('sender2', pages('sender2'));
  o.hostile = await serve('hostile', pages('hostile', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(LOG);
  }));
  o.logs = await serve('logs', (req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    if (!path.startsWith('/no-cors')) res.setHeader('Access-Control-Allow-Origin', o.player);
    // A redirect to a log the player may fetch: only `redirect: 'error'` stops it.
    if (path.startsWith('/redirect')) { res.writeHead(302, { location: `${o.logs}/redirected${path.slice('/redirect'.length)}` }); res.end(); return; }
    if (path === '/avatars/redirect.json') { res.writeHead(302, { location: `${o.logs}/avatars/ok.json` }); res.end(); return; }
    if (path.startsWith('/avatars/held-')) { held.push(res); return; }
    // Over the 4 MiB cap: `declared-*` says so in its Content-Length, then sends its start and holds the rest;
    // `endless-*` has no Content-Length and pads its start with spaces for as long as the player reads.
    if (path.startsWith('/avatars/declared-') || path.startsWith('/avatars/endless-')) {
      streams.push(res);
      res.on('close', () => { if (!res.writableEnded) closedEarly.push(path); });
      const endless = path.startsWith('/avatars/endless-');
      res.writeHead(200, { 'Content-Type': 'application/json', ...(endless ? {} : { 'Content-Length': String(5 * 1024 * 1024) }) });
      res.write(PADDED_START);
      if (endless) {
        const pad = ' '.repeat(64 * 1024);
        const pump = () => {
          while (!res.destroyed && res.write(pad)) { /* until the socket's buffer is full */ }
          if (!res.destroyed) res.once('drain', pump);
        };
        pump();
      }
      return;
    }
    if (path.startsWith('/dropping-')) {
      res.setHeader('Content-Type', 'text/plain');
      if (droppingComplete) { res.end(BIG_LOG); return; }
      res.write(BIG_LOG.slice(0, BIG_LOG.length / 2));
      dropping.push(res);
      return;
    }
    const answer = AVATAR_ANSWERS[path];
    if (answer) { res.writeHead(answer[0], { 'Content-Type': answer[1] }); res.end(answer[2]); return; }
    res.setHeader('Content-Type', 'text/plain');
    res.end(LOG);
  });
  let dir = '';
  let headerFile = '';
  o.player = await serve('player', (req, res) => {
    const url = new URL(req.url!, 'http://x');
    for (const [key, value] of headersFor(headerFile, url.pathname)) {
      // `?keep-referrer` drops Referrer-Policy from the page and from what it loads (the parser worker has its own
      // policy), so only the fetch settings can keep the referrer out.
      const keep = url.searchParams.has('keep-referrer') || (req.headers.referer ?? '').includes('keep-referrer');
      if (!(key === 'Referrer-Policy' && keep)) res.setHeader(key, value);
    }
    if (url.pathname.startsWith('/same')) { res.setHeader('Content-Type', 'text/plain'); res.end(LOG); return; }
    try {
      const file = join(dir, url.pathname === '/' ? 'index.html' : url.pathname);
      res.setHeader('Content-Type', MIME[extname(file)] ?? 'application/octet-stream');
      res.end(readFileSync(file));
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  dir = mkdtempSync(join(tmpdir(), 'gource-player-'));
  // Parallel Playwright workers each build into their own temporary output directory.
  execFileSync('pnpm', ['exec', 'vite', 'build', '--bypass-lock', '--outDir', dir, '--emptyOutDir'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    // VITE_E2E_HOOKS: the recording's test hooks (?mock-record=1).
    env: { ...process.env, GOURCE_PLAYER_SENDERS: `${o.sender} ${o.sender2}`, GOURCE_PLAYER_SOURCES: o.logs, GOURCE_PLAYER_TEST_BUILD: '1', VITE_E2E_HOOKS: '1' },
    stdio: 'pipe',
  });
  headerFile = readFileSync(join(dir, '_headers'), 'utf8');
  return {
    origins: o,
    requests,
    releaseAvatars,
    closedEarly,
    dropLogs,
    stop: async () => {
      releaseAvatars();
      for (const res of streams) res.socket?.destroy();
      dropLogs(true);
      await Promise.all(servers.map((server) => new Promise<void>((done) => server.close(() => done()))));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const fragment = (params: Record<string, string>) => `#${new URLSearchParams(params)}`;

export interface Got { origin: string; type: string; code?: string; id?: string; event?: string; props?: Record<string, unknown>; features?: string[]; fromPlayer: boolean }
export const got = (page: Page): Promise<Got[]> => page.evaluate(() => (window as unknown as { got: Got[] }).got);
/** The handoff's messages, without the player's events and its `features`, which comes before each `ready`. */
export const gotTypes = async (page: Page) => (await got(page)).filter((m) => !['event', 'features', 'replay-ended'].includes(String(m.type))).map((m) => (m.code ? `${m.type}:${m.code}` : m.type));
/** How often the page heard `replay-ended`. A short log may end at any moment, so `gotTypes` leaves it out. */
export const gotEnds = async (page: Page) => (await got(page)).filter((m) => m.type === 'replay-ended').length;
/** Every message type the page got, in order, events left out. */
export const gotAllTypes = async (page: Page) => (await got(page)).filter((m) => m.type !== 'event').map((m) => m.type);
/** The player's events, as `{ event, props }`. */
export const gotEvents = async (page: Page) => (await got(page)).filter((m) => m.type === 'event').map(({ event, props, origin, fromPlayer }) => ({ event, props, origin, fromPlayer }));
export const mockCalls = (page: Page) => page.evaluate(() => window.__gourceMock?.calls.map((c) => `${c.method}(${c.args.join(',')})`) ?? []);

/** Embeds the player in the current page, as `iframe.player`. */
export async function embed(page: Page, url: string): Promise<void> {
  await page.evaluate((src) => {
    const frame = document.createElement('iframe');
    frame.className = 'player';
    frame.src = src;
    frame.style.cssText = 'width: 800px; height: 600px';
    document.body.append(frame);
  }, url);
}

/** Opens the player in a new window named `gplayer`, kept as `window.player`. */
export async function openPlayer(page: Page, url: string): Promise<Page> {
  const popup = page.waitForEvent('popup');
  await page.evaluate((src) => { (window as unknown as { player: Window | null }).player = window.open(src, 'gplayer'); }, url);
  return popup;
}

export type Part = 'begin' | 'chunk' | 'end' | 'avatars-pending' | 'avatars';
/** The avatar data `handOver` sends for the part `avatars`: Alice gets a crown and a blue tint, Bob nothing usable. */
export const AVATARS: ReadonlyArray<readonly [string, string]> = [['Alice', 'v:2,tint:3366cc,acc:crown,top:curly'], ['Bob', 'v:9,laser:on']];

/**
 * Sends a handoff's messages the way a sender does (the chunk transferred), from `window.player` or the
 * embedded player's window, in the order given. `via` names another window expression to post to.
 */
export async function handOver(
  page: Page,
  player: string,
  { id = 'handoff-1', parts = ['begin', 'chunk', 'end'] as Part[], via = '', avatars = AVATARS, options = { 'seconds-per-day': '3' } as Record<string, string> } = {},
): Promise<void> {
  await page.evaluate(({ log, origin, id, parts, via, avatars, options }) => {
    const w: Window = via
      ? (new Function(`return ${via}`)() as Window)
      : document.querySelector<HTMLIFrameElement>('iframe.player')?.contentWindow ?? (window as unknown as { player: Window }).player;
    const bytes = new TextEncoder().encode(log);
    const envelope = { protocol: 'gource-player', version: 1 };
    const messages = {
      begin: { ...envelope, type: 'begin', id, bytes: bytes.byteLength, chunk_bytes: 65536, chunks: 1, title: 'Handed over', options },
      chunk: { ...envelope, type: 'chunk', id, seq: 0, data: bytes.buffer },
      end: { ...envelope, type: 'end', id },
      'avatars-pending': { ...envelope, type: 'avatars-pending', id },
      avatars: { ...envelope, type: 'avatars', id, avatars },
    };
    for (const part of parts) w.postMessage(messages[part], origin, part === 'chunk' ? [bytes.buffer] : []);
  }, { log: LOG, origin: player, id, parts, via, avatars, options });
}

export async function expectState(page: Page, state: string): Promise<void> {
  await expect(page.locator('main.player')).toHaveAttribute('data-state', state);
}
