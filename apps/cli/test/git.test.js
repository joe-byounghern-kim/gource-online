// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { CommitCounter, GitError, LOG_ARGS, PRETTY_AI, findRepository, readHistory } from '../src/git.js';
import { git, makeRepo, tempDir } from './helpers.js';

test('the log format is the protocol\'s (PRETTY_AI in packages/protocol/src/git-log.ts)', () => {
  const src = readFileSync(new URL('../../../packages/protocol/src/git-log.ts', import.meta.url), 'utf8');
  const pretty = /export const PRETTY_AI =\s*'([^']+)';/.exec(src)?.[1];
  assert.equal(PRETTY_AI, pretty);
  assert.ok(LOG_ARGS.includes(PRETTY_AI));
  for (const flag of ['--reverse', '--raw', '--encoding=UTF-8', '--no-renames', '--no-show-signature']) {
    assert.ok(LOG_ARGS.includes(flag), flag);
  }
  assert.deepEqual(LOG_ARGS.slice(0, 3), ['-c', 'core.quotepath=off', 'log']);
});

test('the repository is found from any folder inside it', () => {
  const repo = makeRepo('my-project');
  const sub = join(repo, 'src');
  for (const cwd of [repo, sub]) {
    const found = findRepository(cwd);
    assert.equal(found.name, 'my-project');
    assert.equal(found.root, git(repo, ['rev-parse', '--show-toplevel']).trim());
  }
});

test('a folder outside any repository is refused', () => {
  const dir = tempDir();
  assert.throws(() => findRepository(dir), (err) => err instanceof GitError && err.code === 'not_a_repo');
});

test('the history holds headers, the AI line and raw changes', async () => {
  const repo = makeRepo();
  const seen = [];
  const history = await readHistory(repo, (commits, bytes) => seen.push([commits, bytes]));
  assert.equal(history.commits, 2);
  const text = Buffer.concat(history.chunks).toString('utf8');
  assert.equal(history.bytes, Buffer.byteLength(text));
  assert.ok(text.startsWith('user:Jane Doe\n1700000000\nm1:Jane Doe\x1fjane@example.com\x1f'), text);
  assert.ok(text.includes('Co-authored-by: Claude <noreply@anthropic.com>\x1eAdd main'));
  assert.match(text, /:000000 100644 0+ [0-9a-f]+ A\tsrc\/main\.c\n/);
  assert.match(text, /\nuser:Jane Doe\n1700000100\n/);
  assert.match(text, / D\tREADME/);
  assert.ok(seen.length > 0);
  assert.equal(history.earliest, 1700000000);
  assert.equal(history.latest, 1700000100);
});

test('a repository without commits is reported as such', async () => {
  const dir = join(tempDir(), 'empty');
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  await assert.rejects(readHistory(dir), (err) => err instanceof GitError && err.code === 'no_commits');
});

test('commit headers are counted across any chunk boundary', () => {
  const text = Buffer.from('user:a\n1\n:x A\tuser:file\n\nuser:b\n2\nm1:user:\n\nxuser:c\nuser:');
  for (let size = 1; size <= text.length; size++) {
    const counter = new CommitCounter();
    for (let i = 0; i < text.length; i += size) counter.push(text.subarray(i, i + size));
    assert.equal(counter.commits, 3, `chunk size ${size}`);
  }
});

test('the oldest and newest commit times are kept across any chunk boundary', () => {
  // Out of order on purpose (time travel), and a time line that is not a number is skipped.
  const text = Buffer.from('user:a\n1700000100\nm1:x\n:x A\tf\n\nuser:b\n1600000000\n\nuser:c\n17x\n\nuser:d\n1800000000\n12\n');
  for (let size = 1; size <= text.length; size++) {
    const counter = new CommitCounter();
    for (let i = 0; i < text.length; i += size) counter.push(text.subarray(i, i + size));
    assert.equal(counter.commits, 4, `chunk size ${size}`);
    assert.equal(counter.earliest, 1600000000, `chunk size ${size}`);
    assert.equal(counter.latest, 1800000000, `chunk size ${size}`);
  }
  const none = new CommitCounter();
  none.push(Buffer.from('user:a'));
  assert.deepEqual([none.commits, none.earliest, none.latest], [1, null, null]);
});

/**
 * Runs `body` with a stand-in for git first on the PATH: for the log it prints one commit, then runs `then`.
 * @param {string} then  shell code
 * @param {() => Promise<void>} body
 */
async function withFakeGit(then, body) {
  const bin = tempDir();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in\n  *rev-parse*) pwd ;;\n  *) printf 'user:Jane Doe\\n1700000000\\nm1:\\n\\n'; ${then} ;;\nesac\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await body();
  } finally {
    process.env.PATH = path;
  }
}

test('a read that is stopped ends git at once, and says it was stopped', { skip: process.platform === 'win32' }, async () => {
  await withFakeGit('exec sleep 30', async () => {
    const stop = new AbortController();
    const started = Date.now();
    const read = readHistory(tempDir(), () => stop.abort(), stop.signal);
    // Its own stop names no signal: this process heard none.
    await assert.rejects(read, (err) => err instanceof GitError && err.code === 'stopped' && err.signal === null);
    assert.ok(Date.now() - started < 5000, 'git was waited for');
  });
});

test('git ended by Ctrl+C is a stop; git ended by any other signal failed, and says which', { skip: process.platform === 'win32' }, async () => {
  for (const [signal, code] of /** @type {const} */ ([['INT', 'stopped'], ['TERM', 'stopped'], ['HUP', 'stopped'], ['KILL', 'git_failed'], ['SEGV', 'git_failed']])) {
    await withFakeGit(`kill -${signal} $$`, async () => {
      await assert.rejects(readHistory(tempDir()), (err) => {
        assert.ok(err instanceof GitError, signal);
        assert.equal(err.code, code, signal);
        assert.equal(err.signal, code === 'stopped' ? `SIG${signal}` : null, signal);
        if (code === 'git_failed') assert.match(err.message, new RegExp(`^git log ended on SIG${signal} before it had read the history\\.\\n`), signal);
        return true;
      });
    });
  }
});

test('finding the repository stopped by Ctrl+C is a stop, not a folder outside a repository', { skip: process.platform === 'win32' }, async () => {
  const bin = tempDir();
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nkill -INT $$\n');
  chmodSync(join(bin, 'git'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.throws(() => findRepository(tempDir()), (err) => err instanceof GitError && err.code === 'stopped' && err.signal === 'SIGINT');
  } finally {
    process.env.PATH = path;
  }
});
