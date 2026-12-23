// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// Colour in a terminal, and none anywhere else: plain text when
// the output is piped or redirected, when NO_COLOR or NODE_DISABLE_COLORS is
// set (no-color.org), when FORCE_COLOR is "0" or "false", or TERM is dumb.
// FORCE_COLOR never adds codes to piped output: CI services and test runners
// set it for their own output, and scripts read the link from ours.

/**
 * @typedef {object} Style
 * @property {(s: string) => string} bold
 * @property {(s: string) => string} dim
 * @property {(s: string) => string} red
 * @property {(s: string) => string} green
 * @property {(s: string) => string} yellow
 * @property {(s: string) => string} cyan
 */

/**
 * Whether to colour what goes to `stream`.
 * @param {{ isTTY?: boolean }} stream
 * @param {NodeJS.ProcessEnv} env
 */
export function useColor(stream, env) {
  if (env.NO_COLOR || env.NODE_DISABLE_COLORS) return false;
  if (env.FORCE_COLOR === '0' || env.FORCE_COLOR?.toLowerCase() === 'false') return false;
  if (env.TERM === 'dumb') return false;
  return Boolean(stream.isTTY);
}

/** @param {string} open @param {string} close */
const sgr = (open, close) => (/** @type {string} */ s) => `\x1b[${open}m${s}\x1b[${close}m`;
const plain = (/** @type {string} */ s) => s;

/**
 * @param {boolean} color
 * @returns {Style}
 */
export function style(color) {
  if (!color) return { bold: plain, dim: plain, red: plain, green: plain, yellow: plain, cyan: plain };
  return {
    bold: sgr('1', '22'),
    dim: sgr('2', '22'),
    red: sgr('31', '39'),
    green: sgr('32', '39'),
    yellow: sgr('33', '39'),
    cyan: sgr('36', '39'),
  };
}

/** Terminals known to open an OSC 8 link, by TERM_PROGRAM. Others get plain text, which most of them link themselves. */
const LINK_PROGRAMS = ['iTerm.app', 'vscode', 'WezTerm', 'ghostty', 'Orca'];

/**
 * Whether to write links as OSC 8 hyperlinks: only to a terminal that takes colour and is known to open them. Never
 * through tmux or screen, which may drop or garble them.
 * @param {{ isTTY?: boolean }} stream
 * @param {NodeJS.ProcessEnv} env
 */
export function useLinks(stream, env) {
  if (!useColor(stream, env) || env.TMUX || env.STY) return false;
  return LINK_PROGRAMS.includes(env.TERM_PROGRAM ?? '') || Boolean(env.WT_SESSION || env.KITTY_WINDOW_ID) || Number(env.VTE_VERSION) >= 5000;
}

/**
 * `text` as a link to `url`, or as it is. A URL holds no control character, so nothing in it can end the sequence.
 * @param {boolean} links
 */
export function linker(links) {
  return (/** @type {string} */ url, text = url) => (links ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text);
}

/** Windows terminals that draw Unicode marks (TERM values and the variables each one sets). */
const WINDOWS_UNICODE_TERM = ['xterm-256color', 'alacritty', 'rxvt-unicode', 'rxvt-unicode-256color'];

/**
 * Whether the terminal can draw marks such as a tick or a spinner. The Linux
 * console's font holds few symbols, and a session whose locale names another
 * encoding (ISO-8859-1, or plain C) would show the marks' bytes as other
 * letters; a session that names no locale is taken to be UTF-8, as terminals
 * are today. On Windows only the newer terminals draw them (Windows Terminal,
 * VS Code, JetBrains, Cmder and those that name an xterm), not the classic
 * console.
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} [platform]
 */
export function useUnicode(env, platform = process.platform) {
  if (platform !== 'win32') {
    // The first of these that is set decides the encoding (POSIX).
    const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
    return env.TERM !== 'linux' && (locale === '' || /utf-?8/i.test(locale));
  }
  return (
    Boolean(env.WT_SESSION) ||
    env.TERM_PROGRAM === 'vscode' ||
    env.TERMINAL_EMULATOR === 'JetBrains-JediTerm' ||
    env.ConEmuTask === '{cmd::Cmder}' ||
    WINDOWS_UNICODE_TERM.includes(env.TERM ?? '')
  );
}

/**
 * A path or a name as it is shown: a control character in it (a folder may be named with an escape sequence or a
 * line break) is shown as `?`, so a name cannot recolour the terminal, retitle it or draw a line of its own.
 * @param {string} text
 */
export function shown(text) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}
