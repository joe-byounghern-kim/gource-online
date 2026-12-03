// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { shown, style, useColor, useUnicode } from '../src/style.js';

test('colour only in a terminal, and never against NO_COLOR, TERM=dumb or FORCE_COLOR=0', () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };
  assert.equal(useColor(tty, {}), true);
  assert.equal(useColor(pipe, {}), false);
  assert.equal(useColor({}, {}), false);
  assert.equal(useColor(tty, { NO_COLOR: '1' }), false);
  assert.equal(useColor(tty, { NO_COLOR: '' }), true);
  assert.equal(useColor(tty, { NODE_DISABLE_COLORS: '1' }), false);
  assert.equal(useColor(tty, { TERM: 'dumb' }), false);
  assert.equal(useColor(tty, { FORCE_COLOR: '0' }), false);
  assert.equal(useColor(tty, { FORCE_COLOR: 'false' }), false);
  assert.equal(useColor(tty, { FORCE_COLOR: '1' }), true);
  // Piped output stays plain even when a CI service or a test runner sets FORCE_COLOR.
  assert.equal(useColor(pipe, { FORCE_COLOR: '1' }), false);
  assert.equal(useColor(pipe, { FORCE_COLOR: '' }), false);
});

test('plain style changes nothing; the coloured one wraps and resets', () => {
  const plain = style(false);
  for (const fn of Object.values(plain)) assert.equal(fn('text'), 'text');
  const color = style(true);
  assert.equal(color.bold('a'), '\x1b[1ma\x1b[22m');
  assert.equal(color.dim('a'), '\x1b[2ma\x1b[22m');
  assert.equal(color.red('a'), '\x1b[31ma\x1b[39m');
  assert.equal(color.green('a'), '\x1b[32ma\x1b[39m');
  assert.equal(color.yellow('a'), '\x1b[33ma\x1b[39m');
  assert.equal(color.cyan('a'), '\x1b[36ma\x1b[39m');
});

test('marks only where the terminal can draw them', () => {
  assert.equal(useUnicode({}, 'darwin'), true);
  assert.equal(useUnicode({ TERM: 'xterm-256color' }, 'linux'), true);
  assert.equal(useUnicode({ TERM: 'linux' }, 'linux'), false);
  // A locale that names another encoding would show the marks' bytes as other letters. The first of LC_ALL,
  // LC_CTYPE and LANG that is set decides; a session that names none is taken to be UTF-8.
  assert.equal(useUnicode({ LANG: 'en_US.UTF-8' }, 'linux'), true);
  assert.equal(useUnicode({ LANG: 'C.utf8' }, 'linux'), true);
  assert.equal(useUnicode({ LANG: 'en_US.ISO-8859-1' }, 'linux'), false);
  assert.equal(useUnicode({ LANG: 'C' }, 'darwin'), false);
  assert.equal(useUnicode({ LANG: 'en_US.UTF-8', LC_CTYPE: 'POSIX' }, 'linux'), false);
  assert.equal(useUnicode({ LANG: 'C', LC_ALL: 'ko_KR.UTF-8' }, 'linux'), true);
  assert.equal(useUnicode({ LC_ALL: '', LC_CTYPE: '', LANG: 'ko_KR.UTF-8' }, 'linux'), true);
  assert.equal(useUnicode({ LANG: 'en_US.UTF-8', TERM: 'linux' }, 'linux'), false);
  // Windows: the classic console cannot, the newer terminals can.
  assert.equal(useUnicode({}, 'win32'), false);
  assert.equal(useUnicode({ WT_SESSION: 'a1' }, 'win32'), true);
  assert.equal(useUnicode({ TERM_PROGRAM: 'vscode' }, 'win32'), true);
  assert.equal(useUnicode({ TERMINAL_EMULATOR: 'JetBrains-JediTerm' }, 'win32'), true);
  assert.equal(useUnicode({ ConEmuTask: '{cmd::Cmder}' }, 'win32'), true);
  assert.equal(useUnicode({ TERM: 'xterm-256color' }, 'win32'), true);
  assert.equal(useUnicode({ TERM: 'cygwin' }, 'win32'), false);
});

test('a control character in a path is shown as a question mark', () => {
  assert.equal(shown('/home/you/your-repository'), '/home/you/your-repository');
  assert.equal(shown('/home/유/저장소 é'), '/home/유/저장소 é');
  // An escape sequence would retitle or recolour the terminal, and a line break would draw a line of its own.
  assert.equal(shown('evil\x1b]0;title\x07\x1b[31mred'), 'evil?]0;title??[31mred');
  assert.equal(shown('a\nGource is running at:\r\n\thttp://example.org\x7f\x9b'), 'a?Gource is running at:???http://example.org??');
});
