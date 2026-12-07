// SPDX-License-Identifier: GPL-3.0-or-later

// The player's configuration and response headers. Both are fixed when the
// player is built (vite.config.ts): the pages allowed to hand it a log, and
// the origins it may download a log from.

import { AVATAR_CATALOGUE, GOURCE_BASE_CSP, parsePlayerOrigins } from '@gource-online/protocol';

export interface PlayerConfig {
  /** Exact origins whose pages may hand the player a log by postMessage, and embed it. */
  senders: readonly string[];
  /** Exact origins the player may download a log from (`#src=`), besides its own. */
  sources: readonly string[];
}

/**
 * Reads the build settings: space-separated exact origins. HTTPS only, unless `loopback` is `1`,
 * which also allows http loopback origins, for development and tests. An invalid entry fails the build.
 */
export function playerConfig(env: { senders?: string; sources?: string; loopback?: string }): PlayerConfig {
  const loopback = env.loopback === '1';
  const list = (value?: string) => parsePlayerOrigins((value ?? '').trim().split(/\s+/).filter(Boolean), { loopback });
  return { senders: list(env.senders), sources: list(env.sources) };
}

function replaceDirective(policy: string, from: string, to: string): string {
  const directives = policy.split(';').map((part) => part.trim());
  if (directives.filter((part) => part === from).length !== 1) throw new Error(`Invalid base CSP: no single "${from}".`);
  return directives.map((part) => (part === from ? to : part)).join('; ');
}

/**
 * The base policy, widened only where the handoff needs it: `connect-src` for the log sources and
 * `frame-ancestors` for the senders (the embedded mode). The player has no form, so `form-action` is `'none'`.
 */
export function playerCsp(config: PlayerConfig): string {
  let policy = GOURCE_BASE_CSP;
  if (config.sources.length) policy = replaceDirective(policy, "connect-src 'self'", `connect-src 'self' ${config.sources.join(' ')}`);
  if (config.senders.length) policy = replaceDirective(policy, "frame-ancestors 'none'", `frame-ancestors ${config.senders.join(' ')}`);
  return replaceDirective(policy, "form-action 'self'", "form-action 'none'");
}

/** Every response header of the player, by name. */
export function playerHeaderMap(config: PlayerConfig): Record<string, string> {
  return {
    'Content-Security-Policy': playerCsp(config),
    // The player requests nothing but its log; a log URL never leaks through a referrer either.
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    // A page that opened the player keeps the link to it, so `ready` can reach that page (the new-window mode).
    'Cross-Origin-Opener-Policy': 'unsafe-none',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  };
}

/**
 * Where the player serves the avatar files (viewer#182): the catalogue (`catalogue.json`), the base figure and
 * every part as a grey+alpha PNG, for avatar editors and static renders on other origins. Public data, read without
 * credentials: `/avatars/*` alone may be read and embedded by any page.
 */
export const AVATAR_ASSET_DIR = 'avatars';
export const AVATAR_CATALOGUE_PATH = `${AVATAR_ASSET_DIR}/catalogue.json`;

/** The avatar catalogue file: `AVATAR_CATALOGUE` of @gource-online/protocol as JSON, as scripts/avatars/build.mjs writes it. */
export function avatarCatalogueJson(): string {
  return `${JSON.stringify(AVATAR_CATALOGUE, null, 1)}\n`;
}

/**
 * The headers of `/avatars/*`, in `_headers` order: the resource policy of every path is replaced, not joined (a host
 * joins a header two rules set with a comma; `!` removes what an earlier rule set), and any page may read the files.
 */
export const AVATAR_ASSET_HEADERS: readonly (readonly [string, string | null])[] = Object.freeze([
  ['Cross-Origin-Resource-Policy', null],
  ['Cross-Origin-Resource-Policy', 'cross-origin'],
  ['Access-Control-Allow-Origin', '*'],
] as const);

/**
 * The static host's `_headers` file in Cloudflare Pages syntax: every path, then the avatar files. `! Name` (detach a
 * header an earlier rule set) is Cloudflare's; Netlify's `_headers` has no such line, so a Netlify deployment would
 * need the avatar files' `Cross-Origin-Resource-Policy` set another way.
 */
export function playerHeaders(config: PlayerConfig): string {
  const block = (path: string, headers: readonly (readonly [string, string | null])[]) =>
    `${path}\n${headers.map(([name, value]) => (value === null ? `  ! ${name}` : `  ${name}: ${value}`)).join('\n')}\n`;
  return block('/*', Object.entries(playerHeaderMap(config))) + block(`/${AVATAR_ASSET_DIR}/*`, AVATAR_ASSET_HEADERS);
}

/**
 * The headers `_headers` (as `playerHeaders` writes it) gives `path`, as the static host applies them: matching
 * rules in file order (`/*` and `/dir/*` match by prefix), a header set twice joined with a comma, `! Name` removing
 * what earlier rules set (Cloudflare Pages). What `vite preview` and the test servers serve.
 */
export function headersFor(file: string, path: string): [string, string][] {
  const out = new Map<string, string>();
  let applies = false;
  for (const line of file.split('\n')) {
    const detach = /^ {2}! (.+)$/.exec(line);
    const header = /^ {2}([^:!][^:]*): (.+)$/.exec(line);
    if (detach) {
      if (applies) out.delete(detach[1]!);
    } else if (header) {
      if (applies) out.set(header[1]!, out.has(header[1]!) ? `${out.get(header[1]!)}, ${header[2]!}` : header[2]!);
    } else if (line.trim() !== '') {
      const rule = line.trim();
      applies = rule.endsWith('/*') ? path.startsWith(rule.slice(0, -1)) : rule === path;
    }
  }
  return [...out];
}
