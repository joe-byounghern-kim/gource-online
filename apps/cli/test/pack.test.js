// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { UsageError, parseOptions } from '../src/args.js';
import { main } from '../src/main.js';
import { PACK_ARGS, PACK_FORMAT, PackParser, UPLOAD_MAGIC, defaultLabel, header, needsNumber, readPack, uploadText, withoutTokens } from '../src/pack.js';
import { tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/gource-online.js', import.meta.url));

/**
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{ status: number, stdout: string, stderr: string }>}
 */
function run(args, cwd) {
  return new Promise((done) => {
    execFile(process.execPath, [BIN, ...args], { cwd }, (err, stdout, stderr) => {
      done({ status: err ? Number(err.code ?? 1) : 0, stdout, stderr });
    });
  });
}

/**
 * An empty repository in a new folder.
 * @param {string} name
 * @param {string} [parent]
 */
function repo(name, parent = tempDir()) {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env: isolated() });
  return dir;
}

function isolated() {
  return { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}

/**
 * Writes `files` and commits them all.
 * @param {string} dir
 * @param {{ name: string, email: string, time: number, message?: string, files?: Record<string, string | null> }} c
 *   a null file content deletes the file
 */
function commit(dir, { name, email, time, message = 'change', files = {} }) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      execFileSync('git', ['rm', '-q', '--', path], { cwd: dir, env: isolated() });
    } else {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  }
  execFileSync('git', ['add', '-A'], { cwd: dir, env: isolated() });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-F', '-'], {
    cwd: dir,
    input: message,
    env: {
      ...isolated(),
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
      GIT_AUTHOR_DATE: `@${time} +0000`,
      GIT_COMMITTER_DATE: `@${time} +0000`,
    },
  });
}

/**
 * The file `pack` writes, as text.
 * @param {string[]} repos
 * @param {{ labels?: string[], anonymize?: boolean }} [options]
 */
async function pack(repos, { labels = [], anonymize = false } = {}) {
  const cwd = tempDir();
  const args = ['pack', ...repos, '--output', 'upload.log', ...labels.flatMap((l) => ['--label', l]), ...(anonymize ? ['--anonymize'] : [])];
  const res = await run(args, cwd);
  assert.equal(res.status, 0, res.stderr);
  return { text: readFileSync(join(cwd, 'upload.log'), 'utf8'), stdout: res.stdout, file: join(cwd, 'upload.log') };
}

/** A change line: four fields, or six with only an `ai=` field. */
const LINE = /^([1-9][0-9]*)\|([^|\n]+)\|([AMD])\|(\/[A-Za-z0-9._-]{1,64}\/[^|\n]+)(?:\|\|(ai=[^|\n]+))?$/;

/** @param {string} text */
function parse(text) {
  const [first, ...rest] = text.split('\n');
  assert.equal(rest.pop(), '', 'the file ends with a newline');
  const lines = rest.map((line) => {
    const m = LINE.exec(line);
    assert.ok(m, `not a change line: ${JSON.stringify(line)}`);
    return { time: Number(m[1]), author: m[2], action: m[3], path: m[4], ai: m[5] ?? '' };
  });
  return { header: first, lines };
}

const ALL_TRAILERS = 'Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>\nSigned-off-by: Secret Person <signoff@corp.example>\nReviewed-by: Rev <rev@corp.example>';

test('the git command asks for no subject, body, hash or file contents', () => {
  for (const field of ['%s', '%b', '%B', '%H', '%h', '%T', '%t', '%P', '%p', '%N', '%d', '%D', '%f', '%G']) {
    assert.ok(!PACK_FORMAT.includes(field), field);
  }
  assert.ok(PACK_ARGS.includes('-z'));
  assert.ok(PACK_ARGS.includes('--raw'));
  for (const arg of PACK_ARGS) assert.doesNotMatch(arg, /^(-p|--patch|--stat|--numstat|-u|--unified|--name-status|--full-index)/);
  assert.deepEqual(PACK_ARGS.slice(0, 3), ['-c', 'core.quotepath=off', 'log']);
});

test('fuzz: no emails, subjects, trailers or hashes reach the file, and every line keeps the format', async () => {
  const names = [
    'Jane Doe', 'jane@example.com', 'Mallory <m@x.io>', 'pipe|name', '100%', 'tab\there', 'bell\x07', 'evil\u202eesrever',
    'self', 'SELF', ' self ', 'contributor-abc', 'unknown-commit-author-1', 'Author-7', 'a/b', 'ghp_abcdefghijklmnopqrstuvwxyz',
    '名前', 'Zoë', 'O\'Brien', 'Cursor Agent', 'x;y=z', '#gource-online-upload', 'back\\slash', 'nbsp\u00a0',
    'n'.repeat(129), '😀'.repeat(64), '😀'.repeat(65), '\ufeffBom', 'Bom',
  ];
  const paths = [
    'src/a.js', 'pipe|in|path.txt', 'back\\slash', 'new\nline', 'tab\tname', 'üñí/cødé.txt', 'logo@2x.png', 'deep/a/b/c/d.e',
    ' spaced ', '-dash', 'ghp_abcdefghijklmnopqrstuvwxyz.txt', 'm1:thing', 'user:file', ':colon', 'quote"s',
  ];
  const secrets = [];
  let seed = 7;
  const rand = (/** @type {number} */ n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor(seed / 65536) % n;
  };
  const dirs = [repo('one'), repo('two')];
  for (let i = 0; i < 40; i++) {
    const dir = dirs[i < 2 ? i : rand(2)];
    const email = rand(5) === 0 ? 'cursoragent@cursor.com' : `secret-${i}@corp.example`;
    const subject = `SUBJECT-${i}-do-not-ship`;
    secrets.push(email.startsWith('secret') ? email : `secret-${i}`, subject);
    /** @type {Record<string, string | null>} */
    const files = {};
    for (let k = 0; k <= rand(3); k++) files[paths[rand(paths.length)]] = `content-${i}-${k}\n`;
    commit(dir, {
      name: names[rand(names.length)],
      email,
      time: 1700000000 + rand(1000),
      message: `${subject}\n\nBody text ${i}\n\n${rand(2) ? ALL_TRAILERS : 'Made-with: Cursor'}`,
      files,
    });
  }
  const { text } = await pack(dirs, { labels: ['one', 'two'] });
  const { header: first, lines } = parse(text);
  assert.match(first, /^#gource-online-upload v1 one=\d+ two=\d+$/);
  for (const secret of secrets) assert.ok(!text.includes(secret), secret);
  for (const word of ['corp.example', 'Body text', 'Signed-off-by', 'Reviewed-by', 'Secret Person', 'content-']) {
    assert.ok(!text.includes(word), word);
  }
  // No commit, tree or blob hash, whole or abbreviated.
  for (const dir of dirs) {
    const objects = execFileSync('git', ['rev-list', '--objects', '--all'], { cwd: dir, encoding: 'utf8' })
      .split('\n')
      .map((l) => l.split(' ')[0])
      .filter(Boolean);
    for (const id of objects) assert.ok(!text.includes(id.slice(0, 7)), id);
  }
  // The author rule: what is written is a safe name or author-<n>.
  for (const { author, path, ai } of lines) {
    assert.ok(/^author-[1-9][0-9]*$/.test(author) || !needsNumber(author), author);
    assert.doesNotMatch(author, /[@|%/\\\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    assert.ok(author.length <= 128 && author === author.trim(), author);
    assert.doesNotMatch(path, /[|\\\u0000-\u001f]|ghp_/);
    assert.match(path, /^\/(one|two)\//);
    assert.ok(ai === '' || /^ai=(?:au|co):[a-z0-9-]+(?::[A-Za-z0-9 ._/%-]+)?(?:,(?:au|co):[a-z0-9-]+(?::[A-Za-z0-9 ._/%-]+)?)*$/.test(ai), ai);
  }
  // @ only inside paths.
  assert.ok(!text.split('\n').some((line) => line.split('|').some((f, i) => i !== 3 && f.includes('@'))));
  assert.ok(lines.some((l) => l.ai.includes('co:claude:Claude Opus 5.5')), 'AI marks kept');
  assert.ok(lines.some((l) => l.path === '/one/logo@2x.png' || l.path === '/two/logo@2x.png'), '@ stays in paths');
});

test('renamed authors are numbered per file, in order of first appearance', async () => {
  const a = repo('a');
  const b = repo('b');
  commit(a, { name: 'jane@example.com', email: 'j@x.io', time: 100, files: { x: '1' } });
  commit(b, { name: 'Ann', email: 'ann@x.io', time: 150, files: { y: '1' } });
  commit(b, { name: 'self', email: 's@x.io', time: 200, files: { y: '2' } });
  commit(a, { name: 'jane@example.com', email: 'j@x.io', time: 300, files: { x: '2' } });
  commit(a, { name: 'author-1', email: 'z@x.io', time: 400, files: { x: '3' } });
  const plain = await pack([a, b]);
  assert.deepEqual(parse(plain.text).lines.map((l) => l.author), ['author-1', 'Ann', 'author-2', 'author-1', 'author-3']);
  assert.match(plain.stdout, /Authors: 4 authors, 3 written as author-<n>/);
  const anon = await pack([a, b], { anonymize: true });
  assert.deepEqual(parse(anon.text).lines.map((l) => l.author), ['author-1', 'author-2', 'author-3', 'author-1', 'author-4']);
  assert.match(anon.stdout, /Authors: 4 authors, all written as author-<n>/);
  assert.ok(!anon.text.includes('Ann'));
});

test('the author rule', () => {
  for (const name of ['x'.repeat(128), 'Jane Doe', 'Zoë', '名前', 'selfish', 'contributor', 'author', 'O\'Brien', 'x;y=z', 'Cursor Agent']) {
    assert.equal(needsNumber(name), false, name);
  }
  for (const name of [
    '', ' ', 'x'.repeat(129), 'a@b', 'a|b', '50%', 'a/b', 'a\\b', ' lead', 'trail ', 'nbsp\u00a0', '\u3000ideo', 'tab\t', 'del\x7f', 'c1\u0085', 'bidi\u202e', 'iso\u2066', 'alm\u061c',
    'self', 'Self', ' self', 'contributor-1', 'Unknown-x', 'author-', 'AUTHOR-12', 'ghp_x', 'github_pat_x',
  ]) {
    assert.equal(needsNumber(name), true, JSON.stringify(name));
  }
});

test('AI marks stay on the first line of their commit', async () => {
  const dir = repo('ai');
  commit(dir, {
    name: 'Jane',
    email: 'jane@x.io',
    time: 100,
    message: 'feat\n\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>\nCo-authored-by: Codex <noreply@openai.com>',
    files: { 'a.js': '1', 'b.js': '1' },
  });
  commit(dir, { name: 'Cursor Agent', email: 'cursoragent@cursor.com', time: 200, files: { 'a.js': '2' } });
  commit(dir, { name: 'Bob', email: 'bob@x.io', time: 300, message: 'x\n\nMade-with: Cursor', files: { 'b.js': null } });
  commit(dir, { name: 'Bob', email: 'bob@x.io', time: 400, files: { 'a.js': '3' } });
  const { text } = await pack([dir]);
  assert.equal(
    text,
    '#gource-online-upload v1 ai=5\n' +
      '100|Jane|A|/ai/a.js||ai=co:claude:Claude Opus 5.5,co:codex\n' +
      '100|Jane|A|/ai/b.js\n' +
      '200|Cursor Agent|M|/ai/a.js||ai=au:cursor\n' +
      '300|Bob|D|/ai/b.js||ai=co:cursor\n' +
      '400|Bob|M|/ai/a.js\n',
  );
});

test('lines from several repositories are in time order; a tie goes to the repository given first', async () => {
  const a = repo('alpha');
  const b = repo('beta');
  const c = repo('gamma');
  commit(a, { name: 'A', email: 'a@x.io', time: 100, files: { '1': '1', '2': '1' } });
  commit(b, { name: 'B', email: 'b@x.io', time: 50, files: { '1': '1' } });
  commit(c, { name: 'C', email: 'c@x.io', time: 100, files: { '1': '1' } });
  commit(b, { name: 'B', email: 'b@x.io', time: 100, files: { '2': '1', '3': '1' } });
  commit(a, { name: 'A', email: 'a@x.io', time: 300, files: { '1': '2' } });
  commit(c, { name: 'C', email: 'c@x.io', time: 200, files: { '1': '2' } });
  // A merge and an empty commit add no lines.
  commit(c, { name: 'C', email: 'c@x.io', time: 250 });
  const { text } = await pack([c, a, b]);
  const { header: first, lines } = parse(text);
  assert.equal(first, '#gource-online-upload v1 gamma=2 alpha=3 beta=3');
  assert.deepEqual(
    lines.map((l) => `${l.time} ${l.path}`),
    ['50 /beta/1', '100 /gamma/1', '100 /alpha/1', '100 /alpha/2', '100 /beta/2', '100 /beta/3', '200 /gamma/1', '300 /alpha/1'],
  );
});

test('merges, renames and odd paths', async () => {
  const dir = repo('m');
  commit(dir, { name: 'A', email: 'a@x.io', time: 100, files: { 'old.txt': 'x', 'pipe|name': 'p', 'new\nline': 'n' } });
  execFileSync('git', ['checkout', '-q', '-b', 'side'], { cwd: dir });
  commit(dir, { name: 'A', email: 'a@x.io', time: 200, files: { 'side.txt': 's' } });
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir });
  execFileSync('git', ['mv', 'old.txt', 'renamed.txt'], { cwd: dir });
  commit(dir, { name: 'A', email: 'a@x.io', time: 300 });
  execFileSync('git', ['-c', 'user.name=M', '-c', 'user.email=m@x.io', '-c', 'commit.gpgsign=false', 'merge', '-q', '--no-ff', 'side', '-m', 'merge'], {
    cwd: dir,
    env: { ...isolated(), GIT_AUTHOR_DATE: '@400 +0000', GIT_COMMITTER_DATE: '@400 +0000' },
  });
  commit(dir, { name: 'A', email: 'a@x.io', time: 500, files: { 'side.txt': 't' } });
  const { lines } = parse((await pack([dir])).text);
  assert.deepEqual(
    lines.map((l) => `${l.time} ${l.action} ${l.path}`),
    ['100 A /m/new_line', '100 A /m/old.txt', '100 A /m/pipe_name', '200 A /m/side.txt', '300 D /m/old.txt', '300 A /m/renamed.txt', '500 M /m/side.txt'],
  );
});

test('the parser reads the same commits whatever the chunk boundaries', async () => {
  const dir = repo('chunks');
  commit(dir, { name: 'Zoë', email: 'z@x.io', time: 100, message: 'x\n\nCo-authored-by: Claude <noreply@anthropic.com>', files: { 'ü.txt': '1', 'b': '1' } });
  commit(dir, { name: 'Bob', email: 'b@x.io', time: 200, files: { 'ü.txt': null } });
  const whole = await readPack(dir, 'chunks');
  const bytes = execFileSync('git', ['-C', dir, ...PACK_ARGS], { env: isolated() });
  for (const size of [1, 2, 3, 7, 64]) {
    const parser = new PackParser('chunks');
    for (let i = 0; i < bytes.length; i += size) parser.push(bytes.subarray(i, i + size));
    parser.finish();
    assert.deepEqual(parser.commits, whole.commits, `chunks of ${size}`);
  }
  assert.deepEqual(whole.commits, [
    { time: 100, name: 'Zoë', ai: 'ai=co:claude', files: ['A/chunks/b', 'A/chunks/ü.txt'] },
    { time: 200, name: 'Bob', ai: '', files: ['D/chunks/ü.txt'] },
  ]);
  assert.equal(whole.headers, 2);
});

test('the parser refuses output it does not know instead of guessing', () => {
  for (const input of ['garbage\0', ':100644 100644 a b M\0x\0', 'user:a\n1\n\0', 'user:a\n1\na\nb\nc\nd\n\n:bad\0x\0']) {
    const parser = new PackParser('x');
    assert.throws(() => {
      parser.push(Buffer.from(input));
      parser.finish();
    }, /could not be packed/, JSON.stringify(input));
  }
});

test('labels: one path segment without ":", unique, the folder name by default', async () => {
  assert.equal(defaultLabel('/home/you/my-app'), 'my-app');
  assert.equal(defaultLabel('/home/you/my app (old)'), 'my-app-old');
  assert.equal(defaultLabel('/home/you/owner:repo'), 'owner-repo');
  assert.equal(defaultLabel(`/home/you/${'x'.repeat(80)}`), 'x'.repeat(64));
  assert.equal(defaultLabel('/home/you/日本'), 'project');
  assert.equal(defaultLabel('/home/you/..'), 'project');
  assert.equal(header([{ label: 'a', lines: 2 }, { label: 'b.c', lines: 0 }]), `${UPLOAD_MAGIC} v1 a=2 b.c=0`);

  for (const label of ['a:b', 'owner:repo', 'a/b', '.', '..', '', ' ', 'x'.repeat(65), 'a b', 'ü', 'a|b', 'a=b', 'ghp_abc']) {
    assert.throws(() => parseOptions(['pack', 'r', '--output', 'f', '--label', label]), UsageError, JSON.stringify(label));
  }
  for (const label of ['a', 'A.b_c-1', '.hidden', 'x'.repeat(64), '...']) {
    assert.deepEqual(parseOptions(['pack', 'r', '--output', 'f', '--label', label]).labels, [label]);
  }

  const parent = tempDir();
  const one = repo('app', join(parent, 'x'));
  const two = repo('app', join(parent, 'y'));
  const weird = repo('日本', parent);
  for (const dir of [one, two, weird]) commit(dir, { name: 'A', email: 'a@x.io', time: 1, files: { f: '1' } });
  const clash = await run(['pack', one, two, '--output', 'f'], tempDir());
  assert.equal(clash.status, 2);
  assert.match(clash.stderr, /would both be labelled app\.\nGive each a different --label/);
  const caseClash = await run(['pack', one, two, '--output', 'f', '--label', 'App', '--label', 'app'], tempDir());
  assert.equal(caseClash.status, 2);
  const twice = await run(['pack', one, join(one, '.'), '--output', 'f', '--label', 'a', '--label', 'b'], tempDir());
  assert.equal(twice.status, 2);
  assert.match(twice.stderr, /is listed twice/);
  const unnamed = tempDir();
  assert.equal((await run(['pack', weird, '--output', 'f'], unnamed)).status, 0);
  assert.equal(parse(readFileSync(join(unnamed, 'f'), 'utf8')).header, '#gource-online-upload v1 project=1');
  const named = await pack([one, two, weird], { labels: ['app', 'app-2', 'nihon'] });
  assert.equal(parse(named.text).header, '#gource-online-upload v1 app=1 app-2=1 nihon=1');
  for (const line of named.text.split('\n')) assert.ok(!line.split('|')[3]?.slice(0, 66).includes(':'), line);
});

test('pack options', () => {
  assert.deepEqual(parseOptions(['pack', 'a', 'b', '--output', 'up.log', '--label', 'x', '--label', 'y', '--anonymize']), {
    action: 'pack', port: 0, open: false, output: 'up.log', repositories: ['a', 'b'], labels: ['x', 'y'], anonymize: true,
  });
  assert.deepEqual(parseOptions(['pack']), { action: 'pack', port: 0, open: false, output: null, repositories: [], labels: [], anonymize: false });
  assert.equal(parseOptions(['pack', ...Array(50).fill('r'), '--output', 'f']).repositories?.length, 50);
  for (const argv of [
    ['pack', 'r', '--output', ''],
    ['pack', ...Array(51).fill('r'), '--output', 'f'],
    ['pack', 'r', '--output', 'f', '--port', '80'],
    ['pack', 'r', '--output', 'f', '--no-open'],
    ['pack', 'a', 'b', '--output', 'f', '--label', 'x'],
    ['pack', '', '--output', 'f'],
    ['r', '--label', 'x'],
    ['r', '--anonymize'],
    ['pack', 'r', '--force'],
    ['r', '--force'],
  ]) {
    assert.throws(() => parseOptions(argv), UsageError, argv.join(' '));
  }
  assert.equal(parseOptions(['./pack']).repository, './pack');
});

test('pack prints what it wrote and that nothing is uploaded', async () => {
  const dir = repo('printed');
  commit(dir, { name: 'A', email: 'a@x.io', time: 100, files: { 'a': '1', 'ghp_abcdefghijklmnopqrstu': 'x' } });
  const { stdout, file, text } = await pack([dir]);
  assert.match(stdout, /Your history stays on this computer\./);
  assert.match(stdout, /\nReading the history of .*printed\n  1 commit, 1 line under \/printed\/\n/);
  assert.match(stdout, /\nPacked 1 repository\n  \d+ B, 1 line\n  Labels: printed \(1 line\)\n/);
  assert.match(stdout, /Left out: 1 file change whose path the file cannot carry/);
  // The path and the address are each alone on their line.
  assert.match(stdout, /\nSaved to:\n\/?[^\n]*upload\.log\n/);
  assert.match(stdout, /Nothing is uploaded\. .*\nhttps:\/\/viewer\.gource\.online\/\n$/);
  assert.equal(statSync(file).size, Buffer.byteLength(text));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a repository without commits, or a folder outside one, fails as watching does', async () => {
  const empty = repo('empty');
  const res = await run(['pack', empty, '--output', 'f'], tempDir());
  assert.equal(res.status, 1);
  assert.match(res.stderr, /has no commits yet/);
  const outside = await run(['pack', tempDir(), '--output', 'f'], tempDir());
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /is not inside a git repository/);
});

test('uploadText counts what it wrote', () => {
  const written = { bytes: 0, lines: 0, authors: 0, renamed: 0 };
  const text = [...uploadText([{ label: 'r', root: '/r', lines: 1, headers: 1, omitted: 0, commits: [{ time: 5, name: 'a@b', ai: '', files: ['A/r/x'] }] }], {}, written)].join('');
  assert.equal(text, '#gource-online-upload v1 r=1\n5|author-1|A|/r/x\n');
  assert.deepEqual(written, { bytes: Buffer.byteLength(text), lines: 1, authors: 1, renamed: 1 });
});

test('with nothing but its name, pack takes the project it is in and saves it to Downloads under its name', async () => {
  const dir = repo('atlas');
  commit(dir, { name: 'A', email: 'a@x.io', time: 1, files: { 'src/f': '1' } });
  const home = tempDir();
  const out = { text: '', write: (/** @type {string} */ s) => (out.text += s) };
  const go = (/** @type {string[]} */ ...args) => main(['pack', ...args], { cwd: join(dir, 'src'), env: {}, out, err: out, platform: 'darwin', home, stopped: () => /** @type {any} */ (new Promise(() => {})) });
  assert.equal(await go(), 0, out.text);
  assert.equal(await go(), 0, out.text);
  const other = repo('other');
  commit(other, { name: 'A', email: 'a@x.io', time: 1, files: { f: '1' } });
  assert.equal(await go(dir, other), 0, out.text);
  assert.deepEqual(readdirSync(join(home, 'Downloads')).sort(), ['atlas (2).upload.log', 'atlas and 1 more.upload.log', 'atlas.upload.log']);
  assert.match(readFileSync(join(home, 'Downloads', 'atlas.upload.log'), 'utf8'), /^#gource-online-upload v1 atlas=1\n1\|A\|A\|\/atlas\/src\/f\n$/);
  const file = join(home, 'Downloads', 'atlas.upload.log');
  assert.ok(out.text.includes(`\nSaved to:\n${file}\n\nSee it in its folder:\nopen -R '${file}'\n\nNothing is uploaded. To watch it, open the file here:\nhttps://viewer.gource.online/\n`), out.text);
});

test('of saves to one new name at the same time, one takes it whole and the others change nothing', async () => {
  const dir = repo('race');
  commit(dir, { name: 'A', email: 'a@x.io', time: 1, files: { f: '1' } });
  const cwd = tempDir();
  const file = join(cwd, 'one.log');
  const packs = ['a', 'b', 'c', 'd'].map((label) => {
    const out = { text: '', write: (/** @type {string} */ s) => (out.text += s) };
    return main(['pack', dir, '--label', label, '--output', file], { cwd, env: {}, out, err: out, stopped: () => /** @type {any} */ (new Promise(() => {})) }).then((code) => ({ code, label, text: out.text }));
  });
  const done = await Promise.all(packs);
  const won = done.filter((d) => d.code === 0);
  assert.equal(won.length, 1, JSON.stringify(done));
  assert.equal(readFileSync(file, 'utf8'), `#gource-online-upload v1 ${won[0].label}=1\n1|A|A|/${won[0].label}/f\n`);
  for (const lost of done.filter((d) => d.code !== 0)) assert.match(lost.text, /one\.log already exists\.\nChoose another name with --output, or add --force/);
  assert.deepEqual(readdirSync(cwd), ['one.log'], 'no partial file stays');
});

test('pack shows the file it placed in Finder, only for a person at a Mac', async () => {
  const dir = repo('shown');
  commit(dir, { name: 'A', email: 'a@x.io', time: 1, files: { f: '1' } });
  const home = tempDir();
  /** @type {string[]} */
  const seen = [];
  const go = (/** @type {object} */ io, /** @type {string[]} */ ...args) => main(['pack', ...args], { cwd: dir, env: {}, platform: 'darwin', home, stopped: () => /** @type {any} */ (new Promise(() => {})),
    out: { write: () => true, isTTY: true }, err: { write: () => true }, show: async (file) => Boolean(seen.push(file)), ...io });
  await go({});
  assert.deepEqual(seen, [join(home, 'Downloads', 'shown.upload.log')]);
  await go({ out: { write: () => true } });
  await go({ platform: 'linux' });
  await go({ env: { SSH_TTY: '/dev/ttys1' } });
  await go({}, '--output', join(home, 'mine.log'));
  assert.equal(seen.length, 1);
  // The opener must not come from any packed repository, not only the first.
  const other = repo('other');
  commit(other, { name: 'A', email: 'a@x.io', time: 1, files: { f: '1' } });
  /** @type {string[][]} */
  const roots = [];
  await go({ show: async (/** @type {string} */ _, /** @type {string} */ root, /** @type {string[]} */ others) => Boolean(roots.push([root, ...others])) }, dir, other);
  assert.deepEqual(roots.map((r) => r.map((p) => basename(p))), [['shown', 'other']]);
});

test('Ctrl+C while it reads stops it before any file is written', async () => {
  const dir = repo('stopped');
  commit(dir, { name: 'A', email: 'a@x.io', time: 1, files: { f: '1' } });
  const cwd = tempDir();
  const out = { text: '', write: (/** @type {string} */ s) => (out.text += s) };
  /** @type {string[]} */
  const ended = [];
  const status = await main(['pack', dir, '--output', 'upload.log'], {
    cwd,
    env: {},
    out,
    err: out,
    platform: 'linux',
    stopped: () => /** @type {any} */ (Promise.resolve('SIGINT')),
    interrupted: (signal) => ended.push(signal),
  });
  assert.equal(status, 130);
  assert.deepEqual(ended, ['SIGINT']);
  assert.throws(() => statSync(join(cwd, 'upload.log')), /ENOENT/);
});

test('review cases: token-shaped models, dot segments, line separators in names, replacing a file', async () => {
  const dir = repo('edge');
  commit(dir, {
    name: 'line\u2028sep',
    email: 'a@x.io',
    time: 100,
    message: 'x\n\nCo-authored-by: aider (ghp_abcdefABCDEF0123) <aider@aider.chat>\nCo-authored-by: aider (gpt-5.4) <aider@aider.chat>\nCo-authored-by: Claude (github_pat_x) <noreply@anthropic.com>',
    files: { ok: '1' },
  });
  // A tree with `.`, `..` and an empty-looking name cannot be checked out, but a local repository can hold one.
  const env = isolated();
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: 'z', env, encoding: 'utf8' }).trim();
  const inner = execFileSync('git', ['mktree'], { cwd: dir, input: `100644 blob ${blob}\tz\n`, env, encoding: 'utf8' }).trim();
  const top = execFileSync('git', ['mktree'], {
    cwd: dir,
    input: `100644 blob ${blob}\t..\n040000 tree ${inner}\t.\n100644 blob ${blob}\tok\n100644 blob ${blob}\tfine\n`,
    env,
    encoding: 'utf8',
  }).trim();
  const parent = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const made = execFileSync('git', ['commit-tree', top, '-p', parent, '-m', 'odd'], {
    cwd: dir,
    env: { ...env, GIT_AUTHOR_NAME: 'B', GIT_AUTHOR_EMAIL: 'b@x.io', GIT_COMMITTER_NAME: 'B', GIT_COMMITTER_EMAIL: 'b@x.io', GIT_AUTHOR_DATE: '@200 +0000', GIT_COMMITTER_DATE: '@200 +0000' },
    encoding: 'utf8',
  }).trim();
  execFileSync('git', ['update-ref', 'refs/heads/main', made], { cwd: dir });
  const cwd = tempDir();
  writeFileSync(join(cwd, 'upload.log'), 'old contents\n');
  const refused = await run(['pack', dir, '--output', 'upload.log'], cwd);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /upload\.log already exists\.\nChoose another name with --output, or add --force to replace it\./);
  assert.equal(readFileSync(join(cwd, 'upload.log'), 'utf8'), 'old contents\n');
  const res = await run(['pack', dir, '--output', 'upload.log', '--force'], cwd);
  assert.equal(res.status, 0, res.stderr);
  const { lines } = parse(readFileSync(join(cwd, 'upload.log'), 'utf8'));
  assert.deepEqual(
    lines.map((l) => `${l.time} ${l.author} ${l.action} ${l.path} ${l.ai}`),
    ['100 author-1 A /edge/ok ai=co:claude,co:aider:gpt-5.4', '200 B A /edge/fine ', '200 B M /edge/ok '],
  );
  assert.match(res.stdout, /Left out: 2 file changes/);
  assert.deepEqual(readdirSync(cwd), ['upload.log'], 'no partial file is left beside it');
});

test('models: token-shaped or outside the artifact rule are left out, and the credit kept', () => {
  /** @param {string | null} model */
  const co = (model, agent = 'aider') => /** @type {import('../src/ai.js').Credit} */ ({ kind: 'co', agent, model });
  assert.deepEqual(withoutTokens([co('gpt-5.4')]), [co('gpt-5.4')]);
  assert.deepEqual(withoutTokens([co('x'.repeat(64))]), [co('x'.repeat(64))]);
  for (const bad of ['ghp_abc', 'x'.repeat(65), 'a=b', 'a;b', 'a%b', 'a|b', 'ü', '']) {
    assert.deepEqual(withoutTokens([co(bad)]), [co(null)], JSON.stringify(bad));
  }
  // A dropped model beside the same agent with a kept one: only the kept one stays.
  assert.deepEqual(withoutTokens([co('a=b'), co('gpt-5.4'), co('ghp_x', 'claude')]), [co('gpt-5.4'), co(null, 'claude')]);
});

test('a leading U+FEFF is kept as read, not dropped as a byte order mark', async () => {
  const dir = repo('bom');
  commit(dir, { name: '\ufeffAnna', email: 'a@x.io', time: 100, files: { '\ufeffbomfile.txt': '1', '\ufeff': '1' } });
  commit(dir, { name: 'Anna', email: 'b@x.io', time: 200, files: { 'other': '1' } });
  commit(dir, { name: '\ufeffAnna', email: '\ufeffnoreply@anthropic.com', time: 300, files: { 'other': '2' } });
  const { lines } = parse((await pack([dir])).text);
  // JavaScript's trim set holds U+FEFF, so the name is numbered and not merged into `Anna`. The email does not name
  // an agent (Rust's trim keeps U+FEFF too), and paths keep it, a file named U+FEFF alone included.
  assert.deepEqual(lines.map((l) => `${l.author}|${l.path}|${l.ai}`), [
    'author-1|/bom/\ufeff|',
    'author-1|/bom/\ufeffbomfile.txt|',
    'Anna|/bom/other|',
    'author-1|/bom/other|',
  ]);
});

test('a file that cannot be written whole leaves nothing behind and fails', { skip: process.platform === 'win32' }, async () => {
  const dir = repo('big');
  /** @type {Record<string, string>} */
  const files = {};
  for (let i = 0; i < 60; i++) files[`folder-with-a-long-name/file-${i}-${'x'.repeat(40)}.txt`] = String(i);
  commit(dir, { name: 'A', email: 'a@x.io', time: 100, files });
  const cwd = tempDir();
  writeFileSync(join(cwd, 'upload.log'), 'good old file\n');
  // A file size limit of 512 bytes: the operating system refuses the rest of the write.
  const res = await new Promise((done) => {
    const env = { ...process.env, NODE: process.execPath, BIN, REPO: dir };
    execFile('sh', ['-c', 'ulimit -f 1 && exec "$NODE" "$BIN" pack "$REPO" --output upload.log --force'], { cwd, env }, (err, stdout, stderr) => {
      done({ status: err ? Number(err.code ?? 1) : 0, stdout, stderr });
    });
  });
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /could not write the upload file/);
  assert.equal(readFileSync(join(cwd, 'upload.log'), 'utf8'), 'good old file\n', 'the old file stays');
  assert.deepEqual(readdirSync(cwd), ['upload.log'], 'no partial file is left beside it');
});

test('repositories without any file change give no file', async () => {
  const dir = repo('empty-commits');
  commit(dir, { name: 'A', email: 'a@x.io', time: 100 });
  const cwd = tempDir();
  const res = await run(['pack', dir, '--output', 'upload.log'], cwd);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /There is nothing to pack: the repository has no file changes\.\nNo file was written\./);
  assert.deepEqual(readdirSync(cwd), []);
  // One empty repository beside one with changes is fine: its count is 0.
  const other = repo('has-changes');
  commit(other, { name: 'A', email: 'a@x.io', time: 100, files: { f: '1' } });
  assert.match((await pack([dir, other])).text, /^#gource-online-upload v1 empty-commits=0 has-changes=1\n/);
});

test('a refused label is named by its position, never printed back', () => {
  /** @type {[string, RegExp][]} */
  const cases = [['ghp_abcdefSECRET0123', /looks like a GitHub token/], ['SECRET:'.repeat(20), /is not allowed/]];
  for (const [label, reason] of cases) {
    try {
      parseOptions(['pack', 'a', 'b', '--output', 'f', '--label', 'ok', '--label', label]);
      assert.fail('accepted');
    } catch (err) {
      assert.ok(err instanceof UsageError);
      assert.match(err.message, /^The 2nd --label /);
      assert.match(err.message, reason);
      assert.ok(!err.message.includes('SECRET'), err.message);
    }
  }
});
