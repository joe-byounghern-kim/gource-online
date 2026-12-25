// SPDX-License-Identifier: GPL-3.0-or-later

// Where this build's source is (design rule L5: the page links the exact
// public tag it was built from). Vite defines the constants from
// GOURCE_SOURCE_REF / GOURCE_REPO_URL or `git describe` (vite.config.ts);
// without Vite (unit tests) the defaults apply.

import { watchLines } from '@gource-online/protocol';

declare const __GOURCE_SOURCE_REF__: string | undefined;
declare const __GOURCE_REPO_URL__: string | undefined;
declare const __GOURCE_CLI_VERSION__: string | undefined;

/** The public repository: the player's source as released. */
export const PUBLIC_REPO_URL = 'https://github.com/joe-byounghern-kim/gource-online';

/** The hosted site, when a build names none of its own. */
export const DEFAULT_SITE_URL = 'https://gource.online';

/** A release tag, `v<version>`: the refs the public repository is sure to have. */
export const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

export const SOURCE_REF: string = typeof __GOURCE_SOURCE_REF__ === 'string' ? __GOURCE_SOURCE_REF__ : '';
export const REPO_URL: string = typeof __GOURCE_REPO_URL__ === 'string' ? __GOURCE_REPO_URL__ : PUBLIC_REPO_URL;
/** The version of `npx gource-online` this player belongs to (apps/cli/package.json). */
export const CLI_VERSION: string = typeof __GOURCE_CLI_VERSION__ === 'string' ? __GOURCE_CLI_VERSION__ : '';

/**
 * The ref a build links: the one it is given (GOURCE_SOURCE_REF), else the release tag its commit has, else none.
 * A branch or a commit of a checkout is not used: it may exist only in a private repository.
 */
export function buildSourceRef(given: string | undefined, exactTag: () => string): string {
  if (given) return given;
  try {
    const tag = exactTag().trim();
    return RELEASE_TAG.test(tag) ? tag : '';
  } catch {
    return '';
  }
}

/**
 * The source of this build: the tree of its ref, or the repository's front page when it has none. In the public
 * repository only a release tag is linked, so the link never names a branch or commit that is not public. Null
 * while the build names no repository.
 */
export function sourceUrl(ref: string = SOURCE_REF, repo: string = REPO_URL): string | null {
  if (!repo) return null;
  if (!ref || (repo === PUBLIC_REPO_URL && !RELEASE_TAG.test(ref))) return repo;
  return `${repo}/tree/${ref.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * The gource.online site this build lets hand over logs (a staging build names staging), or null: a self-hosted
 * build's own pages are not that site, and the CLI's copy has no senders. The first such sender is the site: a
 * release build names exactly one (release.yml), and its share picture is at `<site>/og.jpg`.
 */
export function hostedSite(senders: readonly string[]): string | null {
  return (
    senders.find((origin) => {
      const url = new URL(origin);
      return url.protocol === 'https:' && (url.hostname === 'gource.online' || url.hostname.endsWith('.gource.online'));
    }) ?? null
  );
}

/** The hosted site to point people to: this build's own (`hostedSite`), else gource.online. */
export function hostedSiteUrl(senders: readonly string[]): string {
  return hostedSite(senders) ?? DEFAULT_SITE_URL;
}

/**
 * The hosted site's share picture, which it serves at this path for any origin to embed (1200×630; the site's
 * repository keeps the name, because this page names it).
 */
export const SHARE_IMAGE = {
  path: '/og.jpg',
  type: 'image/jpeg',
  width: 1200,
  height: 630,
  alt: 'A project\'s files branching out as a glowing tree, beside the words: Gource Online. Watch your project\'s history grow.',
} as const;

/** A `<meta>` tag of the page: Open Graph tags by `property`, the others by `name`. */
export type MetaTag = { property: string; content: string } | { name: string; content: string };

/**
 * What a link to the player is shown with where it is shared. The fragment (`#src=…`) is never sent to the place
 * that draws the preview, so every link to a player previews the same way: by these tags.
 *
 * A build for the hosted site adds that site's name and picture, and stays out of search results: it has one
 * address for every recording, and the site is the page to find. A self-hosted build names nobody else's picture,
 * and is left to its host's own rules for search engines. There is no `og:url`: the link shared is the address.
 */
export function linkPreview(senders: readonly string[]): MetaTag[] {
  const site = hostedSite(senders);
  const tags: MetaTag[] = [
    { property: 'og:type', content: 'website' },
    { property: 'og:title', content: 'Watch a project\'s history grow' },
    { property: 'og:description', content: 'The Gource player: a project\'s history as an animated tree, commit by commit, in your browser.' },
  ];
  if (!site) return [...tags, { name: 'twitter:card', content: 'summary' }];
  return [
    ...tags,
    { property: 'og:site_name', content: 'Gource Online' },
    { property: 'og:image', content: `${site}${SHARE_IMAGE.path}` },
    { property: 'og:image:type', content: SHARE_IMAGE.type },
    { property: 'og:image:width', content: String(SHARE_IMAGE.width) },
    { property: 'og:image:height', content: String(SHARE_IMAGE.height) },
    { property: 'og:image:alt', content: SHARE_IMAGE.alt },
    { name: 'twitter:card', content: 'summary_large_image' },
    { name: 'twitter:image:alt', content: SHARE_IMAGE.alt },
    { name: 'robots', content: 'noindex' },
  ];
}

/** Where a saved file can be opened: this player, or the public one from an insecure address or one with an unusual name.
 *  A browser keeps characters such as `$` and `'` in a host name, and this goes into a line a person pastes. */
export function openHere(origin: string): string {
  return /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(origin) ? `${origin}/` : 'https://viewer.gource.online/';
}

/** The line that plays a project on this computer, or null when the build has no version: never guess one. */
export function npxCommand(windows: boolean, version: string = CLI_VERSION): string | null {
  return version ? watchLines(version)[windows ? 'windows' : 'unix'] : null;
}
