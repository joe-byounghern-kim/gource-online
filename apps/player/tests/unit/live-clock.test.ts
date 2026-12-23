// SPDX-License-Identifier: GPL-3.0-or-later

// The live event's clock (viewer#252): catch-up in about a minute at most, then server time minus the delay at one
// second per second, never back.

import { test, expect } from '@playwright/test';
import { LiveClock } from '../../../../packages/viewer/src/live-clock';
import type { LivePageStatus } from '../../../../packages/viewer/src/worker/live-source';

const NOW = 1_800_000_000_000; // local time, unix ms
const S = NOW / 1000;

function page(over: Partial<LivePageStatus> = {}): LivePageStatus {
  return {
    epoch: 1, state: 'live', more: false, head: 0, after: 0, catchUpHead: 0, serverNow: NOW, receivedAt: NOW, poll: 2,
    gaps: 0, limit: false, firstTime: null, lastTime: null, ...over,
  };
}

test('a history of an hour replays in about a minute, then follows server time minus the delay', () => {
  const clock = new LiveClock();
  // Before the first page the engine's clock is held where it is.
  expect(clock.target(NOW)).toBe(Number.NEGATIVE_INFINITY);
  // The first page of three: the floor holds at the first item while the catch-up pages arrive.
  clock.page(page({ head: 300, after: 100, catchUpHead: 300, more: true, firstTime: S - 3600 }), NOW);
  expect(clock.phase(NOW)).toBe('loading');
  expect(clock.target(NOW + 500)).toBe(S - 3600);
  clock.page(page({ head: 300, after: 300, catchUpHead: 300, firstTime: S - 3600, serverNow: NOW + 1000, receivedAt: NOW + 1000 }), NOW + 1000);
  expect(clock.phase(NOW + 1000)).toBe('catching-up');
  // Real time is server time minus the poll interval plus one second.
  const real = (local: number) => local / 1000 - 3;
  const half = clock.target(NOW + 31_000);
  expect(half).toBeGreaterThan(S - 3600);
  expect(half).toBeLessThan(real(NOW + 31_000));
  // At most about a minute after the pages were in, it is live.
  expect(clock.target(NOW + 61_000)).toBeCloseTo(real(NOW + 61_000), 3);
  expect(clock.phase(NOW + 61_000)).toBe('live');
  const a = clock.target(NOW + 61_000);
  expect(clock.target(NOW + 62_000) - a).toBeCloseTo(1, 3);
});

test('a short history catches up in about its own length', () => {
  const clock = new LiveClock();
  clock.page(page({ head: 1, after: 1, catchUpHead: 1, firstTime: S - 13 }), NOW);
  // 10 s of history before real time (13 s back, minus the 3 s delay): caught up 10 s later.
  expect(clock.phase(NOW + 9_000)).toBe('catching-up');
  expect(clock.phase(NOW + 10_001)).toBe('live');
});

test('an event with nothing yet is live at once; the delay follows the interval', () => {
  const clock = new LiveClock();
  clock.page(page({ poll: 5 }), NOW);
  expect(clock.phase(NOW)).toBe('live');
  expect(clock.target(NOW)).toBeCloseTo(S - 6, 3);
});

test('the floor never goes back: a longer interval, a moved server-time estimate', () => {
  const clock = new LiveClock();
  clock.page(page(), NOW);
  const before = clock.target(NOW + 10_000);
  // The interval grows to 30 s: the delay grows, but the clock stays where it was until real time passes it.
  clock.page(page({ poll: 30, serverNow: NOW + 10_000, receivedAt: NOW + 10_000 }), NOW + 10_000);
  expect(clock.target(NOW + 10_000)).toBe(before);
  // The server's clock now reads 5 s earlier than it did.
  clock.page(page({ serverNow: NOW + 15_000, receivedAt: NOW + 20_000 }), NOW + 20_000);
  expect(clock.target(NOW + 20_000)).toBeGreaterThanOrEqual(before);
  let last = -Infinity;
  for (let t = NOW; t < NOW + 60_000; t += 250) {
    const value = clock.target(t);
    expect(value).toBeGreaterThanOrEqual(last);
    last = value;
  }
});

test('a reset starts the catch-up over; the end hands the clock back to the engine', () => {
  const clock = new LiveClock();
  clock.page(page({ head: 2, after: 2, catchUpHead: 2, firstTime: S - 600 }), NOW);
  clock.target(NOW + 120_000);
  clock.reset();
  // Until the new epoch's first page the clock is held: frames in between must not latch real time.
  expect(clock.target(NOW + 119_000)).toBe(Number.NEGATIVE_INFINITY);
  expect(clock.phase(NOW + 119_000)).toBe('loading');
  clock.page(page({ head: 1, after: 1, catchUpHead: 1, firstTime: S + 100, epoch: 2 }), NOW + 120_000);
  // The floor went back to the new epoch's first item (the engine's log was dropped), then catches up again.
  expect(clock.target(NOW + 120_000)).toBe(S + 100);
  expect(clock.phase(NOW + 120_000)).toBe('catching-up');
  expect(clock.target(NOW + 140_000)).toBeCloseTo(S + 137, 3);
  clock.end();
  expect(clock.target(NOW + 130_000)).toBeNaN();
  expect(clock.phase(NOW + 130_000)).toBe('off');
});
