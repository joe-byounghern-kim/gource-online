// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// Read the history of the selected checkouts, serve it with the bundled web app on 127.0.0.1 and open the
// browser on it. Runs until Ctrl+C.

import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { UsageError, parseOptions, usage, version } from './args.js';
import { GitError, findRepository, notInPeriod, readHistory, zone } from './git.js';
import { freeDownload, saveFlag, wouldReplace } from './file.js';
import { defaultLabel, distinctLabels, readPack, uploadText, writeUpload } from './pack.js';
import { isRemoteShell, openBrowser, showFile } from './open.js';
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
 * @property {string} [home]              whose Downloads takes a packed file (default: the user's)
 * @property {string} dist                 the bundled player (apps/player/dist)
 * @property {(url: string, root: string, others?: string[]) => Promise<boolean>} open
 * @property {(file: string, root: string, others?: string[]) => Promise<boolean>} [show]  shows a saved file in Finder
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

export { version };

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
 * What the command reads and where it goes, printed before reading the history.
 * Every line is true of the code (README.md, "What it reads, and where it goes";
 * test/readme.test.js checks it).
 * @param {boolean} saving  --output: the history goes to a file, not to a browser
 * @returns {string[]}
 */
export function privacyNotice(saving) {
  return [
    'Your history stays on this computer.',
    '  - Git reads commit metadata and may use configuration and .mailmap.',
    '  - The log includes names, emails, dates, subjects and file paths.',
    '  - The log excludes source file contents.',
    saving
      ? '  - Saves the log to the file you named. Nothing is uploaded.'
      : '  - Shows the log in your browser from 127.0.0.1. Nothing is uploaded.',
  ];
}

/**
 * What watching several repositories reads and shows, printed before reading them. Every line is true of the code
 * (README.md, "Several repositories together"; test/readme.test.js checks it).
 * @returns {string[]}
 */
export function togetherNotice() {
  return [
    'Your history stays on this computer.',
    '  - Git reads commit metadata and may use configuration and .mailmap.',
    '  - The log keeps author names, times, actions, file paths and AI co-author marks.',
    '  - It leaves out emails, subjects, commit hashes and source file contents.',
    '  - Shows the log in your browser from 127.0.0.1. Nothing is uploaded.',
  ];
}

/**
 * The notice with the period, when there is one.
 * @param {string[]} notice
 * @param {import('./period.js').Period} [period]
 */
function withPeriod(notice, period) {
  return period ? [...notice, `  - Only commits ${period.words}, in this computer's time zone (${zone()}).`] : notice;
}

/**
 * What `pack` reads and writes, printed before reading the histories. Every line is true of the code (README.md,
 * "Pack for upload"; test/readme.test.js checks it).
 * @returns {string[]}
 */
export function packNotice() {
  return [
    'Your history stays on this computer.',
    '  - Git reads commit metadata and may use configuration and .mailmap.',
    '  - The file keeps author names, times, actions, file paths and AI co-author marks.',
    '  - It leaves out emails, subjects, commit hashes and source file contents.',
    '  - Writes one file on this computer. Nothing is uploaded.',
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
    fail(`${err.message}\nRun "gource-online --help" to see the options.`);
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
  if (options.action === 'pack') {
    return pack(options, io, report, fail, stopped, () => signal);
  }
  if (options.repositories) return together(options, options.repositories, io, report, fail, stopped, () => signal);
  const output = options.output === null ? null : resolve(io.cwd, options.output);
  if (output !== null && !options.force && wouldReplace(output)) {
    fail(replaces(output));
    return 1;
  }
  let repo;
  let history;
  /** @type {import('./report.js').Reading | null} */
  let reading = null;
  try {
    repo = findRepository(resolve(io.cwd, options.repository ?? '.'));
    report.intro(version());
    report.privacy(withPeriod(privacyNotice(options.output !== null), options.period));
    reading = report.reading(repo.root);
    const stop = new AbortController();
    const read = io.read(repo.root, reading.progress, stop.signal, repo.tool, options.period);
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

  if (output !== null) {
    const file = output;
    try {
      await writeFile(file, history.chunks, { flag: saveFlag(file, options.force) });
    } catch (err) {
      // Made while the history was read: it stays as it is too.
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') {
        fail(replaces(file));
        return 1;
      }
      fail(`could not save the history to ${shown(file)}.\n  ${shown(err instanceof Error ? err.message : String(err))}`);
      return 1;
    }
    report.saved(file);
    return 0;
  }
  return serve(history.chunks, repo.name, [repo.root], options, io, report, fail, stopped);
}

/**
 * Serves the log with the player until Ctrl+C.
 * @param {Buffer[]} log
 * @param {string} name
 * @param {string[]} roots  the repositories it is from
 * @param {import('./args.js').Options} options
 * @param {Io} io
 * @param {import('./report.js').Report} report
 * @param {(message: string) => void} fail
 * @param {ReturnType<Io['stopped']>} stopped
 * @returns {Promise<number>}
 */
async function serve(log, name, roots, options, io, report, fail, stopped) {
  if (!existsSync(resolve(io.dist, 'index.html'))) {
    fail(`the player is missing from this package (${shown(io.dist)}).\nIf you built the package from source, run scripts/build-cli.sh first.`);
    return 1;
  }
  let server;
  try {
    server = await startServer({ dist: io.dist, log, name, port: options.port });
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
  const how = isRemoteShell(io.env) ? 'ssh' : options.open && (await io.open(server.url, roots[0], roots.slice(1))) ? 'opened' : 'link';
  report.serving(server, how, HOSTED);

  await stopped;
  await server.close();
  report.stopped();
  // Still listening while a repeat could be the first signal's echo, so the command ends with its status.
  await stopped.echoed?.();
  return 0;
}

/**
 * `gource-online <repository> <repository>...`: reads each, then plays them as one, each under its own folder.
 * A folder that is no repository, or one git cannot read, ends it: a replay that misses a project must not pass for
 * the whole. One with nothing to show (no commits, or none in the period) is named and left out.
 * @param {import('./args.js').Options} options
 * @param {string[]} given
 * @param {Io} io
 * @param {import('./report.js').Report} report
 * @param {(message: string) => void} fail
 * @param {ReturnType<Io['stopped']>} stopped
 * @param {() => Stop | null} heard
 * @returns {Promise<number>}
 */
async function together(options, given, io, report, fail, stopped, heard) {
  const paths = given.map((path) => resolve(io.cwd, path));
  /** @type {ReturnType<typeof findRepository>[]} */
  const repos = [];
  /** @type {GitError[]} */
  const wrong = [];
  /** @param {GitError} err */
  const interrupted = (err) => {
    io.interrupted(heard() ?? (err.signal === 'SIGTERM' ? 'SIGTERM' : 'SIGINT'));
    return INTERRUPTED;
  };
  for (const path of paths) {
    try {
      const repo = findRepository(path, paths);
      if (repos.some((r) => r.root === repo.root)) {
        fail(`${shown(repo.root)} is listed twice.\nPass each repository once.`);
        return 2;
      }
      repos.push(repo);
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      if (err.code === 'stopped') return interrupted(err);
      wrong.push(err);
      if (err.code === 'git_missing') break;
    }
  }
  if (wrong.length === 1) {
    fail(wrong[0].message);
    return 1;
  }
  if (wrong.length > 1) {
    fail(`${wrong.length} of the ${paths.length} folders cannot be read:\n${wrong.map((err) => `  ${err.message.split('\n')[0]}`).join('\n')}\nCorrect or leave out these paths.`);
    return 1;
  }

  report.intro(version());
  report.privacy(withPeriod(togetherNotice(), options.period));
  const labels = distinctLabels(repos.map((repo) => repo.root));
  /** @type {import('./pack.js').Packed[]} */
  const played = [];
  for (const [i, repo] of repos.entries()) {
    const reading = report.reading(repo.root);
    const stop = new AbortController();
    try {
      const read = readPack(repo.root, labels[i], reading.progress, stop.signal, repo.tool, options.period);
      const packed = await Promise.race([read, stopped.then(() => null)]);
      if (packed === null) {
        stop.abort();
        read.catch(() => {});
        throw new GitError('stopped', '');
      }
      if (packed.lines > 0) played.push(packed);
      reading.done(packed.lines > 0 ? underLabel(packed) : `Left out: no file changes${options.period ? ` ${options.period.words}` : ''}`);
    } catch (err) {
      if (err instanceof GitError && err.code === 'no_commits') {
        reading.done('Left out: no commits yet');
        continue;
      }
      reading.failed();
      if (!(err instanceof GitError)) throw err;
      if (err.code === 'stopped') {
        report.stopped();
        return interrupted(err);
      }
      fail(`${shown(repo.root)} could not be read, so nothing is played.\n${err.message}\nLeave it out to watch the others.`);
      return 1;
    }
  }
  if (played.length === 0) {
    fail(options.period ? notInPeriod(options.period, 'file changes').message : 'There is nothing to watch: the repositories have no file changes.');
    return 1;
  }
  const omitted = played.reduce((n, p) => n + p.omitted, 0);
  if (omitted > 0) report.note(`Left out: ${count(omitted)} file ${omitted === 1 ? 'change' : 'changes'} whose path the log cannot carry`);
  const name = played.length === 1 ? played[0].label : `${played[0].label} and ${played.length - 1} more`;
  const log = Array.from(uploadText(played), (text) => Buffer.from(text));
  return serve(log, name, repos.map((repo) => repo.root), options, io, report, fail, stopped);
}

/** @param {import('./pack.js').Packed} packed */
const underLabel = ({ headers, lines, label }) =>
  `${headers === 1 ? '1 commit' : `${count(headers)} commits`}, ${count(lines)} ${lines === 1 ? 'line' : 'lines'} under /${label}/`;

/** @param {string} file */
const replaces = (file) => `${shown(file)} already exists.\nChoose another name with --output, or add --force to replace it.`;

/**
 * `gource-online pack`: reads each repository, then writes one upload file.
 * @param {import('./args.js').Options} options
 * @param {Io} io
 * @param {import('./report.js').Report} report
 * @param {(message: string) => void} fail
 * @param {Promise<Stop>} stopped
 * @param {() => Stop | null} heard  the signal that stopped the command, if one did
 * @returns {Promise<number>}
 */
async function pack(options, io, report, fail, stopped, heard) {
  const paths = options.repositories?.length ? options.repositories : ['.'];
  const chosen = options.output === null ? null : resolve(io.cwd, options.output);
  if (chosen !== null && !options.force && wouldReplace(chosen)) {
    fail(replaces(chosen));
    return 1;
  }
  const given = options.labels ?? [];
  /** @type {{ root: string, label: string, tool: ReturnType<typeof findRepository>['tool'] }[]} */
  const repos = [];
  try {
    for (const [i, path] of paths.entries()) {
      const repo = findRepository(resolve(io.cwd, path), paths.map((other) => resolve(io.cwd, other)));
      const twice = repos.find((r) => r.root === repo.root);
      if (twice) {
        fail(`${shown(repo.root)} is listed twice.\nPass each repository once.`);
        return 2;
      }
      const label = given[i] ?? defaultLabel(repo.root);
      const clash = repos.find((r) => r.label.toLowerCase() === label.toLowerCase());
      if (clash) {
        fail(`${shown(clash.root)} and ${shown(repo.root)} would both be labelled ${label}.\nGive each a different --label, one for each repository in order.`);
        return 2;
      }
      repos.push({ root: repo.root, label, tool: repo.tool });
    }
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    if (err.code === 'stopped') {
      io.interrupted(heard() ?? (err.signal === 'SIGTERM' ? 'SIGTERM' : 'SIGINT'));
      return INTERRUPTED;
    }
    fail(err.message);
    return 1;
  }

  report.intro(version());
  report.privacy(packNotice());
  /** @type {import('./pack.js').Packed[]} */
  const packed = [];
  /** @type {import('./report.js').Reading | null} */
  let reading = null;
  try {
    for (const repo of repos) {
      reading = report.reading(repo.root);
      const stop = new AbortController();
      const read = readPack(repo.root, repo.label, reading.progress, stop.signal, repo.tool);
      const first = await Promise.race([read, stopped.then(() => null)]);
      if (first === null) {
        stop.abort();
        read.catch(() => {});
        throw new GitError('stopped', '');
      }
      packed.push(first);
      reading.done(underLabel(first));
      reading = null;
    }
  } catch (err) {
    reading?.failed();
    if (!(err instanceof GitError)) throw err;
    if (err.code === 'stopped') {
      report.stopped();
      io.interrupted(heard() ?? (err.signal === 'SIGTERM' ? 'SIGTERM' : 'SIGINT'));
      return INTERRUPTED;
    }
    fail(err.message);
    return 1;
  }

  if (packed.every((p) => p.lines === 0)) {
    fail(`There is nothing to pack: the ${packed.length === 1 ? 'repository has' : 'repositories have'} no file changes.\nNo file was written.`);
    return 1;
  }
  let file;
  try {
    file = chosen ?? freeDownload(repos.length === 1 ? repos[0].label : `${repos[0].label} and ${repos.length - 1} more`, io.home);
  } catch (err) {
    fail(`could not use your Downloads folder.\n  ${shown(err instanceof Error ? err.message : String(err))}\nName the file with --output.`);
    return 1;
  }
  let written;
  const stop = new AbortController();
  void stopped.then(() => stop.abort());
  try {
    written = await writeUpload(file, packed, { anonymize: options.anonymize, force: options.force }, stop.signal);
  } catch (err) {
    if (err instanceof GitError && err.code === 'stopped') {
      report.stopped();
      io.interrupted(heard() ?? 'SIGINT');
      return INTERRUPTED;
    }
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') {
      fail(replaces(file));
      return 1;
    }
    fail(`could not write the upload file ${shown(file)}.\n  ${shown(err instanceof Error ? err.message : String(err))}`);
    return 1;
  }
  report.packed({
    file,
    bytes: written.bytes,
    lines: written.lines,
    labels: packed.map((p) => ({ label: p.label, lines: p.lines })),
    authors: written.authors,
    renamed: written.renamed,
    anonymized: Boolean(options.anonymize),
    omitted: packed.reduce((n, p) => n + p.omitted, 0),
  });
  // Someone at a Mac who let the command choose the place sees the file there, ready to drag. A script does not.
  if (chosen === null && io.platform === 'darwin' && io.out.isTTY && !isRemoteShell(io.env)) await (io.show ?? showFile)(file, repos[0].root, repos.slice(1).map((repo) => repo.root));
  return 0;
}

/** The hosted site, alone on its line in the terminal. */
export const HOSTED = 'https://gource.online';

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
