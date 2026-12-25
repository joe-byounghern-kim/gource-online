// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { UsageError, parseOptions } from '../src/args.js';

test('defaults: any port, open the browser, no file', () => {
  assert.deepEqual(parseOptions([]), { action: 'run', port: 0, open: true, output: null });
});

test('options', () => {
  assert.deepEqual(parseOptions(['--port', '8080', '--no-open']), { action: 'run', port: 8080, open: false, output: null });
  assert.deepEqual(parseOptions(['--port=9000']), { action: 'run', port: 9000, open: true, output: null });
  assert.deepEqual(parseOptions(['--output', 'history.gitlog']), {
    action: 'run',
    port: 0,
    open: true,
    output: 'history.gitlog',
  });
  assert.equal(parseOptions(['--', '-repo']).repository, '-repo');
  assert.equal(parseOptions(['-h']).action, 'help');
  assert.equal(parseOptions(['--version']).action, 'version');
});

test('mistakes are usage errors', () => {
  for (const argv of [
    ['--port', 'abc'],
    ['--port', '0'],
    ['--port', '70000'],
    ['--port', '80.5'],
    ['--output', ''],
    ['--output'],
    ['--frobnicate'],
    [''], ['  '], ['a', ''], Array(51).fill('r'),
    ['a', 'b', '--output', 'f'],
    ['--since'], ['--since', ''], ['--since', '2026'], ['--since', '2026-1-1'], ['--since', '2026-02-30'], ['--until', '2026-13-01'],
    ['--since', 'yesterday'], ['--since', '0026-01-01'], ['--since', '2026-01-02', '--until', '2026-01-01'],
    ['pack', 'r', '--since', '2026-01-01'], ['pack', 'r', '--until', '2026-01-01'],
  ]) {
    assert.throws(() => parseOptions(argv), UsageError, argv.join(' '));
  }
});

test('several repositories, and a period for one or more', () => {
  assert.deepEqual(parseOptions(['a', 'b', '--no-open']), { action: 'run', port: 0, open: false, output: null, repositories: ['a', 'b'] });
  assert.equal(parseOptions(Array(50).fill('r')).repositories?.length, 50);
  const one = parseOptions(['a', '--since', '2026-01-01']);
  assert.equal(one.repository, 'a');
  assert.deepEqual(one.period, { from: new Date(2026, 0, 1).getTime() / 1000, to: Infinity, words: 'from 2026-01-01' });
  // Both days are included; one day alone is a period.
  assert.deepEqual(parseOptions(['--since=2026-01-01', '--until=2026-01-01']).period, {
    from: new Date(2026, 0, 1).getTime() / 1000, to: new Date(2026, 0, 2).getTime() / 1000, words: 'from 2026-01-01 to 2026-01-01',
  });
  assert.equal(parseOptions(['--until', '2025-12-31']).period?.words, 'up to 2025-12-31');
});

test('usage errors are in the command\'s words, not Node\'s', () => {
  /** @param {string[]} argv */
  const message = (argv) => {
    try {
      parseOptions(argv);
    } catch (err) {
      return err instanceof Error ? err.message : '';
    }
    return '';
  };
  assert.equal(message(['--frobnicate']), 'Unknown option "--frobnicate".');
  assert.equal(message(['--port 80']), 'Unknown option "--port 80".');
  assert.equal(message(['-x']), 'Unknown option "-x".');
  assert.equal(message(['--port']), '--port needs a number from 1 to 65535, such as --port 8080.');
  assert.equal(message(['--output']), '--output needs a file name, such as --output history.gitlog.');
  assert.equal(message(['--since']), '--since needs a date, such as --since 2026-01-31.');
  assert.equal(message(['--since', '01/02/2026']), '--since needs a date written as 2026-01-31, not "01/02/2026".');
  assert.equal(message(['--since', '2026-02-01', '--until', '2026-01-01']), '--since 2026-02-01 is after --until 2026-01-01.');
  assert.equal(message(Array(51).fill('r')), 'Pass at most 50 repositories, not 51.');
  assert.equal(message(['--help=1']), '--help does not take a value.');
  assert.equal(message(['--no-open=yes']), '--no-open does not take a value.');
  assert.equal(message(['--port', 'abc']), '--port must be a number from 1 to 65535, not "abc".');
  for (const argv of [['--frobnicate'], ['--port'], ['dir'], ['--help=1'], ['a', 'b', '--output', 'f'], ['pack', 'r', '--since', '2026-01-01'], ['']]) {
    // Printed as `gource-online: <first line>`, then the rest as it is.
    for (const line of `gource-online: ${message(argv)}`.split('\n')) assert.ok(line.length <= 80, line);
  }
});
