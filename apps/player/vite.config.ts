// SPDX-License-Identifier: GPL-3.0-or-later

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { buildSourceRef, linkPreview, PUBLIC_REPO_URL } from './src/build-info';
import { AVATAR_ASSET_DIR, AVATAR_ASSET_HEADERS, avatarCatalogueJson, headersFor, playerConfig, playerHeaders } from './src/headers';
// The avatar static render files, generated from the GPL part sources at build time and never committed.
import { staticAssets } from '../../scripts/avatars/build.mjs';

// The player's handoff settings are fixed at build time (apps/player/README.md):
//   GOURCE_PLAYER_SENDERS  pages that may hand it a log by postMessage, and embed it
//   GOURCE_PLAYER_SOURCES  origins it may download a `#src=` log from
//   GOURCE_PLAYER_TEST_BUILD=1  a build for the tests: http loopback origins, the placeholder engine (?mock=1) and the sample logs
//   GOURCE_SOURCE_REF, GOURCE_REPO_URL  the exact source the page links (src/build-info.ts)
// The dev server always allows both; a release build never does.

/** The files the player serves besides its build: the licence, the engine's font and its notice, and the third-party notices. */
const ASSETS = new Map<string, URL>([
  ['COPYING.txt', new URL('../../COPYING', import.meta.url)],
  ['fonts/FreeSans.ttf', new URL('./assets/fonts/FreeSans.ttf', import.meta.url)],
  ['fonts/README', new URL('./assets/fonts/README', import.meta.url)],
  ['THIRD_PARTY_LICENSES.txt', new URL('./assets/THIRD_PARTY_LICENSES.txt', import.meta.url)],
]);

/** The sample logs, for test builds and the dev server only: `#src=/samples/<name>.log`. */
const SAMPLE_DIR = new URL('./tests/samples/', import.meta.url);
const samples = () => readdirSync(SAMPLE_DIR).filter((name) => name.endsWith('.log')).map((name) => [`samples/${name}`, new URL(name, SAMPLE_DIR)] as const);

/** The exact source of this build, which the page links (GPL-3.0-or-later): GOURCE_SOURCE_REF, else the release tag the commit has. */
function sourceRef(): string {
  return buildSourceRef(process.env.GOURCE_SOURCE_REF, () =>
    execFileSync('git', ['describe', '--tags', '--exact-match', '--match', 'v*'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString(),
  );
}

/** The version of `npx gource-online` this player ships with, for the command on the start screen. */
const CLI_VERSION: string = JSON.parse(readFileSync(new URL('../cli/package.json', import.meta.url), 'utf8')).version;

let avatarCache: Map<string, Buffer> | null = null;
/** The avatar files by path under /avatars/, built once per process. Their catalogue is the protocol's, byte for byte. */
function avatarFiles(): Map<string, Buffer> {
  if (!avatarCache) {
    avatarCache = new Map([...staticAssets()].map(([path, data]) => [path, Buffer.from(data)]));
    if (avatarCache.get('catalogue.json')!.toString('utf8') !== avatarCatalogueJson()) {
      throw new Error('The avatar catalogue is stale: run node scripts/avatars/build.mjs.');
    }
  }
  return avatarCache;
}

export default defineConfig(({ command }) => {
  const test = command === 'serve' || process.env.GOURCE_PLAYER_TEST_BUILD === '1';
  const config = playerConfig({
    senders: process.env.GOURCE_PLAYER_SENDERS,
    sources: process.env.GOURCE_PLAYER_SOURCES,
    loopback: test ? '1' : undefined,
  });
  const files = new Map([...ASSETS, ...(test ? samples() : [])]);
  const plugin: Plugin = {
    name: 'gource-player-files',
    // What a shared link to the player is shown with (src/build-info.ts, linkPreview): tags only, no file.
    transformIndexHtml: () => linkPreview(config.senders).map((attrs) => ({ tag: 'meta', attrs, injectTo: 'head' as const })),
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '_headers', source: playerHeaders(config) });
      for (const [fileName, url] of files) this.emitFile({ type: 'asset', fileName, source: readFileSync(url) });
      // The avatar files (viewer#182) for editors and static renders on other origins; `_headers` lets any page read them.
      for (const [path, data] of avatarFiles()) this.emitFile({ type: 'asset', fileName: `${AVATAR_ASSET_DIR}/${path}`, source: data });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0]!.slice(1);
        if (path.startsWith(`${AVATAR_ASSET_DIR}/`)) {
          const data = avatarFiles().get(path.slice(AVATAR_ASSET_DIR.length + 1));
          if (!data) return next();
          for (const [name, value] of AVATAR_ASSET_HEADERS) {
            if (value === null) res.removeHeader(name);
            else res.setHeader(name, value);
          }
          res.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'image/png');
          res.end(data);
          return;
        }
        const url = files.get(path);
        if (!url) return next();
        res.end(readFileSync(url));
      });
    },
    // `vite preview` serves the build with the headers it was built with: its own _headers, as the static host does.
    configurePreviewServer(server) {
      const file = readFileSync(resolve(server.config.root, server.config.build.outDir, '_headers'), 'utf8');
      server.middlewares.use((req, res, next) => {
        for (const [name, value] of headersFor(file, (req.url ?? '/').split('?')[0]!)) res.setHeader(name, value);
        next();
      });
    },
  };
  return {
    // Only the files above.
    publicDir: false,
    plugins: [plugin],
    define: {
      __PLAYER_CONFIG__: JSON.stringify(config),
      __PLAYER_MOCK__: JSON.stringify(test),
      __GOURCE_SOURCE_REF__: JSON.stringify(sourceRef()),
      __GOURCE_REPO_URL__: JSON.stringify(process.env.GOURCE_REPO_URL ?? PUBLIC_REPO_URL),
      __GOURCE_CLI_VERSION__: JSON.stringify(CLI_VERSION),
    },
    server: { port: 5174 },
    worker: { format: 'es' },
    build: { target: 'es2022', sourcemap: true },
  };
});
