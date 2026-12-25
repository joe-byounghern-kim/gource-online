// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// `gource-online pack`: an upload file from one or more local repositories
// (docs/features/upload-file.md in the source). One line per file change,
// `time|author|A/M/D|/<label>/<path>`, with the AI marks the player shows. No
// emails, subjects, commit hashes, file modes or other trailers: git is not
// asked for subjects at all, and emails and trailers are read in memory only to
// recognise AI agents.

import { randomBytes } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { basename } from 'node:path';

import { aiField, classifyMeta } from './ai.js';
import { MAX_PACK, labelProblem } from './args.js';
import { claimName } from './file.js';
import { GitError, noCommits, runLog } from './git.js';
import { within } from './period.js';

/** The upload file format this command writes. */
export const UPLOAD_VERSION = 1;
/** The first word of an upload file's first line. */
export const UPLOAD_MAGIC = '#gource-online-upload';
/** Most repositories in one file. */
export const MAX_REPOSITORIES = MAX_PACK;
/** Longest path a line may carry, `/<label>/` included (UTF-16 code units). */
export const MAX_PATH = 4096;
/** Longest author name written as it is (UTF-16 code units); a longer one is numbered. */
export const MAX_AUTHOR = 128;
/** What a model may hold, decoded: the hosted artifact rule. The engine's model grammars always fit it. */
const MODEL = /^[A-Za-z0-9 ._:/+,-]{1,64}$/;

/**
 * What git prints for each commit, one field per line: the shown author name (after .mailmap), the commit time, the
 * recorded author and committer identities, and the AI trailers on one line. No subject (`%s`), body or hash.
 */
export const PACK_FORMAT =
  'user:%aN%n%ct%n%an%n%ae%n%cn%n%ce%n%(trailers:key=Co-authored-by,key=Made-with,unfold,separator=%x1f)';

/**
 * `git log` arguments for `pack`. `-z` ends every path with a NUL instead of quoting it, so any file name reads back
 * as it is.
 */
export const PACK_ARGS = [
  '-c',
  'core.quotepath=off',
  'log',
  '--reverse',
  '--raw',
  '-z',
  '--encoding=UTF-8',
  '--no-renames',
  '--no-show-signature',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  `--pretty=format:${PACK_FORMAT}`,
];

/** Token-shaped text (GitHub tokens), which no line may carry. */
const TOKEN = /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]/;
/** C0 and C1 controls, DEL, the line and paragraph separators, and bidirectional controls. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069|\\]/g;
/** One raw entry's status: `:<mode> <mode> <hash> <hash> <status>`. */
const RAW = /^:[0-7]+ [0-7]+ [0-9a-f]+(?:\.\.\.)? [0-9a-f]+(?:\.\.\.)? ([A-Z])[0-9]*$/;

/** @param {string} label */
export function isLabel(label) {
  return labelProblem(label) === null;
}

/**
 * The label a repository gets without `--label`: its folder name, with each run of other characters as `-`.
 * `project` when nothing usable is left, such as a name with no Latin letter or digit.
 * @param {string} root
 */
export function defaultLabel(root) {
  const name = basename(root);
  if (isLabel(name)) return name;
  const made = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return isLabel(made) ? made : 'project';
}

/**
 * A label for each repository, in order: its default one, numbered (`api-2`) when an earlier one has it. No number
 * takes a name another repository has by itself.
 * @param {string[]} roots
 */
export function distinctLabels(roots) {
  const wanted = roots.map(defaultLabel);
  const taken = new Set(wanted.map((label) => label.toLowerCase()));
  const used = new Set();
  return wanted.map((label) => {
    let own = label;
    for (let n = 2; used.has(own.toLowerCase()) || (own !== label && taken.has(own.toLowerCase())); n++) {
      own = `${label.slice(0, 64 - `-${n}`.length)}-${n}`;
    }
    used.add(own.toLowerCase());
    return own;
  });
}

/**
 * Whether an author name is written as `author-<n>` instead: a name with `@`, `|`, `%`, `/` or `\\`, a control,
 * separator or bidirectional character, token-shaped text, white space (JavaScript's `trim` set) at either end, or
 * more than 128 UTF-16 code units; an empty one; or a reserved form (`self`, `contributor-…`, `unknown-…`,
 * `author-…`, compared without case).
 * @param {string} name
 */
export function needsNumber(name) {
  const plain = name.trim().toLowerCase();
  return (
    plain === '' ||
    name.length > MAX_AUTHOR ||
    plain !== name.toLowerCase() ||
    /[@|%/\\]/.test(name) ||
    UNSAFE_CHARS.test(name) ||
    TOKEN.test(name) ||
    plain === 'self' ||
    plain.startsWith('contributor-') ||
    plain.startsWith('unknown-') ||
    plain.startsWith('author-')
  );
}

/**
 * @typedef {object} Commit
 * @property {number} time   unix seconds
 * @property {string} name   the author as shown (`%aN`)
 * @property {string} ai     the `ai=` field, or ''
 * @property {string[]} files `<A|M|D>/<label>/<path>`, ready for a line
 */

/**
 * @typedef {object} Packed
 * @property {string} label
 * @property {string} root
 * @property {Commit[]} commits  commits with at least one line, in git's order
 * @property {number} lines
 * @property {number} headers  commits git printed, merges and empty ones included, in the period if there is one
 * @property {number} omitted  file changes left out: their path cannot be carried
 */

/**
 * Reads `git log -z` output, chunk by chunk, into commits under `/<label>/`.
 *
 * NUL-separated, the output is: a header (the PACK_FORMAT lines, then, for a commit with files, a newline and the
 * first entry's status), then for each file its path and the next entry's status, and an empty field between
 * commits. A merge has no entries; its header is followed by the next header.
 */
export class PackParser {
  /** @param {string} label @param {import('./period.js').Period} [period] keeps only its commits */
  constructor(label, period) {
    this.label = label;
    this.period = period;
    /** Commits read, in the period or not. */
    this.seen = 0;
    /** @type {Commit[]} */
    this.commits = [];
    this.headers = 0;
    this.lines = 0;
    this.omitted = 0;
    /** @type {Commit | null} */
    this.commit = null;
    /** @type {'A' | 'M' | 'D' | null} the status waiting for its path */
    this.kind = null;
    /** @type {Buffer[]} a field that started in an earlier chunk */
    this.partial = [];
    // A leading U+FEFF is part of a name or path, not a byte order mark.
    this.decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    let start = 0;
    for (let nul = chunk.indexOf(0, start); nul >= 0; nul = chunk.indexOf(0, start)) {
      const piece = chunk.subarray(start, nul);
      this.#field(this.partial.length ? Buffer.concat([...this.partial, piece]) : piece);
      this.partial = [];
      start = nul + 1;
    }
    if (start < chunk.length) this.partial.push(Buffer.from(chunk.subarray(start)));
  }

  /** Ends the input. */
  finish() {
    if (this.partial.length) this.#field(Buffer.concat(this.partial));
    this.partial = [];
    if (this.kind !== null) this.#broken('an entry without its path');
    this.#end();
  }

  /** @param {Buffer} bytes */
  #field(bytes) {
    if (this.kind !== null) {
      this.#file(this.kind, this.decoder.decode(bytes));
      this.kind = null;
      return;
    }
    if (bytes.subarray(0, 5).equals(USER)) {
      this.#header(bytes);
      return;
    }
    const text = this.decoder.decode(bytes);
    if (text === '') {
      this.#end();
      return;
    }
    if (text.startsWith(':')) {
      if (this.commit === null && this.seen === 0) this.#broken('an entry before any commit');
      this.kind = status(text) ?? this.#broken('an entry it does not know');
      return;
    }
    this.#broken('a field it does not know');
  }

  /**
   * A commit's header, as bytes: the identities and trailers go to the AI classifier as git wrote them.
   * @param {Buffer} bytes
   */
  #header(bytes) {
    this.#end();
    /** @type {Buffer[]} */
    const lines = [];
    let start = 0;
    for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, start)) {
      lines.push(bytes.subarray(start, nl));
      start = nl + 1;
    }
    lines.push(bytes.subarray(start));
    if (lines.length !== 7 && lines.length !== 8) this.#broken('a commit header it does not know');
    const [user, time, an, ae, cn, ce, trailers, first] = lines;
    this.seen++;
    const name = this.decoder.decode(user.subarray(USER.length));
    const sep = Buffer.of(0x1f);
    const credits = classifyMeta(Buffer.concat([an, sep, ae, sep, cn, sep, ce, sep, trailers]), name);
    const clock = this.decoder.decode(time);
    const seconds = /^[0-9]{1,15}$/.test(clock) ? Number(clock) : 0;
    const included = this.period === undefined || (seconds > 0 && within(this.period, seconds));
    if (included) this.headers++;
    // Gource skips a commit without a time.
    this.commit = included && seconds > 0 ? { time: seconds, name, ai: credits ? aiField(withoutTokens(credits)) : '', files: [] } : null;
    if (first !== undefined) {
      this.kind = status(this.decoder.decode(first)) ?? this.#broken('an entry it does not know');
    }
  }

  /**
   * @param {'A' | 'M' | 'D'} kind
   * @param {string} path  relative to the repository's top folder
   */
  #file(kind, path) {
    if (this.commit === null) return;
    const line = `/${this.label}/${path.replace(UNSAFE_PATH_CHARS, '_')}`;
    const segments = path.split('/');
    if (segments.some((s) => s === '' || s === '.' || s === '..') || line.length > MAX_PATH || TOKEN.test(line)) {
      this.omitted++;
      return;
    }
    this.commit.files.push(kind + line);
    this.lines++;
  }

  #end() {
    if (this.commit !== null && this.commit.files.length > 0) this.commits.push(this.commit);
    this.commit = null;
  }

  /**
   * @param {string} what
   * @returns {never}
   */
  #broken(what) {
    throw new GitError('git_failed', `git printed ${what}, so the history could not be packed.\nRun "git log" in the repository to see what git says.`);
  }
}

const USER = Buffer.from('user:');

/**
 * Credits without token-shaped models, or models outside `[A-Za-z0-9 ._:/+,-]{1,64}`: such a model is left out, and the credit kept without it unless the same
 * kind and agent has another model.
 * @param {import('./ai.js').Credit[]} credits
 */
export function withoutTokens(credits) {
  /** @type {import('./ai.js').Credit[]} */
  const out = [];
  for (const c of credits) {
    const credit = c.model !== null && (TOKEN.test(c.model) || !MODEL.test(c.model)) ? { ...c, model: null } : c;
    if (!out.some((o) => o.kind === credit.kind && o.agent === credit.agent && o.model === credit.model)) out.push(credit);
  }
  // Canonical again: no bare credit beside the same kind and agent with a model.
  return out.filter((c) => c.model !== null || !out.some((o) => o.model !== null && o.kind === c.kind && o.agent === c.agent));
}

/**
 * The action of a raw entry: `A`, `D`, or `M` for every other status, as Gource reads them.
 * @param {string} text
 * @returns {'A' | 'M' | 'D' | null}
 */
function status(text) {
  const letter = RAW.exec(text)?.[1];
  if (letter === undefined) return null;
  return letter === 'A' || letter === 'D' ? letter : 'M';
}

/**
 * Reads one repository's history for an upload file, or to be watched with others.
 * @param {string} root
 * @param {string} label
 * @param {(commits: number, bytes: number) => void} [progress]
 * @param {AbortSignal} [stop]
 * @param {Parameters<typeof runLog>[4]} [tool]
 * @param {import('./period.js').Period} [period]
 * @returns {Promise<Packed>}  with a period, `headers` is 0 when no commit is in it
 */
export async function readPack(root, label, progress, stop, tool, period) {
  const parser = new PackParser(label, period);
  let bytes = 0;
  await runLog(root, PACK_ARGS, (chunk) => {
    bytes += chunk.length;
    parser.push(chunk);
    progress?.(parser.headers, bytes);
  }, stop, tool);
  parser.finish();
  if (parser.seen === 0) throw noCommits();
  return { label, root, commits: parser.commits, lines: parser.lines, headers: parser.headers, omitted: parser.omitted };
}

/**
 * The first line: the format version, then each repository's label and line count, in the order given.
 * @param {Pick<Packed, 'label' | 'lines'>[]} repos
 */
export function header(repos) {
  return [UPLOAD_MAGIC, `v${UPLOAD_VERSION}`, ...repos.map((r) => `${r.label}=${r.lines}`)].join(' ');
}

/**
 * @typedef {object} Written
 * @property {number} bytes
 * @property {number} lines    change lines, the header not counted
 * @property {number} authors  distinct authors in the file
 * @property {number} renamed  distinct authors written as `author-<n>`
 */

/**
 * The upload file's text, in pieces: the header, then every line in time order across repositories. A commit's lines
 * stay together; within a repository commits keep git's order, and a tie in time goes to the repository given first.
 * @param {Packed[]} repos
 * @param {{ anonymize?: boolean }} [options]
 * @param {Written} [written] filled in as the text is produced
 * @returns {Generator<string>}
 */
export function* uploadText(repos, { anonymize = false } = {}, written = { bytes: 0, lines: 0, authors: 0, renamed: 0 }) {
  /** @type {Map<string, string>} */
  const authors = new Map();
  let numbered = 0;
  /** @param {string} name */
  const author = (name) => {
    let shownAs = authors.get(name);
    if (shownAs === undefined) {
      shownAs = anonymize || needsNumber(name) ? `author-${++numbered}` : name;
      authors.set(name, shownAs);
    }
    return shownAs;
  };
  /** @param {string} text */
  const piece = (text) => {
    written.bytes += Buffer.byteLength(text);
    return text;
  };
  yield piece(`${header(repos)}\n`);
  const next = repos.map(() => 0);
  /** @type {string[]} */
  let batch = [];
  for (;;) {
    let pick = -1;
    for (let i = 0; i < repos.length; i++) {
      const commit = repos[i].commits[next[i]];
      if (commit !== undefined && (pick < 0 || commit.time < repos[pick].commits[next[pick]].time)) pick = i;
    }
    if (pick < 0) break;
    const commit = repos[pick].commits[next[pick]++];
    const name = author(commit.name);
    commit.files.forEach((file, i) => {
      const meta = i === 0 && commit.ai ? `||${commit.ai}` : '';
      batch.push(`${commit.time}|${name}|${file[0]}|${file.slice(1)}${meta}\n`);
    });
    written.lines += commit.files.length;
    if (batch.length >= 4096) {
      yield piece(batch.join(''));
      batch = [];
    }
  }
  if (batch.length) yield piece(batch.join(''));
  written.authors = authors.size;
  written.renamed = numbered;
}

/**
 * Writes the upload file: first to a new file beside it, readable by its owner only, which then takes the name `file`.
 * A failure or `stop` leaves no partial file behind.
 * @param {string} file
 * @param {Packed[]} repos
 * @param {{ anonymize?: boolean, force?: boolean }} [options]  `force`: replace a file already there
 * @param {AbortSignal} [stop]
 * @returns {Promise<Written>}
 */
export async function writeUpload(file, repos, options, stop) {
  /** @type {Written} */
  const written = { bytes: 0, lines: 0, authors: 0, renamed: 0 };
  const temp = `${file}.${randomBytes(6).toString('hex')}.partial`;
  const handle = await open(temp, 'wx', 0o600);
  let done = false;
  try {
    try {
      for (const text of uploadText(repos, options, written)) {
        if (stop?.aborted) throw new GitError('stopped', '');
        // writeFile writes all of it or fails; write() may write part and say so only in its result.
        await handle.writeFile(text);
      }
    } finally {
      await handle.close();
    }
    if (stop?.aborted) throw new GitError('stopped', '');
    if (options?.force) await rename(temp, file);
    else await claimName(temp, file);
    done = true;
  } finally {
    if (!done) await unlink(temp).catch(() => {});
  }
  return written;
}
