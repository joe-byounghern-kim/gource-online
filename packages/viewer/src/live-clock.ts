// SPDX-License-Identifier: GPL-3.0-or-later

// The clock of a live event (viewer#252): the floor the engine's clock is
// held at (`GourceApp.set_live_clock`), from the pages' headers and the local
// wall clock.
//
// - Before the first page of an epoch (at the start, after a new epoch or a
//   lost page), the clock is held where it is (`-Infinity`: live, no floor).
// - Before the catch-up pages are in (every item up to the first page's
//   `Head`), the floor stays at the first item's time.
// - Catch-up then replays the event so far at an automatic speed that takes
//   about a minute at most (`LIVE_CATCH_UP_SECONDS`), shorter for a short
//   history, until it meets real time.
// - Live: server time minus the delay (the poll interval plus one second), at
//   one second per second.
// - The floor is the maximum of every value it took, so it never goes back:
//   not when the interval grows, after a reconnect, nor when the server-time
//   estimate moves.

import { LIVE_CATCH_UP_SECONDS, LIVE_DEFAULT_POLL_SECONDS, LIVE_MAX_POLL_SECONDS, LIVE_MIN_POLL_SECONDS } from '@gource-online/protocol';
import type { LivePageStatus } from './worker/protocol';

export type LiveClockPhase = 'loading' | 'catching-up' | 'live' | 'off';

export class LiveClock {
  /** Server time minus local time, ms; null before the first page. */
  private offsetMs: number | null = null;
  private delaySeconds = LIVE_DEFAULT_POLL_SECONDS + 1;
  /** The first item's received second in this epoch. */
  private start: number | null = null;
  /** Local time the catch-up pages were all in, and the replay speed from then (event seconds per second). */
  private caughtAt: number | null = null;
  private speed = 1;
  private floor = Number.NEGATIVE_INFINITY;
  private live = false;
  private ended = false;
  /** No page of this epoch yet: hold the clock. */
  private waiting = true;

  /** Takes a page's status; `local` is the local time now (unix ms). */
  page(page: LivePageStatus, local: number): void {
    this.waiting = false;
    this.offsetMs = page.serverNow - page.receivedAt;
    const poll = Math.min(LIVE_MAX_POLL_SECONDS, Math.max(LIVE_MIN_POLL_SECONDS, page.poll));
    this.delaySeconds = poll + 1;
    if (this.start === null && page.firstTime !== null) this.start = page.firstTime;
    if (this.caughtAt === null && page.after >= page.catchUpHead) {
      this.caughtAt = local;
      const span = this.start === null ? 0 : this.realTime(local) - this.start;
      if (span <= 0) this.live = true;
      else {
        // Meets real time after `length` seconds: the history's span plus what real time moves meanwhile.
        const length = Math.min(LIVE_CATCH_UP_SECONDS, Math.max(1, span));
        this.speed = (span + length) / length;
      }
    }
  }

  /** A new epoch, or a lost page: the log starts over, and so does the clock. */
  reset(): void {
    this.start = null;
    this.caughtAt = null;
    this.speed = 1;
    this.floor = Number.NEGATIVE_INFINITY;
    this.live = false;
    this.waiting = true;
  }

  /** The log is closed: the engine's clock is its own again. */
  end(): void {
    this.ended = true;
  }

  phase(local: number): LiveClockPhase {
    if (this.ended) return 'off';
    if (this.waiting || this.offsetMs === null || this.caughtAt === null) return 'loading';
    this.target(local);
    return this.live ? 'live' : 'catching-up';
  }

  /**
   * The floor for the engine now (`set_live_clock`): NaN once the log is closed; `-Infinity` (hold the clock where it
   * is) before an epoch's first page, so the engine neither runs ahead on its own clock nor latches real time.
   */
  target(local: number): number {
    if (this.ended) return Number.NaN;
    if (this.waiting || this.offsetMs === null) return Number.NEGATIVE_INFINITY;
    const real = this.realTime(local);
    let value: number;
    if (this.start === null) value = real;
    else if (this.caughtAt === null) value = this.start;
    else if (this.live) value = real;
    else {
      value = this.start + (this.speed * (local - this.caughtAt)) / 1000;
      if (value >= real) {
        this.live = true;
        value = real;
      }
    }
    this.floor = Math.max(this.floor, value);
    return this.floor;
  }

  /** Server time minus the delay, in unix seconds. */
  private realTime(local: number): number {
    return (local + (this.offsetMs ?? 0)) / 1000 - this.delaySeconds;
  }
}
