// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// What the command prints as it works, in two forms.
//
// In a terminal that takes colour and can draw the marks, each step shows its
// state: a spinner while git runs, a green tick when the history is read, a
// green dot while the server runs, a red cross for what went wrong.
//
// Anywhere else (piped or redirected, NO_COLOR, FORCE_COLOR=0, TERM=dumb, a
// console without Unicode) it is the plain ASCII text that scripts and the
// README rely on, and that text does not change with the marks.
//
// Every link and every saved path is alone on its line, with no punctuation and no
// colour, in either form. A terminal known to open links also gets them as links
// (OSC 8, style.js useLinks); piped output never holds an escape code.

import { pathToFileURL } from 'node:url';

import { SOURCE } from './args.js';
import { PLAYER_PAGE, revealCommand } from './file.js';
import { linker, shown, style, useColor, useLinks, useUnicode } from './style.js';

/**
 * @typedef {{ write(s: string): unknown, isTTY?: boolean, columns?: number }} Stream
 */

/**
 * @typedef {object} Reading
 * @property {(commits: number, bytes: number) => void} progress  as git's output arrives
 * @property {(summary: string) => void} done    the history was read: what it holds
 * @property {() => void} failed                 it was not: an error follows
 */

/**
 * @typedef {object} Report
 * @property {(version: string) => void} intro
 * @property {(notice: string[]) => void} privacy  a heading, then its points (main.js, privacyNotice)
 * @property {(root: string) => Reading} reading
 * @property {(line: string) => void} note       one line under what was read
 * @property {(file: string) => void} saved      --output wrote the history to `file`
 * @property {(packed: Packed) => void} packed    pack wrote the upload file
 * @property {(server: { url: string, port: number }, how: 'opened' | 'link' | 'ssh', hosted: string) => void} serving
 * @property {() => void} stopped                Ctrl+C, while it reads or while it serves
 * @property {(usage: (bold: (s: string) => string) => string) => void} help
 */

/**
 * @typedef {object} Packed
 * @property {string} file
 * @property {number} bytes
 * @property {number} lines
 * @property {{ label: string, lines: number }[]} labels
 * @property {number} authors
 * @property {number} renamed     authors written as `author-<n>`
 * @property {boolean} anonymized every author was
 * @property {number} omitted     file changes left out
 */

/**
 * What pack says of the file it wrote: how big, the labels, the authors it renamed and what it left out.
 * @param {Packed} p
 * @returns {string[]}
 */
export function packedLines(p) {
  const repos = p.labels.length === 1 ? '1 repository' : `${p.labels.length} repositories`;
  const lines = (/** @type {number} */ n) => `${count(n)} ${n === 1 ? 'line' : 'lines'}`;
  const authors = p.authors === 1 ? '1 author' : `${count(p.authors)} authors`;
  return [
    `Packed ${repos}`,
    `  ${size(p.bytes)}, ${lines(p.lines)}`,
    `  Labels: ${p.labels.map((l) => `${l.label} (${lines(l.lines)})`).join(', ')}`,
    p.anonymized
      ? `  Authors: ${authors}, all written as author-<n>`
      : `  Authors: ${authors}, ${count(p.renamed)} written as author-<n> (emails, reserved or unsafe names)`,
    ...(p.omitted > 0 ? [`  Left out: ${count(p.omitted)} file ${p.omitted === 1 ? 'change' : 'changes'} whose path the file cannot carry`] : []),
  ];
}

/**
 * Where the file is, how to see it in its folder, and the one next step. `link` writes a link.
 * @param {string} file
 * @param {NodeJS.Platform} platform
 * @param {ReturnType<typeof linker>} link
 * @returns {string[]}
 */
export function fileLines(file, platform, link) {
  const reveal = revealCommand(file, platform);
  return [
    link(pathToFileURL(file).href, shown(file)),
    '',
    ...(reveal ? ['See it in its folder:', reveal, ''] : []),
    'Nothing is uploaded. To watch it, open the file here:',
    link(PLAYER_PAGE),
  ];
}

/** Erases the line the cursor is on and returns to its start. */
const CLEAR_LINE = '\r\x1b[2K';
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const FRAME_MS = 80;

/**
 * Whether `stream` gets the form with marks.
 * @param {Stream} stream
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} [platform]
 */
export function useMarks(stream, env, platform = process.platform) {
  return useColor(stream, env) && useUnicode(env, platform);
}

/** @param {number} n */
export function count(n) {
  return n.toLocaleString('en-US');
}

/** @param {number} bytes */
export function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** @param {number} commits @param {number} bytes */
function counts(commits, bytes) {
  return `${commits === 1 ? '1 commit' : `${count(commits)} commits`}, ${size(bytes)}`;
}

/**
 * @param {Stream} stream  standard output
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} [platform]
 * @returns {Report}
 */
export function reporter(stream, env, platform = process.platform) {
  const link = linker(useLinks(stream, env));
  return useMarks(stream, env, platform) ? marked(stream, link, platform) : plain(stream, env, link, platform);
}

/**
 * The plain form. In a terminal a few headings are bold, the last line is dim
 * and the counts update in place; piped, only the final count line is written.
 * @param {Stream} stream
 * @param {NodeJS.ProcessEnv} env
 * @param {ReturnType<typeof linker>} link
 * @param {NodeJS.Platform} platform
 * @returns {Report}
 */
function plain(stream, env, link, platform) {
  const s = style(useColor(stream, env));
  const say = (/** @type {string} */ line = '') => stream.write(`${line}\n`);
  const live = Boolean(stream.isTTY);
  return {
    intro(version) {
      say(s.bold(`gource-online ${version}`));
      say();
    },
    privacy([heading, ...points]) {
      say(s.bold(heading));
      for (const point of points) say(point);
      say();
      say('Inspect the code:');
      say(link(SOURCE));
      say();
    },
    reading(root) {
      say(`Reading the history of ${shown(root)}`);
      /** The longest count line drawn in place so far. */
      let width = 0;
      let last = 0;
      return {
        progress(commits, bytes) {
          const now = Date.now();
          if (!live || now - last < 100) return;
          last = now;
          const line = `  ${counts(commits, bytes)}`;
          width = Math.max(width, line.length);
          stream.write(`\r${line}`);
        },
        done(summary) {
          stream.write(`${live ? '\r' : ''}${`  ${summary}`.padEnd(width)}\n`);
        },
        failed() {
          if (width > 0) stream.write('\n'); // end the count line drawn in place
        },
      };
    },
    note(line) {
      say(`  ${line}`);
    },
    saved(file) {
      say();
      say('Saved the history to:');
      for (const line of fileLines(file, platform, link)) say(line);
    },
    packed(packed) {
      const [first, ...rest] = packedLines(packed);
      say();
      say(first);
      for (const line of rest) say(line);
      say();
      say('Saved to:');
      for (const line of fileLines(packed.file, platform, link)) say(line);
    },
    serving(server, how, hosted) {
      say();
      say(s.bold('Gource is running at:'));
      say();
      say(`  ${link(server.url)}`);
      say();
      if (how === 'ssh') {
        say('This looks like an SSH session, so the link works on this machine only.');
        say('To open it on your computer, forward the port from there:');
        say();
        say(`  ssh -L ${server.port}:127.0.0.1:${server.port} <this host>`);
        say();
        say('Or stop this and save the history to a file with --output history.gitlog.');
        say('Press Ctrl+C to stop.');
      } else if (how === 'opened') {
        say('Opening it in your browser. Press Ctrl+C to stop.');
      } else {
        say('Open the link in your browser. Press Ctrl+C to stop.');
      }
      say();
      say(s.dim('Public repositories and sign-in features:'));
      say(link(hosted));
    },
    stopped() {},
    help(usage) {
      stream.write(usage(s.bold));
    },
  };
}

/**
 * The form with marks, two columns in from the edge.
 * @param {Stream} stream
 * @param {ReturnType<typeof linker>} link
 * @param {NodeJS.Platform} platform
 * @returns {Report}
 */
function marked(stream, link, platform) {
  const s = style(true);
  /** Whether the cursor is at the start of an empty line already: where the spinner was erased. */
  let fresh = false;
  const say = (/** @type {string} */ line = '') => stream.write(line === '' ? '\n' : `  ${line}\n`);
  return {
    intro(version) {
      say();
      say(`${s.cyan('◆')} ${s.bold('Gource Online')} ${s.dim(version)}`);
      say();
    },
    privacy([heading, ...points]) {
      say(s.bold(heading));
      for (const point of points) say(`${s.dim('•')} ${point.replace(/^\s*- /, '')}`);
      say();
      say(s.dim('Inspect the code:'));
      say(link(SOURCE));
      say();
    },
    reading(root) {
      let text = '';
      let frame = 0;
      // One short line that fits the terminal's width: a line that wrapped could not be erased. The counts are
      // shown whole or not at all, and only a very narrow terminal cuts the words.
      const draw = () => {
        const room = Math.max(0, (stream.columns || 80) - 5);
        const label = 'Reading the history…'.slice(0, room);
        const rest = text.length <= room - label.length - 1 ? text : '';
        stream.write(`${CLEAR_LINE}  ${s.cyan(FRAMES[frame])} ${label}${rest ? ` ${s.dim(rest)}` : ''}`);
        frame = (frame + 1) % FRAMES.length;
      };
      draw();
      const timer = setInterval(draw, FRAME_MS);
      timer.unref();
      return {
        progress(commits, bytes) {
          text = counts(commits, bytes);
        },
        done(summary) {
          clearInterval(timer);
          stream.write(CLEAR_LINE);
          say(`${s.green('✓')} Read the history of ${shown(root)}`);
          say(`  ${s.bold(summary)}`);
        },
        failed() {
          clearInterval(timer);
          stream.write(CLEAR_LINE);
          fresh = true;
        },
      };
    },
    note(line) {
      say(`  ${line}`);
    },
    saved(file) {
      say();
      say(`${s.green('✓')} Saved the history to:`);
      for (const line of fileLines(file, platform, link)) say(line);
    },
    packed(packed) {
      const [first, ...rest] = packedLines(packed);
      say();
      say(`${s.green('✓')} ${first}`);
      for (const line of rest) say(line);
      say();
      say('Saved to:');
      for (const line of fileLines(packed.file, platform, link)) say(line);
    },
    serving(server, how, hosted) {
      say();
      say(`${s.green('●')} ${s.bold('Gource is running at:')}`);
      say();
      say(link(server.url));
      say();
      const stop = `Press ${s.bold('Ctrl+C')} to stop.`;
      if (how === 'ssh') {
        say(`${s.yellow('!')} This looks like an SSH session, so the link works on this machine only.`);
        say('  To open it on your computer, forward the port from there:');
        say();
        say(`  ssh -L ${server.port}:127.0.0.1:${server.port} <this host>`);
        say();
        say('  Or stop this and save the history to a file with --output history.gitlog.');
        say(`  ${stop}`);
      } else if (how === 'opened') {
        say(`Opening it in your browser. ${stop}`);
      } else {
        say(`Open the link in your browser. ${stop}`);
      }
      say();
      say(s.dim('Public repositories and sign-in features:'));
      say(link(hosted));
    },
    stopped() {
      // Over the ^C the terminal echoed, one empty line below what came before.
      stream.write(CLEAR_LINE);
      if (!fresh) say();
      say(s.dim('○ Stopped.'));
    },
    help(usage) {
      stream.write(usage(s.bold));
    },
  };
}

/**
 * Says what went wrong on standard error: what happened on the first line,
 * what to do next below it.
 * @param {Stream} stream  standard error
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} [platform]
 * @returns {(message: string) => void}
 */
export function failure(stream, env, platform = process.platform) {
  const s = style(useColor(stream, env));
  if (useMarks(stream, env, platform)) {
    return (message) => {
      const [first, ...rest] = message.split('\n');
      stream.write(`  ${s.red('✗')} ${s.bold(first)}\n${rest.map((line) => `    ${line}\n`).join('')}`);
    };
  }
  return (message) => {
    const [first, ...rest] = message.split('\n');
    stream.write(`${s.red('gource-online:')} ${first}\n${rest.map((line) => `${line}\n`).join('')}`);
  };
}
