// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

import { PeriodFilter, dayOf } from '../src/period.js';

/**
 * dayOf in another time zone (Node reads TZ when it starts).
 * @param {string} tz
 * @param {string} day
 */
function dayIn(tz, day) {
  const code = `import(${JSON.stringify(new URL('../src/period.js', import.meta.url).href)}).then((m) => console.log(JSON.stringify(m.dayOf(${JSON.stringify(day)}))))`;
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { env: { ...process.env, TZ: tz }, encoding: 'utf8' }));
}

const at = (/** @type {string} */ iso) => Date.parse(iso) / 1000;

test('a day starts and ends at midnight where the computer is, a clock change included', { skip: process.platform === 'win32' }, () => {
  assert.deepEqual(dayIn('UTC', '2026-01-01'), { start: at('2026-01-01T00:00:00Z'), end: at('2026-01-02T00:00:00Z') });
  assert.deepEqual(dayIn('Asia/Seoul', '2026-01-01'), { start: at('2025-12-31T15:00:00Z'), end: at('2026-01-01T15:00:00Z') });
  assert.deepEqual(dayIn('America/Los_Angeles', '2026-01-01'), { start: at('2026-01-01T08:00:00Z'), end: at('2026-01-02T08:00:00Z') });
  // Melbourne: 25 hours in April, 23 in October.
  const hours = (/** @type {{ start: number, end: number }} */ d) => (d.end - d.start) / 3600;
  assert.equal(hours(dayIn('Australia/Melbourne', '2026-04-05')), 25);
  assert.equal(hours(dayIn('Australia/Melbourne', '2026-10-04')), 23);
});

test('only a real day is one', () => {
  for (const text of ['2026-02-29', '2026-00-10', '2026-04-31', '2026-01-01T00:00', ' 2026-01-01', '1969-12-31', '']) assert.equal(dayOf(text), null, text);
  assert.ok(dayOf('2028-02-29'));
});

test('the filter keeps whole commits by their time, wherever the output is cut', () => {
  const commit = (/** @type {number} */ time, /** @type {string} */ subject, files = '') => `user:J\n${time}\nm1:J\x1fuser:x\x1e${subject}\n${files}\n`;
  const old = commit(99, 'user:old', ':100644 100644 a b M\ta\n');
  const first = commit(100, 'first', ':100644 100644 a b M\ta\n:000000 100644 0 b A\tb\n');
  const merge = commit(150, 'a merge without files');
  // After an older commit, as a wrong clock leaves it.
  const last = commit(199, 'last', ':100644 100644 a b M\tc');
  const text = old + first + old + merge + commit(200, 'after') + last;
  for (const width of [1, 2, 7, 64, text.length]) {
    const filter = new PeriodFilter({ from: 100, to: 200, words: '' });
    const out = [];
    for (let i = 0; i < text.length; i += width) out.push(...filter.push(Buffer.from(text.slice(i, i + width))));
    out.push(...filter.finish());
    assert.equal(Buffer.concat(out).toString(), first + merge + last, `width ${width}`);
    assert.equal(filter.seen, 6);
  }
});

test('a commit without a readable time is in no period, not in 1970', () => {
  const filter = new PeriodFilter({ from: -Infinity, to: 200, words: '' });
  const out = filter.push(Buffer.from('user:J\n\nm1:x\nuser:J\n-5\nm1:x\nuser:J\n100\nm1:kept\n'));
  assert.equal(Buffer.concat([...out, ...filter.finish()]).toString(), 'user:J\n100\nm1:kept\n');
});
