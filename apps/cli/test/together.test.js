// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// Watching several repositories as one, and a period of one or more.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

import { main } from '../src/main.js';
import { distinctLabels } from '../src/pack.js';
import { resolveTool } from '../src/tools.js';
import { fakeDist, git, makeRepo, tempDir } from './helpers.js';

const local = (/** @type {number} */ y, /** @type {number} */ m, /** @type {number} */ d, s = 0) => new Date(y, m - 1, d).getTime() / 1000 + s;

/**
 * A repository with one new file at each time.
 * @param {string} name
 * @param {number[]} times
 */
function repoAt(name, times) {
  const dir = join(tempDir(), name);
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  for (const [i, time] of times.entries()) {
    writeFileSync(join(dir, `f${i}`), `${i}\n`);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', `secret subject ${i}`], time);
  }
  return dir;
}

/**
 * Watches with `args` until the page's link is printed, reads the log as the page would, then stops it.
 * @param {string[]} args
 * @param {string} [cwd]
 */
async function watch(args, cwd = tempDir()) {
  const sink = () => {
    const s = { text: '', write: (/** @type {string} */ t) => (s.text += t) };
    return s;
  };
  const out = sink();
  const err = sink();
  /** @type {(signal: 'SIGINT') => void} */
  let stop = () => {};
  const stopped = /** @type {any} */ (new Promise((resolve) => (stop = resolve)));
  /** @type {{ url: string, roots: string[], log: string } | null} */
  let page = null;
  const status = await main(args, {
    cwd, env: {}, out, err, platform: 'linux', dist: fakeDist(), stopped: () => stopped,
    open: async (url, root, others = []) => {
      const src = new URLSearchParams(new URL(url).hash.slice(1)).get('src') ?? '';
      const res = await fetch(new URL(src, url));
      page = { url, roots: [root, ...others], log: await res.text() };
      setImmediate(() => stop('SIGINT'));
      return true;
    },
  });
  return { status, out: out.text, err: err.text, page: /** @type {{ url: string, roots: string[], log: string } | null} */ (page) };
}

test('several repositories play as one, each under its own folder, in time order', async () => {
  const web = repoAt('web', [1700000000, 1700000200]);
  const api = repoAt('api', [1700000100]);
  const { status, out, page } = await watch([web, api]);
  assert.equal(status, 0);
  assert.equal(page?.log, '#gource-online-upload v1 web=2 api=1\n1700000000|Jane Doe|A|/web/f0\n1700000100|Jane Doe|A|/api/f0\n1700000200|Jane Doe|A|/web/f1\n');
  const url = new URL(page.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.hash, /^#src=%2F[0-9a-f]{32}%2F/);
  assert.equal(new URLSearchParams(url.hash.slice(1)).get('title'), 'web and 1 more');
  assert.equal(page.roots.length, 2);
  assert.match(out, /  2 commits, 2 lines under \/web\/\n/);
  assert.match(out, /leaves out emails, subjects/);
  assert.doesNotMatch(out, /Only commits/);
});

test('repositories of the same name get numbered folders', async () => {
  const { status, out, page } = await watch([repoAt('api', [1700000000]), repoAt('api', [1700000100]), repoAt('API', [1700000200])]);
  assert.equal(status, 0);
  assert.match(page?.log ?? '', /^#gource-online-upload v1 api=1 api-2=1 API-3=1\n/);
  assert.match(out, /under \/api-2\/\n/);
  // A number never takes a name that another repository has by itself.
  assert.deepEqual(distinctLabels(['/a/api', '/b/api', '/c/api-2', '/d/日本', '/e/한국']), ['api', 'api-3', 'api-2', 'project', 'project-2']);
  const long = 'x'.repeat(64);
  assert.deepEqual(distinctLabels([`/a/${long}`, `/b/${long}`]), [long, `${'x'.repeat(62)}-2`]);
});

test('a period keeps its first and last second and nothing beside them, for one repository and for several', async () => {
  const start = local(2026, 1, 1);
  const end = local(2027, 1, 1);
  const times = [start - 1, start, end - 1, end];
  const args = ['--since', '2026-01-01', '--until', '2026-12-31'];
  const several = await watch([repoAt('a', times), repoAt('b', [start - 86400, start + 5]), ...args]);
  assert.equal(several.status, 0);
  assert.deepEqual(several.page?.log.trim().split('\n').slice(1), [`${start}|Jane Doe|A|/a/f1`, `${start + 5}|Jane Doe|A|/b/f1`, `${end - 1}|Jane Doe|A|/a/f2`]);
  assert.match(several.out, /Only commits from 2026-01-01 to 2026-12-31, in this computer's time zone \(.+\)\.\n/);

  const dir = repoAt('one', times);
  const one = await watch([...args, dir]);
  assert.equal(one.status, 0);
  assert.deepEqual(one.page?.log.match(/^\d+$/gm), [String(start), String(end - 1)]);
  assert.match(one.page?.log ?? '', /\tf1\n[^]*\tf2\n+$/);
  assert.match(one.out, /  2 commits, [^\n]*2026-01-01 to 2026-12-31\n/);
  // Without a period the log is all of git's output, as before.
  assert.equal((await watch([dir])).page?.log.match(/^user:/gm)?.length, 4);
});

test('a period also limits what --output saves', async () => {
  const dir = repoAt('one', [local(2025, 6, 1), local(2026, 6, 1)]);
  const cwd = tempDir();
  assert.equal((await watch(['--since', '2026-01-01', '--output', 'h.gitlog', dir], cwd)).status, 0);
  assert.equal(readFileSync(join(cwd, 'h.gitlog'), 'utf8').match(/^user:/gm)?.length, 1);
});

test('a newer commit behind an old clock is kept', async () => {
  const { page } = await watch(['--since', '2026-01-01', repoAt('skew', [local(2026, 2, 1), local(2001, 1, 1), local(2026, 3, 1)])]);
  assert.equal(page?.log.match(/^user:/gm)?.length, 2);
});

test('a repository with nothing in the period, or no commits, is named and left out', async () => {
  const now = repoAt('now', [local(2026, 6, 1)]);
  const old = repoAt('old', [local(2020, 6, 1)]);
  const empty = repoAt('empty', []);
  const some = await watch([old, now, empty, '--since', '2026-01-01']);
  assert.equal(some.status, 0);
  assert.match(some.page?.log ?? '', /^#gource-online-upload v1 now=1\n/);
  assert.equal(new URLSearchParams(new URL(some.page?.url ?? '').hash.slice(1)).get('title'), 'now');
  assert.match(some.out, /old\n  Left out: no file changes from 2026-01-01\n/);
  assert.match(some.out, /empty\n  Left out: no commits yet\n/);

  const none = await watch([old, empty, '--since', '2026-01-01']);
  assert.equal(none.status, 1);
  assert.equal(none.page, null);
  assert.match(none.err, /^gource-online: There are no file changes from 2026-01-01 \(.+\)\.\nChoose another --since or --until/);
  const one = await watch([old, '--since', '2026-01-01']);
  assert.equal(one.status, 1);
  assert.match(one.err, /^gource-online: There are no commits from 2026-01-01 \(/);
  assert.match((await watch([empty, '--since', '2026-01-01'])).err, /has no commits yet/);
});

test('one folder that cannot be read stops it before anything plays, and every such folder is named', async () => {
  const good = makeRepo('good');
  const outside = tempDir();
  const one = await watch([good, outside]);
  assert.equal(one.status, 1);
  assert.equal(one.page, null);
  assert.match(one.err, /is not inside a git repository/);
  assert.equal(one.out, '');
  const two = await watch([outside, good, join(outside, 'missing')]);
  assert.equal(two.status, 1);
  assert.match(two.err, /^gource-online: 2 of the 3 folders cannot be read:\n  .+ is not inside a git repository\.\n  .+missing is not an accessible directory\.\nCorrect or leave out these paths\.\n$/);
  const twice = await watch([good, join(good, 'src')]);
  assert.equal(twice.status, 2);
  assert.match(twice.err, /is listed twice/);
});

test('a history git cannot read stops it, and names the repository', async () => {
  const good = makeRepo('good');
  const broken = makeRepo('broken');
  // The oldest commit is gone: git reads HEAD, then fails.
  const old = git(broken, ['rev-list', '--max-parents=0', 'HEAD']).trim();
  const object = join(broken, '.git', 'objects', old.slice(0, 2), old.slice(2));
  chmodSync(object, 0o600);
  writeFileSync(object, 'not an object');
  const { status, err, page } = await watch([good, broken]);
  assert.equal(status, 1);
  assert.equal(page, null);
  assert.match(err, /broken could not be read, so nothing is played\.\ngit log failed/);
});

test('git and the browser are never taken from any of the repositories', { skip: process.platform === 'win32' }, () => {
  const [a, b] = [makeRepo('a'), makeRepo('b')];
  const bin = join(b, 'tools');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 71\n', { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = [bin, path].join(delimiter);
  try {
    const tool = resolveTool('git', a, [a, b, join(a, 'missing')]);
    assert.ok(tool && existsSync(tool.file));
    assert.ok(!tool.file.includes('tools') && !tool.env.PATH?.includes(bin));
  } finally {
    process.env.PATH = path;
  }
});
