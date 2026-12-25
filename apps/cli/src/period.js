// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// `--since` and `--until`: whole days in this computer's time zone, compared with the time a commit plays at (the
// committer's). The command filters what git prints: git's own --since reads a bare date as that day at the present
// time of day, and stops at the first old commit, so newer ones behind a wrong clock would go missing.

/**
 * @typedef {object} Period
 * @property {number} from   the first second in it (-Infinity: no start)
 * @property {number} to     the first second after it (Infinity: no end)
 * @property {string} words  `from 2026-01-01`, `up to 2026-12-31` or `from 2026-01-01 to 2026-12-31`
 */

/**
 * When a day `YYYY-MM-DD` starts here, and when the next one does (unix seconds), or null when there is no such day.
 * A day with a clock change is 23 or 25 hours long.
 * @param {string} text
 */
export function dayOf(text) {
  const parts = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
  if (!parts) return null;
  const [year, month, date] = parts.slice(1).map(Number);
  const start = new Date(year, month - 1, date);
  if (year < 1970 || start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== date) return null;
  return { start: start.getTime() / 1000, end: new Date(year, month - 1, date + 1).getTime() / 1000 };
}

/**
 * @param {Period | undefined} period
 * @param {number} time  unix seconds
 */
export function within(period, time) {
  return period === undefined || (time >= period.from && time < period.to);
}

const USER = Buffer.from('user:');
const NEWLINE = 10;

/**
 * Keeps the commits of a `git log` output (git.js, LOG_ARGS) that are in the period, byte for byte: from a header
 * line (`user:…`) to the next, by the time on the line after it.
 */
export class PeriodFilter {
  /** Commits read so far, kept or not. */
  seen = 0;
  /** @type {Buffer} what waits for the rest of its line, or a header for its time */
  #rest = Buffer.alloc(0);
  #keep = false;

  /** @param {Period} period */
  constructor(period) {
    this.period = period;
  }

  /**
   * @param {Buffer} chunk
   * @returns {Buffer[]} what to keep of the output so far
   */
  push(chunk) {
    const bytes = this.#rest.length ? Buffer.concat([this.#rest, chunk]) : chunk;
    /** @type {Buffer[]} */
    const kept = [];
    let run = 0; // where the commit being read starts in `bytes`
    let line = 0;
    for (let end = bytes.indexOf(NEWLINE); end >= 0; end = bytes.indexOf(NEWLINE, line)) {
      if (bytes.subarray(line, line + USER.length).equals(USER)) {
        const next = bytes.indexOf(NEWLINE, end + 1);
        if (next < 0) break;
        if (this.#keep && line > run) kept.push(bytes.subarray(run, line));
        run = line;
        this.seen++;
        // As pack reads it: anything but digits is no time, and in no period.
        const time = bytes.toString('latin1', end + 1, next);
        this.#keep = /^[0-9]{1,15}$/.test(time) && within(this.period, Number(time));
        end = next;
      }
      line = end + 1;
    }
    if (this.#keep && line > run) kept.push(bytes.subarray(run, line));
    this.#rest = Buffer.from(bytes.subarray(line));
    return kept;
  }

  /** @returns {Buffer[]} the last line, when it is kept */
  finish() {
    const rest = this.#rest;
    this.#rest = Buffer.alloc(0);
    return this.#keep && rest.length ? [rest] : [];
  }
}
