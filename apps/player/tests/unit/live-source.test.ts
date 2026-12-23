// SPDX-License-Identifier: GPL-3.0-or-later

// The live polling source (viewer#252) against a local server that speaks the contract: rules 1–8.

import { test, expect } from '@playwright/test';
import type { LiveItem, LiveRequestForm } from '@gource-online/protocol';
import { pollLive, type LivePageStatus } from '../../../../packages/viewer/src/worker/live-source';
import { LIVE_KEY, startLiveFixture, type LiveFixture } from '../live-fixture';

const T = 1_700_000_000;
const line = (seq: number, user = 'Ann', time = T + seq) => `${time}|${user}|A|/o:r/f${seq}`;

interface Run {
  /** Each applied item's lines, in order, across resets. */
  applied: string[];
  pages: LivePageStatus[];
  resets: Array<{ epoch: number; reason: string }>;
  retries: Array<{ attempt: number; waitMs: number; status: number | null }>;
  waits: number[];
  closed: boolean;
  unavailable: boolean;
  done: Promise<void>;
  stop(): void;
}

/** Polls `fixture` with a sleep that records each wait and takes 2 ms, and a hook after each page. */
function poll(fixture: LiveFixture, opts: { form?: LiveRequestForm; onPage?: (page: LivePageStatus, run: Run) => void } = {}): Run {
  const controller = new AbortController();
  const decoder = new TextDecoder();
  const run: Run = {
    applied: [], pages: [], resets: [], retries: [], waits: [], closed: false, unavailable: false,
    done: Promise.resolve(), stop: () => controller.abort(),
  };
  run.done = pollLive({
    url: fixture.url,
    key: LIVE_KEY,
    ...(opts.form ? { form: opts.form } : {}),
    signal: controller.signal,
    io: {
      fetch: (input, init) => fetch(input, init),
      now: () => Date.now(),
      sleep: (ms, signal) => {
        run.waits.push(ms);
        return new Promise((resolve, reject) => {
          if (signal.aborted) return reject(new Error('aborted'));
          setTimeout(resolve, 2);
        });
      },
    },
    sink: {
      items: (body: Uint8Array, items: readonly LiveItem[]) => {
        for (const item of items) run.applied.push(decoder.decode(body.subarray(item.start, item.end)));
      },
      reset: (epoch, reason) => {
        run.applied.length = 0;
        run.resets.push({ epoch, reason });
      },
      page: (page) => {
        run.pages.push(page);
        opts.onPage?.(page, run);
      },
      retrying: (info) => run.retries.push(info),
      closed: () => (run.closed = true),
      unavailable: () => (run.unavailable = true),
    },
  });
  return run;
}

let fixture: LiveFixture;
test.beforeEach(async () => {
  fixture = await startLiveFixture();
});
test.afterEach(async () => {
  await fixture.close();
});

test('rule 2: one page or many give the same commits, each item whole', async () => {
  for (let seq = 1; seq <= 30; seq++) fixture.push(seq % 3 === 0 ? [line(seq), line(seq, 'Ann', T + seq)] : [line(seq)]);
  fixture.end();
  const whole = poll(fixture);
  await whole.done;
  expect(whole.closed).toBe(true);
  expect(whole.applied).toHaveLength(30);
  expect(fixture.requests.filter((r) => r.form === 'body')).toHaveLength(1);

  const paged = await startLiveFixture();
  for (let seq = 1; seq <= 30; seq++) paged.push(seq % 3 === 0 ? [line(seq), line(seq, 'Ann', T + seq)] : [line(seq)]);
  paged.end();
  paged.setPageBytes(64);
  const pages = poll(paged);
  await pages.done;
  await paged.close();
  expect(pages.applied).toEqual(whole.applied);
  // Rule 1: More was 1 on every page but the last, so the pages came back to back, without waiting the interval.
  expect(pages.pages.length).toBeGreaterThan(5);
  expect(pages.waits).toEqual([]);
  // Rule 5: closed once, after the last page of the ended event.
  expect(pages.pages.filter((p) => p.state === 'ended' && !p.more)).toHaveLength(1);
  expect(pages.closed).toBe(true);
});

test('rule 2: a retried or stale page applies nothing twice; a lost page starts the epoch over', async () => {
  for (let seq = 1; seq <= 6; seq++) fixture.push([line(seq)]);
  fixture.setPageBytes(40);
  fixture.fail({ kind: 'stale', back: 0 }, { kind: 'stale', back: 2 }, { kind: 'stale', back: 2 });
  let skipped = false;
  const run = poll(fixture, {
    onPage: (page, r) => {
      if (!skipped && page.after === 6) {
        skipped = true;
        fixture.push([line(7)]);
        fixture.push([line(8)]);
        fixture.fail({ kind: 'skip' });
      } else if (r.resets.length && page.after === 8) r.stop();
    },
  });
  await run.done;
  // The skip made a jump: the epoch started over from 1, and every item is there once.
  expect(run.resets).toEqual([{ epoch: 1, reason: 'gap' }]);
  expect(run.applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((seq) => `${line(seq)}\n`));
});

test('rule 3: empty pages change nothing and wait the interval; items applied later', async () => {
  fixture.setPoll(5);
  let empties = 0;
  const run = poll(fixture, {
    onPage: (page, r) => {
      if (page.after === 0 && ++empties === 3) fixture.push([line(1)]);
      if (page.after === 1) r.stop();
    },
  });
  await run.done;
  expect(run.pages.slice(0, 3).every((p) => p.after === 0 && p.head === 0 && p.catchUpHead === 0)).toBe(true);
  expect(run.waits.slice(0, 3)).toEqual([5000, 5000, 5000]);
  expect(run.applied).toEqual([`${line(1)}\n`]);
  expect(run.pages.at(-1)?.firstTime).toBe(T + 1);
  expect(fixture.requests.map((r) => r.after)).toEqual([0, 0, 0, 0]);
});

test('rule 4: the catch-up head is the first page\'s head', async () => {
  for (let seq = 1; seq <= 4; seq++) fixture.push([line(seq)]);
  fixture.setPageBytes(40);
  const run = poll(fixture, {
    onPage: (page, r) => {
      if (page.after === 4 && fixture.requests.length === 4) fixture.push([line(5)]);
      if (page.after === 5) r.stop();
    },
  });
  await run.done;
  expect(run.pages.map((p) => p.catchUpHead)).toEqual(run.pages.map(() => 4));
  expect(run.pages.map((p) => p.lastTime)).toEqual([T + 1, T + 2, T + 3, T + 4, T + 5]);
});

test('rule 5: ended with More reads on; the log closes after the last page only', async () => {
  for (let seq = 1; seq <= 5; seq++) fixture.push([line(seq)]);
  fixture.end();
  fixture.setPageBytes(40);
  const closedAt: boolean[] = [];
  const run = poll(fixture, { onPage: (_page, r) => closedAt.push(r.closed) });
  await run.done;
  expect(run.pages.map((p) => [p.state, p.more])).toEqual([['ended', true], ['ended', true], ['ended', true], ['ended', true], ['ended', false]]);
  expect(closedAt.every((c) => !c)).toBe(true);
  expect(run.closed).toBe(true);
  expect(run.applied).toHaveLength(5);
});

test('rule 6: a new epoch is read from the start; its old items are dropped', async () => {
  fixture.push([line(1)]);
  fixture.push([line(2)]);
  const run = poll(fixture, {
    onPage: (page, r) => {
      if (page.epoch === 1 && page.after === 2) fixture.reset([[line(10, 'Cy')], [line(11, 'Cy')], [line(12, 'Cy')]]);
      if (page.epoch === 2 && page.after === 3) r.stop();
    },
  });
  await run.done;
  expect(run.resets).toEqual([{ epoch: 2, reason: 'epoch' }]);
  expect(run.applied).toEqual([`${line(10, 'Cy')}\n`, `${line(11, 'Cy')}\n`, `${line(12, 'Cy')}\n`]);
  // The newer page was discarded unread, and the next poll asked from 0.
  expect(fixture.requests.map((r) => r.after)).toEqual([0, 2, 0]);
  expect(run.pages.at(-1)?.firstTime).toBe(T + 10);
});

test('rule 7: a 404 stops polling for good', async () => {
  fixture.push([line(1)]);
  const run = poll(fixture, { onPage: () => fixture.cut() });
  await run.done;
  expect(run.unavailable).toBe(true);
  expect(fixture.requests).toHaveLength(2);
  expect(run.retries).toEqual([]);
});

test('rule 8: other errors back off 2, 4, 8 … 30 s or as Retry-After says, from the same cursor', async () => {
  fixture.push([line(1)]);
  fixture.end();
  fixture.fail(
    { kind: 'status', status: 503 }, { kind: 'drop' }, { kind: 'status', status: 500 }, { kind: 'malformed' },
    { kind: 'status', status: 502 }, { kind: 'status', status: 503 }, { kind: 'status', status: 429, retryAfter: '7' },
  );
  const run = poll(fixture);
  await run.done;
  expect(run.retries.map((r) => r.waitMs)).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 7000]);
  expect(run.retries.map((r) => r.status)).toEqual([503, null, 500, 200, 502, 503, 429]);
  expect(run.waits).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 7000]);
  expect(fixture.requests.map((r) => r.after)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  expect(run.applied).toEqual([`${line(1)}\n`]);
  expect(run.closed).toBe(true);
});

test('the body form is the default, the header form works, and the secret is never in a request URL', async () => {
  fixture.push([line(1)]);
  fixture.end();
  await poll(fixture).done;
  await poll(fixture, { form: 'header' }).done;
  expect(fixture.requests.map((r) => [r.form, r.known])).toEqual([['body', true], ['header', true]]);
  expect(fixture.requests.every((r) => !r.url.includes(LIVE_KEY) && r.url === '/api/live/log')).toBe(true);
});

test('the limit and gap headers reach the page', async () => {
  fixture.push([line(1)]);
  fixture.setLimit(true);
  fixture.addGap();
  const run = poll(fixture, { onPage: (_p, r) => r.stop() });
  await run.done;
  expect(run.pages[0]).toMatchObject({ limit: true, gaps: 1, state: 'live', after: 1, head: 1 });
  expect(Math.abs(run.pages[0]!.serverNow - Date.now())).toBeLessThan(5000);
});

test('a run of restarts backs off instead of polling in a tight loop', async () => {
  for (let seq = 1; seq <= 3; seq++) fixture.push([line(seq)]);
  // Four answers in a row that skip an item: each is a gap restart.
  fixture.fail({ kind: 'skip' }, { kind: 'skip' }, { kind: 'skip' }, { kind: 'skip' });
  const run = poll(fixture, {
    onPage: (_, r) => {
      if (r.applied.length === 3) r.stop();
    },
  });
  await run.done;
  expect(run.resets).toHaveLength(4);
  // The first restart polls again at once; the next ones wait 2, 4 and 8 s; then the page's own poll interval.
  expect(run.waits).toEqual([2000, 4000, 8000, 2000]);
  expect(run.applied).toEqual([1, 2, 3].map((seq) => `${line(seq)}\n`));
});

test('an item missing in the middle for a while: the gap restarts back off though the pages before it arrive', async () => {
  for (let seq = 1; seq <= 3; seq++) fixture.push([line(seq)]);
  fixture.setPageBytes(1);
  // Four times: item 1 arrives, then the next answer skips item 2.
  const normal = { kind: 'stale', back: 0 } as const;
  fixture.fail(normal, { kind: 'skip' }, normal, { kind: 'skip' }, normal, { kind: 'skip' }, normal, { kind: 'skip' });
  const run = poll(fixture, {
    onPage: (_, r) => {
      if (r.applied.length === 3) r.stop();
    },
  });
  await run.done;
  expect(run.resets.map((r) => r.reason)).toEqual(['gap', 'gap', 'gap', 'gap']);
  // The first gap restart reads again at once, the next ones wait 2, 4 and 8 s; then the page's own poll interval.
  expect(run.waits).toEqual([2000, 4000, 8000, 2000]);
  expect(run.applied).toEqual([1, 2, 3].map((seq) => `${line(seq)}\n`));
});
