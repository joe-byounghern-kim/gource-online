// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// The repository's history, read with Gource's git log command: the same
// format a clone service writes (PRETTY_AI in packages/protocol/src/git-log.ts)
// and the landing page's command
// prints. Commit times, author names and emails, AI trailers, subjects and
// the paths each commit touched. Git can use .mailmap for %aN. The log
// excludes source file contents and stays in memory unless saved with --output.

import { spawn, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { basename } from 'node:path';

import { PeriodFilter } from './period.js';
import { shown } from './style.js';
import { resolveTool } from './tools.js';

/**
 * The signals that mean somebody stopped git: Ctrl+C reaches it as it reaches this command (SIGINT), and a closed
 * terminal or a service manager sends the others. Any other signal (SIGKILL from the out-of-memory killer, a crash)
 * is git failing.
 */
const STOPS = new Set(['SIGINT', 'SIGTERM', 'SIGHUP']);

/** Gource's git log format with the AI attribution line (`m1:`). */
export const PRETTY_AI =
  '--pretty=format:user:%aN%n%ct%nm1:%an%x1f%ae%x1f%cn%x1f%ce%x1f%(trailers:key=Co-authored-by,key=Made-with,unfold,separator=%x1f)%x1e%s';

/** `git log` arguments, as an argument list: no shell, so no quoting differences between shells. */
export const LOG_ARGS = [
  '-c',
  'core.quotepath=off',
  'log',
  '--reverse',
  '--raw',
  '--encoding=UTF-8',
  '--no-renames',
  '--no-show-signature',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  PRETTY_AI,
];

export class GitError extends Error {
  /**
   * @param {'git_missing' | 'not_a_repo' | 'no_commits' | 'not_in_period' | 'git_failed' | 'stopped'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    /** @type {NodeJS.Signals | null} the signal that stopped git, for `stopped` */
    this.signal = null;
  }
}

/** @param {string} cwd @param {string[]} [others] */
function gitTool(cwd, others) {
  try {
    if (!statSync(cwd).isDirectory()) throw new Error();
  } catch {
    throw new GitError('not_a_repo', `${shown(cwd)} is not an accessible directory.\nGo to your project folder first, or pass its path.`);
  }
  const tool = resolveTool('git', cwd, others);
  if (!tool) throw gitMissing();
  // Only local objects. Avoid inherited work trees, user helpers and lazy fetches.
  Object.assign(tool.env, {
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  });
  return tool;
}

/**
 * The top folder of the work tree that contains `cwd`.
 * @param {string} cwd
 * @param {string[]} [others]  other folders the command was given: git is not taken from them either
 * @returns {{ root: string, name: string, tool: ReturnType<typeof gitTool> }}
 */
export function findRepository(cwd, others) {
  const tool = gitTool(cwd, others);
  const out = spawnSync(tool.file, ['-C', cwd, 'rev-parse', '--show-toplevel'], { cwd: tool.cwd, env: tool.env, encoding: 'utf8' });
  if (out.error) throw gitMissing();
  if (out.signal && STOPS.has(out.signal)) throw stopped(out.signal);
  const root = out.stdout.replace(/\r?\n$/, ''); // preserve spaces
  if (out.status !== 0 || root === '') {
    const stderr = out.stderr.trim();
    if (stderr === '' || /not a git repository/i.test(stderr)) {
      throw new GitError(
        'not_a_repo',
        `${shown(cwd)} is not inside a git repository.\nGo to your project folder first, or pass its path.`,
      );
    }
    // Anything else (such as git refusing a folder another user owns): git's own words.
    const detail = stderr.split('\n').find((line) => line.startsWith('fatal:')) ?? stderr.split('\n')[0];
    throw new GitError(
      'git_failed',
      `git could not read the repository in ${shown(cwd)}:\n  ${shown(detail)}\nRun "git status" there to see what git needs.`,
    );
  }
  return { root, name: basename(root) || 'repository', tool };
}

function gitMissing() {
  return new GitError('git_missing', 'git was not found on this computer.\nInstall it, then run this again:\nhttps://git-scm.com');
}

/** @param {NodeJS.Signals | null} [signal] */
function stopped(signal = null) {
  const err = new GitError('stopped', 'git was stopped before it had read the history.');
  err.signal = signal;
  return err;
}

export function noCommits() {
  return new GitError('no_commits', 'This repository has no commits yet.\nMake a first commit, then run this again.');
}

/** @param {import('./period.js').Period} period @param {string} [what] */
export function notInPeriod(period, what = 'commits') {
  return new GitError('not_in_period', `There are no ${what} ${period.words} (${zone()}).\nChoose another --since or --until, or leave them out.`);
}

/** The time zone a period's days are in. */
export function zone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "this computer's time zone";
}

/**
 * @typedef {object} History
 * @property {Buffer[]} chunks  git's output, in order
 * @property {number} bytes
 * @property {number} commits
 * @property {number | null} earliest  the oldest commit time, unix seconds
 * @property {number | null} latest    the newest commit time, unix seconds
 */

/**
 * Runs the log command in `root` and keeps its output.
 * @param {string} root
 * @param {(commits: number, bytes: number) => void} [progress] called as output arrives
 * @param {AbortSignal} [stop] ends git early; the promise then rejects with the code `stopped`
 * @param {ReturnType<typeof gitTool>} [tool]
 * @param {import('./period.js').Period} [period]  keeps only its commits
 * @returns {Promise<History>}
 */
export async function readHistory(root, progress, stop, tool, period) {
  /** @type {Buffer[]} */
  const chunks = [];
  const counter = new CommitCounter();
  let bytes = 0;
  const filter = period && new PeriodFilter(period);
  const keep = (/** @type {Buffer} */ chunk) => {
    chunks.push(chunk);
    bytes += chunk.length;
    counter.push(chunk);
  };
  await runLog(root, LOG_ARGS, (chunk) => {
    if (filter) filter.push(chunk).forEach(keep);
    else keep(chunk);
    progress?.(counter.commits, bytes);
  }, stop, tool);
  filter?.finish().forEach(keep);
  if (counter.commits === 0) throw period && filter?.seen ? notInPeriod(period) : noCommits();
  return { chunks, bytes, commits: counter.commits, earliest: counter.earliest, latest: counter.latest };
}

/**
 * Runs `git -C root <args>` with the isolation above and hands each chunk of its output to `data`. Resolves once git
 * has ended well; rejects with a GitError otherwise. A `data` that throws stops git and rejects with that error.
 * @param {string} root
 * @param {string[]} args
 * @param {(chunk: Buffer) => void} data
 * @param {AbortSignal} [stop] ends git early; the promise then rejects with the code `stopped`
 * @param {ReturnType<typeof gitTool>} [tool]
 * @returns {Promise<void>}
 */
export function runLog(root, args, data, stop, tool) {
  return new Promise((resolve, reject) => {
    const { file, cwd, env } = tool ?? gitTool(root);
    const git = spawn(file, ['-C', root, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    stop?.addEventListener('abort', () => git.kill(), { once: true });
    /** @type {unknown} */
    let failed = null;
    let stderr = '';
    git.stdout.on('data', (/** @type {Buffer} */ chunk) => {
      if (failed !== null) return;
      try {
        data(chunk);
      } catch (err) {
        failed = err;
        git.kill();
      }
    });
    git.stderr.setEncoding('utf8');
    git.stderr.on('data', (/** @type {string} */ text) => {
      if (stderr.length < 8192) stderr += text;
    });
    git.on('error', () => reject(gitMissing()));
    git.on('close', (status, signal) => {
      if (failed !== null) {
        reject(failed);
        return;
      }
      if (stop?.aborted || (signal && STOPS.has(signal))) {
        reject(stopped(stop?.aborted ? null : signal));
        return;
      }
      if (signal) {
        reject(new GitError('git_failed', `git log ended on ${signal} before it had read the history.\nRun "git log" in the repository to see what git says.`));
        return;
      }
      if (status !== 0) {
        const detail = stderr.trim().split('\n').pop() ?? '';
        if (/does not have any commits yet|bad default revision/.test(stderr)) {
          reject(noCommits());
        } else {
          reject(
            new GitError(
              'git_failed',
              `git log failed${detail ? `:\n  ${shown(detail)}` : ` (exit status ${status}).`}\nRun "git log" in the repository to see what git says.`,
            ),
          );
        }
        return;
      }
      resolve();
    });
  });
}

const USER = Buffer.from('user:');

/**
 * Counts commit headers (lines starting with `user:`) across chunk boundaries,
 * and keeps the oldest and newest commit time: the line after each header.
 */
export class CommitCounter {
  commits = 0;
  /** @type {number | null} */
  earliest = null;
  /** @type {number | null} */
  latest = null;
  /** How much of `user:` the current line matched so far; -1 once it cannot match. */
  #pos = 0;
  /** 0: any line, 1: the rest of a header line, 2: the time line after it. */
  #state = 0;
  #time = 0;
  /** Digits on the time line so far; -1 once it holds anything else. */
  #digits = 0;

  /** @param {Uint8Array} chunk */
  push(chunk) {
    let pos = this.#pos;
    let state = this.#state;
    let time = this.#time;
    let digits = this.#digits;
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      if (b === 10) {
        if (state === 2 && digits > 0) this.#seen(time);
        state = state === 1 ? 2 : 0;
        time = 0;
        digits = 0;
        pos = 0;
      } else if (state === 2) {
        if (digits >= 0 && b >= 48 && b <= 57) {
          time = time * 10 + (b - 48);
          digits++;
        } else {
          digits = -1;
        }
      } else if (pos >= 0) {
        if (b === USER[pos]) {
          pos++;
          if (pos === USER.length) {
            this.commits++;
            pos = -1;
            state = 1;
          }
        } else {
          pos = -1;
        }
      }
    }
    this.#pos = pos;
    this.#state = state;
    this.#time = time;
    this.#digits = digits;
  }

  /** @param {number} time */
  #seen(time) {
    if (this.earliest === null || time < this.earliest) this.earliest = time;
    if (this.latest === null || time > this.latest) this.latest = time;
  }
}
