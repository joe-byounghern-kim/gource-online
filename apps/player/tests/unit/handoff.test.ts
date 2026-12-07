// SPDX-License-Identifier: GPL-3.0-or-later

// A log handed over by postMessage with avatar data still to come (src/handoff.ts, messageHandoff): giving up on the
// data settles it as none, so a later run of the same log (a retry) starts at once instead of waiting again.

import { expect, test } from '@playwright/test';

import { messageHandoff, type Handoff } from '../../src/handoff';

const SENDER = 'https://sender.example';
const envelope = { protocol: 'gource-player', version: 1 } as const;

/** A player window and a sender window that only record what is said; `send` delivers a message from the sender. */
function windows() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const sender = { postMessage: () => {} } as unknown as Window;
  const win = {
    opener: null,
    addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
    setTimeout: () => 1,
    clearTimeout: () => {},
  } as unknown as Window;
  const send = (data: unknown) => {
    for (const listener of [...listeners]) listener({ source: sender, origin: SENDER, data } as MessageEvent);
  };
  return { win, sender, send, listening: () => listeners.size };
}

/** A handed-over log whose sender declared avatar data and has not sent it. */
function pendingLog() {
  const { win, sender, send, listening } = windows();
  const done: Handoff[] = [];
  const handoff = messageHandoff(win, sender, { senders: [SENDER], sources: [] }, (h) => done.push(h));
  const bytes = new TextEncoder().encode('1230000000|Alice|A|/a.c\n');
  send({ ...envelope, type: 'begin', id: 'handoff-1', bytes: bytes.byteLength, chunk_bytes: 65536, chunks: 1, options: {} });
  send({ ...envelope, type: 'avatars-pending', id: 'handoff-1' });
  send({ ...envelope, type: 'chunk', id: 'handoff-1', seq: 0, data: bytes.buffer });
  send({ ...envelope, type: 'end', id: 'handoff-1' });
  expect(done).toHaveLength(1);
  const log = done[0]!.kind === 'log' ? done[0]!.log : null;
  expect(log?.avatars, JSON.stringify(done[0])).toBeDefined();
  return { handoff, avatars: log!.avatars!, send, listening };
}

/** What `list` has settled to by now, or 'pending'. */
const settled = <T>(list: Promise<T>) => Promise.race([list, new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 50))]);

test('giving up on avatar data a sender declared settles it as none, so a retry does not wait for it again', async () => {
  const { avatars, send, listening } = pendingLog();
  expect(await settled(avatars.list)).toBe('pending');
  // "Start without avatars" or the 4 s limit.
  avatars.cancel();
  expect(await settled(avatars.list)).toEqual([]);
  expect(listening()).toBe(0);
  // Data that comes after is not taken.
  send({ ...envelope, type: 'avatars', id: 'handoff-1', avatars: [['Alice', 'v:2,acc:crown']] });
  expect(await settled(avatars.list)).toEqual([]);
});

test('closing the player\'s handoff while avatar data is still to come settles it as none', async () => {
  const { handoff, avatars } = pendingLog();
  handoff.cancel();
  expect(await settled(avatars.list)).toEqual([]);
});

test('avatar data that comes in time is the list', async () => {
  const { avatars, send } = pendingLog();
  send({ ...envelope, type: 'avatars', id: 'handoff-1', avatars: [['Alice', 'v:2,acc:crown']] });
  expect(await settled(avatars.list)).toEqual([['Alice', 'v:2,acc:crown']]);
});
