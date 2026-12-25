// SPDX-License-Identifier: GPL-3.0-or-later

import { expect, test } from '@playwright/test';

import { buildSourceRef, CLI_VERSION, hostedSite, hostedSiteUrl, linkPreview, npxCommand, openHere, PUBLIC_REPO_URL, REPO_URL, SHARE_IMAGE, SOURCE_REF, sourceUrl } from '../../src/build-info';

const PUBLIC = 'https://github.com/joe-byounghern-kim/gource-online';

test('without a build, the public repository\'s front page', () => {
  expect(PUBLIC_REPO_URL).toBe(PUBLIC);
  expect(SOURCE_REF).toBe('');
  expect(REPO_URL).toBe(PUBLIC);
  expect(sourceUrl()).toBe(PUBLIC);
});

test('a release links the tree of its tag in the public repository', () => {
  expect(sourceUrl('v0.2.0-beta.2', PUBLIC)).toBe(`${PUBLIC}/tree/v0.2.0-beta.2`);
  expect(sourceUrl('v1.0.0', PUBLIC)).toBe(`${PUBLIC}/tree/v1.0.0`);
});

test('the public repository never gets a branch or a commit, which may exist only in a private repository', () => {
  for (const ref of ['web-mvp', 'main', 'agent/ux-player-start', '8943d96', 'v0.2.0-beta.2-3-g8943d96x/y', 'release-1']) {
    expect(sourceUrl(ref, PUBLIC), ref).toBe(PUBLIC);
  }
});

test('another repository (a self-hosted fork) links the ref it names, encoded', () => {
  expect(sourceUrl('v0.2.0-beta.1', 'https://github.com/o/r')).toBe('https://github.com/o/r/tree/v0.2.0-beta.1');
  expect(sourceUrl('feat/x y', 'https://github.com/o/r')).toBe('https://github.com/o/r/tree/feat/x%20y');
  expect(sourceUrl('', 'https://github.com/o/r')).toBe('https://github.com/o/r');
});

test('an empty repository URL means no source link yet', () => {
  expect(sourceUrl('v1.0.0', '')).toBeNull();
});

test('the build\'s ref: the one given, else the commit\'s release tag, else none', () => {
  const fail = () => {
    throw new Error('no tag');
  };
  expect(buildSourceRef('v0.2.0-beta.2', fail)).toBe('v0.2.0-beta.2');
  expect(buildSourceRef(undefined, () => 'v0.2.0-beta.2\n')).toBe('v0.2.0-beta.2');
  // release.yml passes an empty ref on a dry run: the commit decides, and an untagged commit links no ref.
  expect(buildSourceRef('', fail)).toBe('');
  expect(buildSourceRef(undefined, () => 'archive/rust-server\n')).toBe('');
  expect(buildSourceRef(undefined, () => '')).toBe('');
});

test('the hosted site: the gource.online origin the build lets hand over logs, else gource.online', () => {
  expect(hostedSiteUrl(['https://gource.online'])).toBe('https://gource.online');
  expect(hostedSiteUrl(['https://staging.gource.online'])).toBe('https://staging.gource.online');
  expect(hostedSiteUrl(['https://pages.example.org', 'https://staging.gource.online'])).toBe('https://staging.gource.online');
  // The CLI's copy has no senders; a self-hosted build's own pages are not the hosted site.
  expect(hostedSiteUrl([])).toBe('https://gource.online');
  expect(hostedSiteUrl(['https://pages.example.org'])).toBe('https://gource.online');
  expect(hostedSiteUrl(['https://gource.online.example.org', 'http://127.0.0.1:5173', 'http://staging.gource.online'])).toBe('https://gource.online');
});

test('a shared link previews by the page\'s own tags: the hosted site\'s name and picture only in a build for it', () => {
  const tag = (tags: ReturnType<typeof linkPreview>, key: string) => tags.find((t) => ('property' in t ? t.property : t.name) === key)?.content;
  // A self-hosted build and the CLI's copy: what the page is, and nobody else's picture or rules for search engines.
  for (const senders of [[], ['https://pages.example.org'], ['http://127.0.0.1:5173'], ['https://gource.online.example.org'], ['http://staging.gource.online']]) {
    const tags = linkPreview(senders);
    expect(hostedSite(senders)).toBeNull();
    expect(tags.map((t) => ('property' in t ? t.property : t.name))).toEqual(['og:type', 'og:title', 'og:description', 'twitter:card']);
    expect(tag(tags, 'og:type')).toBe('website');
    expect(tag(tags, 'og:title')).toBe('Watch a project\'s history grow');
    expect(tag(tags, 'og:description')).toContain('Gource player');
    expect(tag(tags, 'twitter:card')).toBe('summary');
  }
  // A build for the hosted site, production or staging: that site's picture, by its full address.
  for (const [senders, site] of [
    [['https://gource.online'], 'https://gource.online'],
    [['https://pages.example.org', 'https://staging.gource.online'], 'https://staging.gource.online'],
  ] as const) {
    const tags = linkPreview(senders);
    expect(hostedSite(senders)).toBe(site);
    expect(tag(tags, 'og:site_name')).toBe('Gource Online');
    expect(tag(tags, 'og:image')).toBe(`${site}/og.jpg`);
    expect(tag(tags, 'og:image:type')).toBe('image/jpeg');
    expect([tag(tags, 'og:image:width'), tag(tags, 'og:image:height')]).toEqual(['1200', '630']);
    expect(tag(tags, 'og:image:alt')).toBe(SHARE_IMAGE.alt);
    expect(tag(tags, 'twitter:card')).toBe('summary_large_image');
    expect(tag(tags, 'twitter:image:alt')).toBe(SHARE_IMAGE.alt);
    // One address for every recording: the site is the page to find.
    expect(tag(tags, 'robots')).toBe('noindex');
    expect(tag(tags, 'og:title')).toBe('Watch a project\'s history grow');
  }
  // The link shared is the address: no tag says another, and no tag appears twice.
  for (const senders of [[], ['https://gource.online']]) {
    const keys = linkPreview(senders).map((t) => ('property' in t ? t.property : t.name));
    expect(keys).not.toContain('og:url');
    expect(new Set(keys).size).toBe(keys.length);
  }
});

test('the npx command is pinned to the build\'s version, with no floating fallback', () => {
  expect(CLI_VERSION).toBe('');
  expect(npxCommand(false, '0.2.0-beta.2')).toContain('npx --ignore-scripts gource-online@0.2.0-beta.2 "$r"');
  expect(npxCommand(true, '0.2.0-beta.2')).toContain('npx.cmd --ignore-scripts gource-online@0.2.0-beta.2 $r');
  expect(npxCommand(false)).toBeNull();
});

test('the address in a pasted line is this player\'s own only when it is a plain https one', () => {
  expect(openHere('https://player.example')).toBe('https://player.example/');
  expect(openHere('https://player.example:8443')).toBe('https://player.example:8443/');
  const strange = ["https://a'$(id)'.example.com", 'https://a"b.example.com', 'https://a`id`.example.com'].map((url) => new URL(url).origin);
  for (const origin of [...strange, 'http://127.0.0.1:4390', 'null']) expect(openHere(origin)).toBe('https://viewer.gource.online/');
});
