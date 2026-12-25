// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// Up to 50 repository paths, to watch or to `pack`. No path is the current folder.

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { dayOf } from './period.js';

export function version() {
  return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
}

/** Where the command's source can be read: the public repository (package.json `repository`). */
export const SOURCE = 'https://github.com/joe-byounghern-kim/gource-online';

/** Most repositories one command takes. */
export const MAX_PACK = 50;

/** A label: one path segment of `[A-Za-z0-9._-]`, 1 to 64 characters, not `.` or `..`. */
export const LABEL = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The help text. `bold` marks its headings (in a terminal; plain text elsewhere).
 * @param {(s: string) => string} [bold]
 */
export function usage(bold = (s) => s) {
  return `${bold('Usage:')} gource-online [options] [repository]...
       gource-online pack [repository]... [pack options]

Go to your project folder, then run it with no path. Nothing is uploaded.

${bold('Examples:')}
  gource-online                    Watch this project in your browser
  gource-online pack               Save this project as one file in Downloads
  gource-online ../project         Watch another folder
  gource-online ../app ../api      Watch several projects together
  gource-online --since 2026-01-01 Watch this project from that day on
  gource-online pack ../app ../api Save several projects in one file

${bold('Options:')}
  --since <date>     Only commits from this day on, such as 2026-01-01
  --until <date>     Only commits up to this day, the day included
  --port <n>         Port on 127.0.0.1 (default: any free port)
  --no-open          Print the link instead of opening the browser
  --output <file>    Save the history of one repository to <file> and exit
  --force            Replace <file> if it is already there
  -h, --help         Show this help
  -v, --version      Show the version

${bold('Pack:')}
  Writes one file to read or upload yourself, from 1 to ${MAX_PACK} repositories:
  names, times, actions and paths, with AI co-author marks. No emails,
  subjects, commit hashes or file contents.
  --output <file>    Where to write it (default: your Downloads folder)
  --force            Replace <file> if it is already there
  --label <name>     The folder its lines go under, one per repository in
                     order (default: the repository's folder name).
                     Letters, digits, ".", "_" and "-", up to 64
  --anonymize        Write every author as author-<n>

Use a checkout and a PATH you trust: git reads the project's settings, and
npm can take its own from the folder it starts in.

Source (GPL-3.0-or-later):
${SOURCE}
`;
}

export const USAGE = usage();

/**
 * @typedef {object} Options
 * @property {'run' | 'pack' | 'help' | 'version'} action
 * @property {number} port
 * @property {boolean} open
 * @property {string | null} output      null: a browser, or for pack a new file in Downloads
 * @property {boolean} [force]           --force: replace the file `output` names
 * @property {string} [repository]       run: the one path
 * @property {string[]} [repositories]  pack: the paths, in order; run: only when there is more than one
 * @property {import('./period.js').Period} [period]  run: --since and --until
 * @property {string[]} [labels]        pack: one per repository, or none
 * @property {boolean} [anonymize]      pack: every author as `author-<n>`
 */

export class UsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * @param {string[]} argv  arguments after the command name
 * @returns {Options}
 */
export function parseOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        port: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        'no-open': { type: 'boolean' },
        output: { type: 'string' },
        label: { type: 'string', multiple: true },
        anonymize: { type: 'boolean' },
        force: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (err) {
    throw new UsageError(parseError(err));
  }
  const { values, positionals } = parsed;
  if (values.help) return { action: 'help', port: 0, open: true, output: null };
  if (values.version) return { action: 'version', port: 0, open: true, output: null };
  if (values.output !== undefined && values.output.trim() === '') {
    throw new UsageError('--output needs a file name, such as --output history.gitlog.');
  }
  if (values.force && values.output === undefined) throw new UsageError('--force goes with --output <file>, the file to replace.');
  if (positionals[0] === 'pack') return packOptions(positionals.slice(1), values);
  if (values.label !== undefined || values.anonymize) {
    throw new UsageError(`${values.label !== undefined ? '--label' : '--anonymize'} only goes with pack:\ngource-online pack <repository>... --output <file>.`);
  }
  if (positionals.some((path) => path.trim() === '')) throw new UsageError('A repository path is empty.\nLeave it out to watch the project you are in.');
  if (positionals.length > MAX_PACK) throw new UsageError(`Pass at most ${MAX_PACK} repositories, not ${positionals.length}.`);
  if (positionals.length > 1 && values.output !== undefined) {
    throw new UsageError('--output saves one repository. To save several in one file:\ngource-online pack <repository>... --output <file>.');
  }
  const period = periodOf(values.since, values.until);
  let port = 0;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) {
      throw new UsageError(`--port must be a number from 1 to 65535, not "${values.port}".`);
    }
  }
  return { action: 'run', port, open: !values['no-open'], output: values.output ?? null, ...(values.force ? { force: true } : {}), ...(period ? { period } : {}), ...(positionals.length > 1 ? { repositories: positionals } : positionals.length ? { repository: positionals[0] } : {}) };
}

/**
 * @param {string | undefined} since
 * @param {string | undefined} until
 * @returns {import('./period.js').Period | null}
 */
function periodOf(since, until) {
  const from = since === undefined ? null : dayOf(since);
  const to = until === undefined ? null : dayOf(until);
  for (const [option, text, day] of /** @type {const} */ ([['--since', since, from], ['--until', until, to]])) {
    if (text !== undefined && day === null) throw new UsageError(`${option} needs a date written as 2026-01-31, not "${text}".`);
  }
  if (from === null && to === null) return null;
  if (from && to && from.start >= to.end) throw new UsageError(`--since ${since} is after --until ${until}.`);
  return {
    from: from?.start ?? -Infinity,
    to: to?.end ?? Infinity,
    words: [from ? `from ${since}` : '', to ? `${from ? 'to' : 'up to'} ${until}` : ''].filter(Boolean).join(' '),
  };
}

/**
 * `pack [repository]...`: up to 50 paths, or the current folder; a label for each or none.
 * @param {string[]} paths
 * @param {{ port?: string, 'no-open'?: boolean, since?: string, until?: string, output?: string, label?: string[], anonymize?: boolean, force?: boolean }} values
 * @returns {Options}
 */
function packOptions(paths, values) {
  if (values.port !== undefined || values['no-open']) {
    throw new UsageError(`${values.port !== undefined ? '--port' : '--no-open'} does not go with pack, which serves nothing.`);
  }
  if (values.since !== undefined || values.until !== undefined) {
    throw new UsageError(`${values.since !== undefined ? '--since' : '--until'} does not go with pack, which saves the whole history.\nLeave out pack to watch a period.`);
  }
  if (paths.some((path) => path.trim() === '')) throw new UsageError('A repository path is empty.\nLeave it out to pack the project you are in.');
  if (paths.length > MAX_PACK) throw new UsageError(`pack takes at most ${MAX_PACK} repositories, not ${paths.length}.`);
  const labels = values.label ?? [];
  if (labels.length > 0 && labels.length !== (paths.length || 1)) {
    throw new UsageError(`Give one --label for each repository, in the same order (${paths.length || 1}),\nor none to use the folder names.`);
  }
  for (const [i, label] of labels.entries()) {
    const problem = labelProblem(label);
    if (problem) throw new UsageError(`The ${ordinal(i + 1)} --label ${problem}`);
  }
  return { action: 'pack', port: 0, open: false, output: values.output ?? null, repositories: paths, labels, anonymize: Boolean(values.anonymize), ...(values.force ? { force: true } : {}) };
}

/** @param {number} n */
function ordinal(n) {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] ?? 'th';
  return `${n}${suffix}`;
}

/**
 * Why `label` cannot be a label, or null when it can: the rest of a sentence about it. The value itself is never
 * repeated, so a token pasted by mistake is not printed back.
 * @param {string} label
 */
export function labelProblem(label) {
  if (!LABEL.test(label) || label === '.' || label === '..') {
    return 'is not allowed.\nUse 1 to 64 letters, digits, ".", "_" or "-" (not "." or ".." alone).';
  }
  if (/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]/.test(label)) return 'looks like a GitHub token. Choose another.';
  return null;
}

/**
 * Node's message for a mistake parseArgs found, in this command's words.
 * @param {unknown} err
 */
function parseError(err) {
  const message = err instanceof Error ? err.message : String(err);
  const code = /** @type {{ code?: string }} */ (err).code;
  const unknown = /^Unknown option '([^']+)'/.exec(message)?.[1];
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && unknown) return `Unknown option "${unknown}".`;
  const option = /^Option '(?:-\w, )?(--[^' ]+)/.exec(message)?.[1];
  if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && option) {
    if (/argument missing/.test(message)) {
      if (option === '--output') return '--output needs a file name, such as --output history.gitlog.';
      if (option === '--port') return '--port needs a number from 1 to 65535, such as --port 8080.';
      if (option === '--since' || option === '--until') return `${option} needs a date, such as ${option} 2026-01-31.`;
      return `${option} needs a value.`;
    }
    if (/does not take an argument/.test(message)) return `${option} does not take a value.`;
  }
  return message;
}
