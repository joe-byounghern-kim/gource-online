// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// `npx gource-online`: read the history of the repository around the current
// folder, serve it with the bundled web app on 127.0.0.1 and open the
// browser on it. Runs until Ctrl+C.

import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SOURCE, UsageError, parseOptions, usage } from './args.js';
import { GitError, findRepository, readHistory } from './git.js';
import { isRemoteShell, openBrowser } from './open.js';
import { count, failure, reporter, size } from './report.js';
import { shown } from './style.js';
import { startServer } from './server.js';

/**
 * @typedef {object} Io
 * @property {string} cwd
 * @property {NodeJS.ProcessEnv} env
 * @property {NodeJS.WriteStream | import('./report.js').Stream} out
 * @property {NodeJS.WriteStream | import('./report.js').Stream} err
 * @property {NodeJS.Platform} platform
 * @property {string} dist                 the bundled player (apps/player/dist)
 * @property {(url: string) => Promise<boolean>} open
 * @property {typeof readHistory} read
 * @property {() => Promise<Stop> & { echoed?(): Promise<void> }} stopped starts listening for Ctrl+C; resolves with the
 *   signal when the user stops the command. `echoed()` resolves once a repeat of that signal would no longer be an echo.
 * @property {(signal: Stop) => void} interrupted ends the process by `signal`, once its last line is written
 */

/** @typedef {'SIGINT' | 'SIGTERM'} Stop */

/** The exit status of a command that Ctrl+C ended before its work was done: 128 + SIGINT, as shells report it. */
const INTERRUPTED = 130;
/** A repeat of the signal within this long is npm's, not the person's (ms). */
const ECHO_MS = 500;

/**
 * @typedef {object} SignalTarget
 * @property {(name: Stop, listener: () => void) => unknown} on
 * @property {(name: Stop, listener: () => void) => unknown} off
 * @property {(pid: number, signal: Stop) => unknown} kill
 * @property {(status: number) => unknown} exit
 * @property {number} pid
 * @property {NodeJS.Platform} platform
 */

/**
 * Resolves with the signal when `proc` gets SIGINT or SIGTERM, and goes on listening.
 *
 * npm passes a signal on to its child a second time (`npx gource-online`), and a signal nobody listens for ends a
 * process at once: before its last line, and by the signal instead of with a status. So the repeat that follows at
 * once is ignored and the command ends in its own time. A later one is a person asking again, and ends it there.
 *
 * `echoed()` resolves `ECHO_MS` after the first signal: a command that ends by itself waits for it, because while a
 * process exits Node stops listening, and an echo that comes then (npm's, or one a busy machine delivers late) would
 * end it by the signal after all.
 *
 * `end(signal)` stops listening and ends the process by that signal, as if nobody had listened: a shell then sees a
 * command that the key ended, and a script stops there instead of going on. Windows sends no such signal; there the
 * caller's status says it (130).
 * @param {SignalTarget} [proc]
 * @param {() => number} [now]
 * @returns {Promise<Stop> & { end(signal: Stop): void, echoed(): Promise<void> }}
 */
export function stopSignal(proc = process, now = Date.now) {
  /** @type {number | null} */
  let first = null;
  /** @type {(signal: Stop) => void} */
  let done = () => {};
  const listening = /** @type {Promise<Stop> & { end(signal: Stop): void, echoed(): Promise<void> }} */ (new Promise((resolve) => (done = resolve)));
  /** @param {Stop} signal */
  const heard = (signal) => {
    if (first === null) {
      first = now();
      done(signal);
    } else if (now() - first > ECHO_MS) {
      listening.end(signal);
      if (proc.platform === 'win32') proc.exit(INTERRUPTED);
    }
  };
  const onInt = () => heard('SIGINT');
  const onTerm = () => heard('SIGTERM');
  listening.end = (signal) => {
    proc.off('SIGINT', onInt);
    proc.off('SIGTERM', onTerm);
    if (proc.platform !== 'win32') proc.kill(proc.pid, signal);
  };
  listening.echoed = async () => {
    await listening;
    const left = ECHO_MS - (now() - /** @type {number} */ (first));
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
  };
  proc.on('SIGINT', onInt);
  proc.on('SIGTERM', onTerm);
  return listening;
}

/** @returns {string} */
export function version() {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  return String(pkg.version);
}

/** @returns {Io} */
function processIo() {
  /** @type {ReturnType<typeof stopSignal> | null} */
  let listening = null;
  return {
    cwd: process.cwd(),
    env: process.env,
    out: process.stdout,
    err: process.stderr,
    platform: process.platform,
    dist: fileURLToPath(new URL('../dist/', import.meta.url)),
    open: openBrowser,
    read: readHistory,
    stopped: () => (listening ??= stopSignal()),
    interrupted: (signal) => listening?.end(signal),
  };
}

/**
 * What the command reads and where it goes, printed before it reads anything.
 * Every line is true of the code (README.md, "What it reads, and where it goes";
 * test/readme.test.js checks it).
 * @param {boolean} saving  --output: the history goes to a file, not to a browser
 * @returns {string[]}
 */
export function privacyNotice(saving) {
  return [
    'Your history stays on this computer.',
    '  - Reads names, emails, dates, subjects and file paths, never file contents.',
    saving
      ? '  - Saves them to the file you named. Nothing is uploaded.'
      : '  - Shows them in your browser from 127.0.0.1. Nothing is uploaded.',
    `  - Inspect the code: ${SOURCE}`,
  ];
}

/**
 * @param {string[]} argv  arguments after the command name
 * @param {Partial<Io>} [overrides]
 * @returns {Promise<number>} the exit status
 */
export async function main(argv, overrides = {}) {
  const io = { ...processIo(), ...overrides };
  const report = reporter(io.out, io.env, io.platform);
  const fail = failure(io.err, io.env, io.platform);

  let options;
  try {
    options = parseOptions(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    fail(`${err.message}\nRun "npx gource-online --help" to see the options.`);
    return 2;
  }
  if (options.action === 'help') {
    report.help(usage);
    return 0;
  }
  if (options.action === 'version') {
    io.out.write(`${version()}\n`);
    return 0;
  }

  // From here Ctrl+C ends the command in its own time, whatever it is doing.
  const stopped = io.stopped();
  /** @type {Stop | null} */
  let signal = null;
  void stopped.then((heard) => (signal = heard));
  let repo;
  let history;
  /** @type {import('./report.js').Reading | null} */
  let reading = null;
  try {
    repo = findRepository(io.cwd);
    report.intro(version());
    report.privacy(privacyNotice(options.output !== null));
    reading = report.reading(repo.root);
    const stop = new AbortController();
    const read = io.read(repo.root, reading.progress, stop.signal);
    const first = await Promise.race([read, stopped.then(() => null)]);
    if (first === null) {
      // Git ends with the signal it is sent. Its rejection is handled by the race above, and is nobody's to report.
      stop.abort();
      throw new GitError('stopped', '');
    }
    history = first;
    reading.done(summary(history));
  } catch (err) {
    reading?.failed();
    if (!(err instanceof GitError)) throw err;
    if (err.code === 'stopped') {
      report.stopped();
      // Git may have heard the signal before this process did (Ctrl+C reaches both), or alone: end by the one it heard.
      io.interrupted(signal ?? (err.signal === 'SIGTERM' ? 'SIGTERM' : 'SIGINT'));
      return INTERRUPTED;
    }
    fail(err.message);
    return 1;
  }

  if (options.output) {
    const file = resolve(io.cwd, options.output);
    try {
      await writeFile(file, history.chunks);
    } catch (err) {
      fail(`could not save the history to ${shown(file)}.\n  ${shown(err instanceof Error ? err.message : String(err))}`);
      return 1;
    }
    report.saved(file);
    return 0;
  }

  if (!existsSync(resolve(io.dist, 'index.html'))) {
    fail(`the player is missing from this package (${shown(io.dist)}).\nIf you built the package from source, run scripts/build-cli.sh first.`);
    return 1;
  }
  let server;
  try {
    server = await startServer({ dist: io.dist, log: history.chunks, name: repo.name, port: options.port });
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err).code;
    if (code === 'EADDRINUSE') {
      fail(`port ${options.port} is already in use.\nChoose another with --port <n>, or leave out --port to use any free port.`);
      return 1;
    }
    if (code === 'EACCES') {
      fail(`port ${options.port} needs administrator rights on this computer.\nChoose a port above 1023, or leave out --port to use any free port.`);
      return 1;
    }
    throw err;
  }

  // The link on its own line and never styled, in a terminal or not: scripts and tests read it.
  // The hosted site is a plain line only (D18): the command makes no request, the page shows no link.
  const how = isRemoteShell(io.env) ? 'ssh' : options.open && (await io.open(server.url)) ? 'opened' : 'link';
  report.serving(server, how, HOSTED);

  await stopped;
  await server.close();
  report.stopped();
  // Still listening while a repeat could be the first signal's echo, so the command ends with its status.
  await stopped.echoed?.();
  return 0;
}

/** The hosted site, as one plain line in the terminal. */
export const HOSTED = 'Public repositories and sign-in features: https://gource.online';

/**
 * `456 commits, 204.0 KB, 2024-03-01 to 2026-11-17`: how much was read, and
 * the days it spans (this computer's time zone).
 * @param {{ commits: number, bytes: number, earliest: number | null, latest: number | null }} history
 */
export function summary({ commits, bytes, earliest, latest }) {
  const parts = [commits === 1 ? '1 commit' : `${count(commits)} commits`, size(bytes)];
  if (earliest !== null && latest !== null) {
    const from = day(earliest);
    const to = day(latest);
    parts.push(from === to ? from : `${from} to ${to}`);
  }
  return parts.join(', ');
}

/** @param {number} seconds  unix time */
function day(seconds) {
  const d = new Date(seconds * 1000);
  const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
