// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SOURCE, USAGE } from '../src/args.js';
import { GitError } from '../src/git.js';
import { PLAYER_PAGE } from '../src/file.js';
import { HOSTED, main, privacyNotice, stopSignal, summary, version } from '../src/main.js';
import { fakeDist, git, makeRepo, tempDir } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/gource-online.js', import.meta.url));

/**
 * Runs the command in `cwd`.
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
 * Collects what main() prints.
 * @param {boolean} [isTTY]
 */
function collector(isTTY = false) {
  const sink = { text: '', isTTY, write: (/** @type {string} */ s) => (sink.text += s) };
  return sink;
}

/** Ctrl+C that never comes: main() listens from its start, and a test must not leave listeners on its own process. */
const never = () => /** @type {Promise<any>} */ (new Promise(() => {}));

const ANSI = /\x1b\[/;

/**
 * What a terminal shows after `text`: colours dropped, carriage returns and
 * erased lines applied.
 * @param {string} text
 * @returns {string[]} its lines
 */
function screen(text) {
  const lines = [''];
  let col = 0;
  const plain = text.replace(/\x1b\[[0-9;]*m/g, '');
  for (let i = 0; i < plain.length; i++) {
    const row = lines.length - 1;
    if (plain.startsWith('\x1b[2K', i)) {
      lines[row] = '';
      i += 3;
    } else if (plain[i] === '\r') {
      col = 0;
    } else if (plain[i] === '\n') {
      lines.push('');
      col = 0;
    } else {
      lines[row] = lines[row].slice(0, col).padEnd(col) + plain[i] + lines[row].slice(col + 1);
      col++;
    }
  }
  return lines;
}

test('--version and --help', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(version(), pkg.version);
  const v = await run(['--version'], tempDir());
  assert.equal(v.stdout.trim(), pkg.version);
  const h = await run(['--help'], tempDir());
  assert.equal(h.status, 0);
  assert.match(h.stdout, /Usage: gource-online/);
  assert.ok(h.stdout.includes(`Source (GPL-3.0-or-later):\n${SOURCE}\n`));
  for (const line of h.stdout.split('\n')) assert.ok(line.length <= 80, line);
});

test('usage mistakes exit with status 2', async () => {
  const res = await run(['my-folder', ''], tempDir());
  assert.equal(res.status, 2);
  assert.equal(
    res.stderr,
    'gource-online: A repository path is empty.\nLeave it out to watch the project you are in.\n' +
      'Run "gource-online --help" to see the options.\n',
  );
  const unknown = await run(['--frobnicate'], tempDir());
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^gource-online: Unknown option "--frobnicate"\.\n/);
});

test('outside a repository it says what to do', async () => {
  const res = await run([], tempDir());
  assert.equal(res.status, 1);
  assert.match(res.stderr, /^gource-online: \S+ is not inside a git repository\.\nGo to your project folder first, or pass its path\.\n$/);
  // Nothing else: no notice, no version line, and plain text when piped.
  assert.equal(res.stdout, '');
  assert.doesNotMatch(res.stderr, ANSI);
});

test('a repository without commits says what to do', async () => {
  const dir = join(tempDir(), 'empty');
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  const res = await run([], dir);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /^gource-online: This repository has no commits yet\.\nMake a first commit, then run this again\.\n$/);
});

test('--output reports that Git may read .mailmap while the log excludes source file contents', async () => {
  const repo = makeRepo();
  const cwd = tempDir();
  // This uncommitted alias changes %aN, while %an and %ae still identify the original author.
  writeFileSync(join(repo, '.mailmap'), 'Fixture Alias <jane@example.com>\n');
  const res = await run(['--output', 'history.gitlog', repo], cwd);
  assert.equal(res.status, 0, res.stderr);
  const log = readFileSync(join(cwd, 'history.gitlog'), 'utf8');
  assert.match(log, /^user:Fixture Alias\n/);
  assert.match(log, /m1:Jane Doe\x1fjane@example\.com/);
  assert.match(log, /src\/main\.c/);
  assert.doesNotMatch(log, /int main\(void\)/);
  assert.doesNotMatch(res.stdout, /never file contents/);
  assert.match(res.stdout, /Git reads commit metadata and may use configuration and \.mailmap/);
  assert.match(res.stdout, /The log excludes source file contents/);
});

test('--output writes the history next to where it ran', async () => {
  const repo = makeRepo();
  const res = await run(['--output', 'history.gitlog'], join(repo, 'src'));
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\n  2 commits, \d+ B, \d{4}-\d\d-\d\d( to \d{4}-\d\d-\d\d)?\n/);
  assert.ok(res.stdout.includes(privacyNotice(true).join('\n')), res.stdout);
  assert.match(res.stdout, /\nSaved the history to:\n\/.*history\.gitlog\n/);
  assert.doesNotMatch(res.stdout, ANSI);
  const text = readFileSync(join(repo, 'src', 'history.gitlog'), 'utf8');
  assert.ok(text.startsWith('user:Jane Doe\n1700000000\n'));
});

/**
 * Starts main() on a repository with a stand-in web app and returns what it
 * printed once the server is up, plus a function that stops it.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @param {boolean} [isTTY]
 * @param {NodeJS.Platform} [platform]
 */
async function serve(argv, env = {}, isTTY = false, platform = /** @type {NodeJS.Platform} */ ('linux')) {
  const repo = makeRepo('served');
  let ready = () => {};
  const up = new Promise((done) => {
    ready = () => done(undefined);
  });
  // It is up once the last line of its printout is written.
  const out = collector(isTTY);
  const write = out.write;
  out.write = (text) => {
    const all = write(text);
    if (text.includes(HOSTED)) ready();
    return all;
  };
  /** @type {string[]} */
  const opened = [];
  /** @type {() => void} */
  let stop = () => {};
  const stopped = new Promise((done) => {
    stop = () => done(undefined);
  });
  const status = main(argv, {
    cwd: repo,
    env,
    out,
    err: out,
    platform,
    dist: fakeDist(),
    open: async (url) => {
      opened.push(url);
      return true;
    },
    stopped: () => /** @type {Promise<any>} */ (stopped),
  });
  await Promise.race([up, status]);
  return { repo, out, opened, stop, status };
}

test('it serves the history and opens the browser on it', async () => {
  const { repo, out, opened, stop, status } = await serve([]);
  try {
    const url = /http:\/\/127\.0\.0\.1:\d+\/#src=\S+/.exec(out.text)?.[0];
    assert.ok(url, out.text);
    assert.deepEqual(opened, [url]);
    // Piped, it is plain text, and the whole of it reads as below.
    assert.doesNotMatch(out.text, ANSI);
    const expected = [
      `gource-online ${version()}`,
      '',
      ...privacyNotice(false),
      '',
      'Inspect the code:',
      SOURCE,
      '',
      `Reading the history of ${git(repo, ['rev-parse', '--show-toplevel']).trim()}`,
      `  ${summary({ commits: 2, bytes: Number(/2 commits, (\d+) B/.exec(out.text)?.[1]), earliest: 1700000000, latest: 1700000100 })}`,
      '',
      'Gource is running at:',
      '',
      `  ${url}`,
      '',
      'Opening it in your browser. Press Ctrl+C to stop.',
      '',
      'Public repositories and sign-in features:',
      'https://gource.online',
      '',
    ].join('\n');
    assert.equal(out.text, expected);
    // Everything but the folder and the link fits a plain 80-column terminal.
    for (const line of out.text.split('\n')) {
      if (!line.includes('#src=') && !line.startsWith('Reading the history of')) assert.ok(line.length <= 80, line);
    }
    const log = new URLSearchParams(new URL(url).hash.slice(1)).get('src') ?? '';
    const res = await fetch(new URL(log, url));
    assert.equal(res.status, 200);
    assert.match(await res.text(), /^user:Jane Doe\n1700000000\nm1:/);
  } finally {
    stop();
  }
  assert.equal(await status, 0);
});

test('the privacy notice comes before the history is read', async () => {
  const { out, stop, status } = await serve(['--no-open']);
  stop();
  await status;
  const notice = out.text.indexOf(privacyNotice(false).join('\n'));
  assert.ok(notice > 0, out.text);
  assert.ok(notice < out.text.indexOf('Reading the history of'));
  assert.ok(out.text.indexOf('Reading the history of') < out.text.indexOf('2 commits'));
});

test('in a terminal each step shows its state as a mark, and the link stays unstyled', async (t) => {
  const { repo, out, stop, status } = await serve(['--no-open'], {}, true);
  t.after(stop);
  const root = git(repo, ['rev-parse', '--show-toplevel']).trim();
  const url = /http:\/\/127\.0\.0\.1:\d+\/#src=\S+/.exec(out.text)?.[0];
  const bytes = Number(/2 commits, (\d+) B/.exec(out.text)?.[1]);
  const running = [
    '',
    `  ◆ Gource Online ${version()}`,
    '',
    '  Your history stays on this computer.',
    '  • Git reads commit metadata and may use configuration and .mailmap.',
    '  • The log includes names, emails, dates, subjects and file paths.',
    '  • The log excludes source file contents.',
    '  • Shows the log in your browser from 127.0.0.1. Nothing is uploaded.',
    '',
    '  Inspect the code:',
    `  ${SOURCE}`,
    '',
    `  ✓ Read the history of ${root}`,
    `    ${summary({ commits: 2, bytes, earliest: 1700000000, latest: 1700000100 })}`,
    '',
    '  ● Gource is running at:',
    '',
    `  ${url}`,
    '',
    '  Open the link in your browser. Press Ctrl+C to stop.',
    '',
    '  Public repositories and sign-in features:',
    '  https://gource.online',
  ];
  // The spinner's line is erased once the history is read: nothing of it stays on the screen.
  assert.match(out.text, /\r\x1b\[2K {2}\x1b\[36m⠋\x1b\[39m Reading the history…/);
  assert.deepEqual(screen(out.text), [...running, '']);
  for (const line of running) {
    if (!line.includes('#src=') && !line.includes('Read the history of')) assert.ok(line.length <= 80, line);
  }
  // Colour says what each mark means; the link has none.
  assert.ok(out.text.includes('\x1b[32m✓\x1b[39m Read the history of'), out.text);
  assert.ok(out.text.includes('\x1b[32m●\x1b[39m \x1b[1mGource is running at:\x1b[22m'), out.text);
  assert.match(out.text, /\n\n {2}http:\/\/127\.0\.0\.1:\d+\/#src=[^\s\x1b]+\n\n/);
  stop();
  assert.equal(await status, 0);
  // Ctrl+C: over the ^C the terminal echoed, it says that it stopped.
  assert.deepEqual(screen(out.text), [...running, '', '  ○ Stopped.', '']);
});

test('in a terminal it says when it opens the browser, and how to reach it over SSH', async () => {
  const opened = await serve([], {}, true);
  opened.stop();
  await opened.status;
  assert.ok(screen(opened.out.text).includes('  Opening it in your browser. Press Ctrl+C to stop.'), opened.out.text);
  const ssh = await serve([], { SSH_TTY: '/dev/pts/1' }, true);
  ssh.stop();
  await ssh.status;
  const lines = screen(ssh.out.text);
  const at = lines.indexOf('  ! This looks like an SSH session, so the link works on this machine only.');
  assert.ok(at > 0, ssh.out.text);
  assert.ok(ssh.out.text.includes('\x1b[33m!\x1b[39m This looks like an SSH session'));
  const port = /127\.0\.0\.1:(\d+)/.exec(ssh.out.text)?.[1];
  assert.deepEqual(lines.slice(at + 1, at + 7), [
    '    To open it on your computer, forward the port from there:',
    '',
    `    ssh -L ${port}:127.0.0.1:${port} <this host>`,
    '',
    '    Or stop this and save the history to a file with --output history.gitlog.',
    '    Press Ctrl+C to stop.',
  ]);
  for (const line of lines) if (!line.includes('#src=') && !line.includes('Read the history of')) assert.ok(line.length <= 80, line);
});

test('without colour or Unicode a terminal gets the plain text, and piped output never changes', async () => {
  // NO_COLOR, FORCE_COLOR=0 and TERM=dumb: plain text, with no escape codes at all.
  for (const env of [{ NO_COLOR: '1' }, { FORCE_COLOR: '0' }, { TERM: 'dumb' }]) {
    const plain = await serve(['--no-open'], env, true);
    plain.stop();
    await plain.status;
    assert.doesNotMatch(plain.out.text, ANSI, JSON.stringify(env));
    assert.match(plain.out.text, /^gource-online /, JSON.stringify(env));
    assert.doesNotMatch(plain.out.text, /[^\x00-\x7f]/, JSON.stringify(env));
  }
  // A console that cannot draw the marks (the Linux console, the classic Windows one): the plain text with a
  // little emphasis, the count redrawn in place and never the link styled.
  for (const [env, platform] of /** @type {const} */ ([
    [{ TERM: 'linux' }, 'linux'],
    [{}, 'win32'],
  ])) {
    const classic = await serve(['--no-open'], env, true, platform);
    classic.stop();
    await classic.status;
    assert.match(classic.out.text, /^\x1b\[1mgource-online /);
    assert.match(classic.out.text, /\n\x1b\[1mGource is running at:\x1b\[22m\n\n {2}http:\/\/127\.0\.0\.1:\d+\/#src=[^\s\x1b]+\n/);
    assert.match(classic.out.text, /\r {2}2 commits, \d+ B, /);
    assert.doesNotMatch(classic.out.text, /[^\x00-\x7f]/);
    assert.doesNotMatch(classic.out.text, /Stopped/);
  }
  // Windows Terminal draws the marks.
  const modern = await serve(['--no-open'], { WT_SESSION: '1' }, true, 'win32');
  modern.stop();
  await modern.status;
  assert.ok(screen(modern.out.text).includes('  ● Gource is running at:'));
  // Piped, FORCE_COLOR (set by CI services and test runners) adds nothing: scripts read the link.
  const piped = await serve(['--no-open'], { FORCE_COLOR: '1' });
  piped.stop();
  await piped.status;
  assert.doesNotMatch(piped.out.text, ANSI);
  assert.doesNotMatch(piped.out.text, /\r/);
  assert.doesNotMatch(piped.out.text, /[^\x00-\x7f]/);
});

test('in a terminal an error is a red cross, what happened, then what to do', async () => {
  const first = await serve([]);
  const port = /127\.0\.0\.1:(\d+)/.exec(first.out.text)?.[1];
  const second = await serve(['--port', String(port)], {}, true);
  first.stop();
  assert.equal(await second.status, 1);
  assert.ok(
    second.out.text.endsWith(
      `  \x1b[31m✗\x1b[39m \x1b[1mport ${port} is already in use.\x1b[22m\n` +
        '    Choose another with --port <n>, or leave out --port to use any free port.\n',
    ),
    second.out.text,
  );
  await first.status;

  // Before anything is read: only the error, and no spinner left behind.
  const out = collector(true);
  const outside = await main([], { cwd: tempDir(), env: {}, out, err: out, platform: 'linux', stopped: never });
  assert.equal(outside, 1);
  assert.match(out.text, /^ {2}\x1b\[31m✗\x1b\[39m \x1b\[1m\S+ is not inside a git repository\.\x1b\[22m\n {4}Go to your project folder first, or pass its path\.\n$/);

  // A repository without commits: the spinner's line is erased before the error.
  const dir = join(tempDir(), 'empty');
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  const empty = collector(true);
  assert.equal(await main([], { cwd: dir, env: {}, out: empty, err: empty, platform: 'linux', stopped: never }), 1);
  const lines = screen(empty.text);
  assert.deepEqual(lines.slice(-4), ['', '  ✗ This repository has no commits yet.', '    Make a first commit, then run this again.', '']);
  assert.ok(!lines.some((line) => line.includes('Reading the history')), empty.text);
});

test('--output in a terminal ends on what was saved', async () => {
  const repo = makeRepo();
  const out = collector(true);
  assert.equal(await main(['--output', 'history.gitlog'], { cwd: repo, env: {}, out, err: out, platform: 'linux', stopped: never }), 0);
  const lines = screen(out.text);
  assert.deepEqual(lines.slice(-10), [
    '',
    '  ✓ Saved the history to:',
    `  ${join(repo, 'history.gitlog')}`,
    '',
    '  See it in its folder:',
    `  xdg-open '${repo}'`,
    '',
    '  Nothing is uploaded. To watch it, open the file here:',
    `  ${PLAYER_PAGE}`,
    '',
  ]);
  assert.ok(lines.includes('  • Saves the log to the file you named. Nothing is uploaded.'));
});

test('--output never replaces a file unless asked, and says so before it reads', async () => {
  const repo = makeRepo();
  const cwd = tempDir();
  writeFileSync(join(cwd, 'mine'), 'keep me');
  const refused = await run(['--output', 'mine', repo], cwd);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /mine already exists\.\nChoose another name with --output, or add --force to replace it\.\n$/);
  assert.equal(readFileSync(join(cwd, 'mine'), 'utf8'), 'keep me');
  assert.equal((await run(['--output', 'mine', '--force', repo], cwd)).status, 0);
  assert.match(readFileSync(join(cwd, 'mine'), 'utf8'), /^user:Jane Doe/);
  // A device or a pipe is no file to lose.
  if (process.platform !== 'win32') assert.equal((await run(['--output', '/dev/null', repo], cwd)).status, 0);
});

test('a file that another save makes while the history is read is kept', async () => {
  const cwd = tempDir();
  const repo = makeRepo('meanwhile');
  const out = { text: '', write: (/** @type {string} */ s) => (out.text += s) };
  const code = await main(['--output', 'saved', repo], { cwd, env: {}, out, err: out, stopped: () => /** @type {any} */ (new Promise(() => {})),
    read: async () => {
      writeFileSync(join(cwd, 'saved'), 'theirs');
      return { commits: 1, bytes: 1, earliest: 1, latest: 1, chunks: [Buffer.from('mine')] };
    } });
  assert.equal(code, 1, out.text);
  assert.equal(readFileSync(join(cwd, 'saved'), 'utf8'), 'theirs');
  assert.match(out.text, /saved already exists\.\nChoose another name with --output, or add --force to replace it\.\n$/);
});


test('links: OSC 8 only in a terminal known to open them, plain text everywhere else', async () => {
  const dir = join(tempDir(), "it's 100% (a)");
  mkdirSync(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'first']);
  /** @param {NodeJS.ProcessEnv} env @param {boolean} isTTY */
  const saved = async (env, isTTY = true) => {
    const out = collector(isTTY);
    assert.equal(await main(['--output', 'h.gitlog', '--force'], { cwd: dir, env, out, err: out, platform: 'darwin', stopped: never }), 0);
    return out.text;
  };
  const file = join(dir, 'h.gitlog');
  for (const env of [{ TERM_PROGRAM: 'iTerm.app' }, { TERM_PROGRAM: 'vscode' }, { TERM_PROGRAM: 'Orca' }, { WT_SESSION: '1' }, { VTE_VERSION: '7600' }]) {
    const text = await saved(env);
    assert.ok(text.includes(`\n  \x1b]8;;${pathToFileURL(file).href}\x1b\\${file}\x1b]8;;\x1b\\\n`), JSON.stringify(text));
    assert.ok(text.includes(`\n  \x1b]8;;${PLAYER_PAGE}\x1b\\${PLAYER_PAGE}\x1b]8;;\x1b\\\n`));
  }
  for (const env of [{}, { TERM_PROGRAM: 'Apple_Terminal' }, { TERM_PROGRAM: 'vscode', NO_COLOR: '1' }, { TERM_PROGRAM: 'vscode', TERM: 'dumb' }, { TERM_PROGRAM: 'iTerm.app', TMUX: '/tmp/x' }]) {
    const text = await saved(env);
    assert.doesNotMatch(text, /\x1b\]/, JSON.stringify(env));
    // Each is alone on its line, so a terminal can find it whole. The folder command copies as it is.
    for (const line of [file, PLAYER_PAGE, `open -R '${file.replaceAll("'", "'\\''")}'`]) assert.ok(text.includes(`\n${text.startsWith('gource') ? '' : '  '}${line}\n`), line);
  }
  assert.doesNotMatch(await saved({ TERM_PROGRAM: 'iTerm.app' }, false), /\x1b/);
});

test('every web address printed is alone on its line', async () => {
  const { out, stop, status } = await serve(['--no-open']);
  stop();
  await status;
  for (const text of [out.text, USAGE]) for (const line of text.split('\n')) if (/https?:/.test(line)) assert.match(line, /^ *https?:\/\/\S+[^.,;:)\s]$/);
});

test('--help shows examples, with bold headings in a terminal only', async () => {
  const piped = collector();
  assert.equal(await main(['--help'], { env: {}, out: piped, err: piped, platform: 'linux' }), 0);
  assert.equal(piped.text, USAGE);
  // Nothing to replace before it runs.
  assert.doesNotMatch(USAGE, /\/path\/|<repository>/);
  for (const line of USAGE.split('\n')) assert.ok(line.length <= 80, line);
  const tty = collector(true);
  assert.equal(await main(['--help'], { env: {}, out: tty, err: tty, platform: 'linux' }), 0);
  assert.match(tty.text, /^\x1b\[1mUsage:\x1b\[22m gource-online \[options\] \[repository\]\.\.\.\n/);
  assert.ok(tty.text.includes('\n\x1b[1mOptions:\x1b[22m\n') && tty.text.includes('\n\x1b[1mExamples:\x1b[22m\n'));
  assert.equal(tty.text.replace(/\x1b\[[0-9;]*m/g, ''), USAGE);
  // --version is the version alone, for scripts, in a terminal too.
  const v = collector(true);
  assert.equal(await main(['--version'], { env: {}, out: v, err: v, platform: 'linux' }), 0);
  assert.equal(v.text, `${version()}\n`);
});

test('--no-open and SSH sessions only print the link', async () => {
  for (const [argv, env, hint] of /** @type {const} */ ([
    [['--no-open'], {}, false],
    [[], { SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' }, true],
  ])) {
    const { out, opened, stop, status } = await serve([...argv], env);
    stop();
    assert.deepEqual(opened, []);
    assert.equal(/\n {2}ssh -L \d+:127\.0\.0\.1:\d+ <this host>\n/.test(out.text), hint, out.text);
    assert.equal(out.text.includes('Open the link in your browser. Press Ctrl+C to stop.'), !hint, out.text);
    assert.equal(await status, 0);
  }
});

test('a port in use is reported', async () => {
  const first = await serve([]);
  const port = /127\.0\.0\.1:(\d+)/.exec(first.out.text)?.[1];
  const second = await serve(['--port', String(port)]);
  first.stop();
  assert.equal(await second.status, 1);
  assert.match(second.out.text, new RegExp(`gource-online: port ${port} is already in use\\.\\nChoose another with --port <n>`));
  await first.status;
});

test('the summary counts commits and spans the days they were made on', () => {
  assert.equal(summary({ commits: 1, bytes: 512, earliest: null, latest: null }), '1 commit, 512 B');
  const day = new Date(2023, 10, 14, 12).getTime() / 1000;
  assert.equal(summary({ commits: 2, bytes: 2048, earliest: day, latest: day + 3600 }), '2 commits, 2.0 KB, 2023-11-14');
  assert.equal(
    summary({ commits: 4567, bytes: 3 * 1024 * 1024, earliest: day, latest: day + 2 * 86400 }),
    '4,567 commits, 3.0 MB, 2023-11-14 to 2023-11-16',
  );
});

test('a terminal whose locale is not UTF-8 gets the plain text, with no mark in it', async () => {
  for (const env of [{ LANG: 'en_US.ISO-8859-1' }, { LC_ALL: 'C', LANG: 'en_US.UTF-8' }]) {
    const latin = await serve(['--no-open'], env, true);
    latin.stop();
    assert.equal(await latin.status, 0);
    assert.match(latin.out.text, /^\x1b\[1mgource-online /, JSON.stringify(env));
    assert.doesNotMatch(latin.out.text, /[^\x00-\x7f]/, JSON.stringify(env));
  }
  const utf8 = await serve(['--no-open'], { LANG: 'ko_KR.UTF-8' }, true);
  utf8.stop();
  await utf8.status;
  assert.ok(screen(utf8.out.text).includes('  ● Gource is running at:'));
});

/**
 * Runs main() on a repository with a stand-in for git's read, which the test ends itself.
 * @param {boolean} isTTY
 * @param {NodeJS.ProcessEnv} [env]
 */
function reading(isTTY, env = {}) {
  const repo = makeRepo('reading');
  const out = collector(isTTY);
  /** @type {{ progress: (commits: number, bytes: number) => void, stop: AbortSignal | undefined, resolve: (history: any) => void, reject: (err: unknown) => void }} */
  const git = { progress: () => {}, stop: undefined, resolve: () => {}, reject: () => {} };
  /** @type {() => void} */
  let interrupt = () => {};
  const stopped = /** @type {Promise<any>} */ (new Promise((done) => (interrupt = () => done('SIGINT'))));
  /** @type {string[]} */
  const endedBy = [];
  let begun = () => {};
  const began = new Promise((done) => (begun = () => done(undefined)));
  const status = main(['--no-open'], {
    cwd: repo, env, out, err: out, platform: 'linux', dist: fakeDist(), stopped: () => stopped, interrupted: (signal) => endedBy.push(signal),
    read: (_root, progress, stop) => new Promise((resolve, reject) => {
      Object.assign(git, { progress, stop, resolve, reject });
      begun();
    }),
  });
  return { repo, out, git, interrupt, began, status, endedBy };
}

test('Ctrl+C while the history is read: git is stopped, the spinner goes, and it says that it stopped', async () => {
  const run = reading(true);
  await run.began;
  run.git.progress(681, 200_000);
  run.out.write('^C');
  run.interrupt();
  // Stopped before its work was done: the status a shell gives a command that Ctrl+C ended.
  assert.equal(await run.status, 130);
  assert.equal(run.git.stop?.aborted, true);
  const lines = screen(run.out.text);
  // One empty line between the notice and the stop: the spinner's line is that line.
  assert.deepEqual(lines.slice(-4), [`  ${SOURCE}`, '', '  ○ Stopped.', '']);
  assert.ok(!lines.some((line) => /Reading the history|\^C|commits/.test(line)), run.out.text);
  // And it ends by the signal, as if nobody had listened: a shell script stops there too.
  assert.deepEqual(run.endedBy, ['SIGINT']);
  // Nothing more is drawn: the spinner's timer is gone, and git's late end is not an error to report.
  const written = run.out.text;
  run.git.reject(new GitError('stopped', 'git was stopped before it had read the history.'));
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(run.out.text, written);
});

test('git ended by the signal itself is a stop too, not a failure; piped, nothing is added', async () => {
  // In a terminal Ctrl+C reaches git as well, and its end may be seen first.
  const tty = reading(true);
  await tty.began;
  tty.git.reject(new GitError('stopped', 'git was stopped before it had read the history.'));
  assert.equal(await tty.status, 130);
  assert.deepEqual(screen(tty.out.text).slice(-4), [`  ${SOURCE}`, '', '  ○ Stopped.', '']);
  assert.deepEqual(tty.endedBy, ['SIGINT']);
  assert.doesNotMatch(tty.out.text, /✗|git was stopped/);

  // Git alone was sent SIGTERM (nobody pressed a key): it ends by that signal, not by Ctrl+C's.
  const alone = reading(true);
  await alone.began;
  const term = new GitError('stopped', 'git was stopped before it had read the history.');
  term.signal = 'SIGTERM';
  alone.git.reject(term);
  assert.equal(await alone.status, 130);
  assert.deepEqual(alone.endedBy, ['SIGTERM']);

  const piped = reading(false);
  await piped.began;
  const before = piped.out.text;
  piped.interrupt();
  assert.equal(await piped.status, 130);
  assert.equal(piped.out.text, before);
  assert.deepEqual(piped.endedBy, ['SIGINT']);
  assert.ok(before.endsWith('\nReading the history of ' + git(piped.repo, ['rev-parse', '--show-toplevel']).trim() + '\n'), before);
});

test('whatever ends the read, the spinner is erased and stops drawing', async () => {
  for (const [end, status] of /** @type {const} */ ([
    ['done', 0],
    ['failed', 1],
    ['broke', null],
  ])) {
    const run = reading(true);
    try {
      await run.began;
      run.git.progress(3, 4096);
      // More than one frame, so the counts are drawn and a timer that stayed would be seen.
      await new Promise((done) => setTimeout(done, 300));
      assert.ok(run.out.text.includes('Reading the history… \x1b[2m3 commits, 4.0 KB\x1b[22m'), `${end}: ${run.out.text}`);
      assert.ok(run.out.text.includes('⠙'), `${end}: the spinner turns`);
      if (end === 'done') run.git.resolve({ chunks: [Buffer.from('user:a\n1\n')], bytes: 9, commits: 3, earliest: 1700000000, latest: 1700000000 });
      else if (end === 'failed') run.git.reject(new GitError('git_failed', 'git log failed (exit status 1).\nRun "git log" in the repository to see what git says.'));
      else run.git.reject(new TypeError('not git\'s kind of failure'));
      if (status === null) await assert.rejects(run.status, TypeError);
      else if (status === 1) {
        assert.equal(await run.status, 1);
        assert.deepEqual(run.endedBy, []);
      } else await new Promise((done) => setTimeout(done, 100)); // it serves until stopped
      const lines = screen(run.out.text);
      assert.ok(!lines.some((line) => line.includes('Reading the history…')), `${end}: ${run.out.text}`);
      const written = run.out.text;
      await new Promise((done) => setTimeout(done, 200));
      assert.equal(run.out.text, written, `${end}: something was drawn after the read ended`);
    } finally {
      // Whatever was found, the server it may have started is stopped.
      run.interrupt();
    }
    if (end === 'done') assert.equal(await run.status, 0);
  }
});

test('the plain form in a terminal ends its count line before an error or a stop', async () => {
  for (const end of /** @type {const} */ (['failed', 'stopped'])) {
    const run = reading(true, { NO_COLOR: '1' });
    await run.began;
    run.git.progress(3, 4096);
    assert.ok(run.out.text.endsWith('\r  3 commits, 4.0 KB'), run.out.text);
    if (end === 'failed') run.git.reject(new GitError('git_failed', 'git log failed (exit status 1).\nRun "git log" in the repository to see what git says.'));
    else run.interrupt();
    assert.equal(await run.status, end === 'failed' ? 1 : 130);
    assert.ok(
      run.out.text.endsWith(end === 'failed' ? '\r  3 commits, 4.0 KB\ngource-online: git log failed (exit status 1).\nRun "git log" in the repository to see what git says.\n' : '\r  3 commits, 4.0 KB\n'),
      run.out.text,
    );
  }
  // Nothing was drawn in place: no stray empty line.
  const run = reading(true, { NO_COLOR: '1' });
  await run.began;
  run.interrupt();
  await run.status;
  assert.ok(run.out.text.endsWith('reading\n'), run.out.text);
});

test('the spinner fits the terminal: the counts whole or not at all', async () => {
  for (const [columns, expected] of /** @type {const} */ ([
    [80, '  ⠋ Reading the history… 1,234,567 commits, 512.0 MB'],
    [53, '  ⠋ Reading the history… 1,234,567 commits, 512.0 MB'],
    [52, '  ⠋ Reading the history…'],
    [30, '  ⠋ Reading the history…'],
    [12, '  ⠋ Reading'],
    [6, '  ⠋ R'],
  ])) {
    const run = reading(true);
    Object.assign(run.out, { columns });
    await run.began;
    run.git.progress(1_234_567, 512 * 1024 * 1024);
    await new Promise((done) => setTimeout(done, 700));
    run.interrupt();
    await run.status;
    // Every frame drawn, as the terminal showed it: the line is erased before each, then once by the stop and
    // once more over the ^C.
    const pieces = run.out.text.split('\r\x1b[2K');
    assert.deepEqual(pieces.slice(-2), ['', '  \x1b[2m○ Stopped.\x1b[22m\n']);
    const frames = pieces.slice(1, -2).map((frame) => frame.replace(/\x1b\[[0-9;]*m/g, ''));
    const withCounts = frames.slice(1);
    // Eight frames are due in this time; three leave room for a slow machine.
    assert.ok(withCounts.length >= 3, `${columns}: ${withCounts.length} frames`);
    for (const frame of withCounts) {
      assert.equal(frame.replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/, '⠋'), expected, String(columns));
      assert.ok(frame.length < columns, `${columns}: ${frame.length}`);
    }
    assert.ok(new Set(withCounts.map((frame) => frame[2])).size >= 3, `${columns}: the spinner turns`);
  }
});

test('a folder named with control characters cannot draw on the terminal', async () => {
  const dir = join(tempDir(), 'evil\x1b]0;title\x07\x1b[31m\nGource is running at:');
  mkdirSync(dir);
  // Outside a repository, piped and in a terminal.
  for (const isTTY of [false, true]) {
    const out = collector(isTTY);
    assert.equal(await main([], { cwd: dir, env: {}, out, err: out, platform: 'linux', stopped: never }), 1);
    assert.doesNotMatch(out.text, /\x1b\]|\x07|\x1b\[31m\n|\nGource is running at:/, JSON.stringify(out.text));
    assert.match(out.text, /evil\?\]0;title\?\?\[31m\?Gource is running at: is not inside a git repository\./);
  }
  // Inside one: the folder as it reads it and the file it saves.
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'first']);
  for (const isTTY of [false, true]) {
    const out = collector(isTTY);
    assert.equal(await main(['--output', 'history.gitlog', '--force'], { cwd: dir, env: {}, out, err: out, platform: 'linux', stopped: never }), 0);
    assert.doesNotMatch(out.text, /\x1b\]|\x07|\nGource is running at:/, JSON.stringify(out.text));
    assert.match(out.text, /Read(?:ing)? the history of \S*evil\?\]0;title\?\?\[31m\?Gource is running at:\n/);
    assert.match(out.text, /Saved the history to:\n *\S*evil\?\]0;title\?\?\[31m\?Gource is running at:\/history\.gitlog\n/);
  }
});

/**
 * A stand-in for the process, which records how it was ended.
 * @param {NodeJS.Platform} platform
 */
function fakeProcess(platform) {
  const proc = Object.assign(new EventEmitter(), {
    pid: 4242,
    platform,
    /** @type {Array<[number, string]>} */
    kills: [],
    /** @type {number[]} */
    exits: [],
    kill: (/** @type {number} */ pid, /** @type {string} */ signal) => proc.kills.push([pid, signal]),
    exit: (/** @type {number} */ status) => proc.exits.push(status),
  });
  return proc;
}

test('the first signal stops it, a repeat that follows at once is ignored, and a later one ends it by that signal', async () => {
  for (const [first, later] of /** @type {const} */ ([['SIGINT', 'SIGINT'], ['SIGTERM', 'SIGINT'], ['SIGINT', 'SIGTERM']])) {
    const proc = fakeProcess('linux');
    let time = 1000;
    /** @type {string | null} */
    let heard = null;
    void stopSignal(proc, () => time).then((signal) => (heard = signal));
    await Promise.resolve();
    assert.equal(heard, null);
    proc.emit(first);
    await Promise.resolve();
    assert.equal(heard, first);
    // npm passes the signal on a second time (npx): with no listener left it would end the process at once.
    assert.equal(proc.listenerCount('SIGINT'), 1);
    assert.equal(proc.listenerCount('SIGTERM'), 1);
    time += 20;
    proc.emit('SIGINT');
    time += 400;
    proc.emit('SIGTERM');
    assert.deepEqual(proc.kills, []);
    // A person asking again: nobody listens any more, and the process ends by that signal.
    time += 200;
    proc.emit(later);
    assert.deepEqual(proc.kills, [[4242, later]]);
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('SIGTERM'), 0);
    assert.deepEqual(proc.exits, []);
  }
  // Windows sends no such signal: the status says it.
  const windows = fakeProcess('win32');
  let time = 0;
  void stopSignal(windows, () => time);
  windows.emit('SIGINT');
  time += 1000;
  windows.emit('SIGINT');
  assert.deepEqual(windows.kills, []);
  assert.deepEqual(windows.exits, [130]);
});

test('echoed() waits until a repeat of the first signal is no longer an echo, still listening', async () => {
  const proc = fakeProcess('linux');
  let time = 1000;
  const listening = stopSignal(proc, () => time);
  /**
   * What `promise` has settled to within 30 ms, or 'pending'.
   * @param {Promise<void>} promise
   */
  const settled = (promise) => Promise.race([promise.then(() => 'done'), new Promise((done) => setTimeout(() => done('pending'), 30))]);
  // Nothing heard: nothing to wait for yet.
  assert.equal(await settled(listening.echoed()), 'pending');
  proc.emit('SIGINT');
  time += 100;
  // 400 ms of the echo window are left: it waits, and the listeners stay.
  const echoed = listening.echoed();
  assert.equal(await settled(echoed), 'pending');
  assert.equal(proc.listenerCount('SIGINT'), 1);
  // Once the window has passed, it is done at once.
  time += 400;
  assert.equal(await settled(listening.echoed()), 'done');
  assert.deepEqual(proc.kills, []);
});

test('end() stops listening and ends the process by the signal it is given', () => {
  const proc = fakeProcess('darwin');
  const listening = stopSignal(proc);
  listening.end('SIGTERM');
  assert.deepEqual(proc.kills, [[4242, 'SIGTERM']]);
  assert.equal(proc.listenerCount('SIGINT') + proc.listenerCount('SIGTERM'), 0);
  const windows = fakeProcess('win32');
  stopSignal(windows).end('SIGINT');
  assert.deepEqual([windows.kills, windows.exits], [[], []]);
  assert.equal(windows.listenerCount('SIGINT') + windows.listenerCount('SIGTERM'), 0);
});

test('stopped twice in a row, as npx does it, the command still ends by itself with status 0', { skip: process.platform === 'win32' }, async () => {
  const repo = makeRepo('signalled');
  const script = `
    import { main } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../src/main.js', import.meta.url))).href)};
    process.exitCode = await main(['--no-open'], { dist: ${JSON.stringify(fakeDist())} });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  const up = new Promise((done) => child.stdout.on('data', (text) => {
    stdout += text;
    if (stdout.includes(HOSTED)) done(undefined);
  }));
  const exit = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
  await up;
  child.kill('SIGINT');
  child.kill('SIGINT');
  assert.deepEqual(await exit, { code: 0, signal: null });
  assert.ok(stdout.endsWith(`${HOSTED}\n`), stdout);
});

/**
 * A folder holding a stand-in for git: it answers where the repository is, and for the log prints one commit and
 * then waits (`exec`, so the process git's pid names is the one that waits).
 * @param {string} then  shell code after the commit is printed
 */
function fakeGit(then) {
  const bin = tempDir();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in\n  *rev-parse*) echo "$2" ;;\n  *) printf 'user:Jane Doe\\n1700000000\\nm1:\\n\\n'; ${then} ;;\nesac\n`);
  chmodSync(join(bin, 'git'), 0o755);
  return bin;
}

test('Ctrl+C while git reads ends the command by SIGINT, so a shell script stops there too', { skip: process.platform === 'win32' }, async () => {
  const repo = tempDir();
  const script = `
    import { main } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../src/main.js', import.meta.url))).href)};
    process.exitCode = await main(['--no-open'], { dist: ${JSON.stringify(fakeDist())} });
  `;
  const env = { ...process.env, PATH: `${fakeGit('exec sleep 30')}:${process.env.PATH}` };
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => (stderr += text));
  const reading = new Promise((done) => child.stdout.on('data', (text) => {
    stdout += text;
    if (stdout.includes('Reading the history of')) done(undefined);
  }));
  const exit = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
  await reading;
  const started = Date.now();
  child.kill('SIGINT');
  assert.deepEqual(await exit, { code: null, signal: 'SIGINT' });
  // git was stopped with it, not waited for.
  assert.ok(Date.now() - started < 5000);
  assert.equal(stderr, '');
});
