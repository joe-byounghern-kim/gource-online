// SPDX-License-Identifier: GPL-3.0-or-later

// The player's events for the page that opened or embeds it (src/events.ts): where they go, and what they carry.

import { expect, test } from '@playwright/test';

import { PlaybackEvents, failureCode, roughCount, senderEvents } from '../../src/events';

function fakeWindow() {
  const posted: { message: unknown; origin: string }[] = [];
  return { posted, win: { postMessage: (message: unknown, origin: string) => posted.push({ message, origin }) } as unknown as Window };
}

test('events go to each allowed origin, then only to the one a handoff came from', () => {
  const { posted, win } = fakeWindow();
  const events = senderEvents(win, ['https://a.example', 'https://b.example']);
  events.track('playback_ended', { watched_s: 3 });
  expect(posted.map((p) => p.origin)).toEqual(['https://a.example', 'https://b.example']);
  events.only('https://evil.example');
  events.only('https://b.example');
  events.track('playback_ended', { watched_s: 4, completed: false });
  expect(posted.slice(2).map((p) => p.origin)).toEqual(['https://b.example']);
  expect(posted[2]!.message).toEqual({ protocol: 'gource-player', version: 1, type: 'event', event: 'playback_ended', props: { watched_s: 4, completed: false } });
});

test('no sender, no allowed origin, or an event the protocol refuses: nothing is posted', () => {
  const { posted, win } = fakeWindow();
  senderEvents(null, ['https://a.example']).track('playback_ended', { watched_s: 1 });
  senderEvents(win, []).track('playback_ended', { watched_s: 1 });
  const events = senderEvents(win, ['https://a.example']);
  events.track('playback_ended', { completed: 'true' });
  events.track('recording_failed', { reason: 'My Repo' });
  events.track('log_opened', { source: 'file', path: '/src/a.rs' });
  // Valid analysis properties, but only the page can send the event.
  events.track('analysis_started', { host: 'github.com' });
  expect(posted).toEqual([]);
});

function withTimers(run: () => void) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { setInterval: () => 1, clearInterval() {} } });
  try {
    run();
  } finally {
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

test('end reads the live pass count even before the next poll, flushes start first and ends once', () => {
  withTimers(() => {
    for (const loaded of [false, true]) for (const passes of [0, 1, 2]) {
      const seen: string[] = [];
      let completed: unknown;
      const events = new PlaybackEvents((event, props) => {
        seen.push(event);
        if (event === 'playback_ended') completed = props?.completed;
      }, 'url');
      let live = 0;
      events.shown(() => null, () => live);
      if (loaded) events.loaded(20, 3);
      live = passes;
      events.end();
      events.end();
      events.loaded(20, 3);
      expect(seen).toEqual([...(loaded ? ['log_opened'] : []), 'playback_started', 'playback_ended']);
      expect(completed).toBe(loaded && passes > 0);
    }
  });
});

test('a pass behind the recorder is ignored, but a full live pass before or afterwards counts', () => {
  withTimers(() => {
    for (const [before, after] of [[0, 0], [1, 0], [0, 1]] as const) {
      let completed: unknown;
      const events = new PlaybackEvents((event, props) => {
        if (event === 'playback_ended') completed = props?.completed;
      }, 'message');
      let live = 0;
      events.shown(() => null, () => live);
      events.loaded(20, 3);
      live += before;
      events.recordDialog(true);
      live++;
      events.recordDialog(false);
      live += after;
      events.end();
      expect(completed).toBe(Boolean(before || after));
    }
  });
});

test('commit counts are rounded to two significant figures; failure codes are short codes', () => {
  expect([0, -3, Number.NaN, 7, 99, 100, 1234, 1250, 98_765, 999].map(roughCount)).toEqual([0, 0, 0, 7, 99, 100, 1200, 1300, 99_000, 1000]);
  expect(failureCode('encoder_unavailable')).toBe('encoder_unavailable');
  for (const code of [22, '', 'Secret', 'my repo', undefined, 'x'.repeat(65)]) expect(failureCode(code)).toBe('internal');
});

test('the end of a replay goes to the same origins, with nothing in it', () => {
  const { posted, win } = fakeWindow();
  const events = senderEvents(win, ['https://a.example', 'https://b.example']);
  events.only('https://a.example');
  events.ended();
  expect(posted).toEqual([{ message: { protocol: 'gource-player', version: 1, type: 'replay-ended' }, origin: 'https://a.example' }]);
});
