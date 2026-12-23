// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// Where a saved file goes, and what to do with it next: a predictable name in Downloads, never over a file that is
// already there, and the command that shows it in its folder.

import { constants, lstatSync, mkdirSync, statSync } from 'node:fs';
import { copyFile, link, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** The player that opens a saved file in the browser, without uploading it. Printed only; the command never contacts it. */
export const PLAYER_PAGE = 'https://viewer.gource.online/';

/** @param {string} file whether something has this name, a link to nothing included */
function taken(file) {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether writing to `file` would replace a person's file. A pipe or a device such as /dev/stdout is not one.
 * @param {string} file
 */
export function wouldReplace(file) {
  if (!taken(file)) return false;
  try {
    const found = statSync(file);
    return found.isFile() || found.isDirectory();
  } catch {
    return true; // a link to nothing
  }
}

/**
 * How to open `file` for a whole new history: only as a new file, unless it is to be replaced. A pipe or a device that is
 * there already is written as it is.
 * @param {string} file
 * @param {boolean} [force]
 */
export function saveFlag(file, force) {
  return force || (taken(file) && !wouldReplace(file)) ? 'w' : 'wx';
}

/**
 * Gives the finished file `from` the name `to`, in one step that fails with EEXIST when anything has that name by then.
 * @param {string} from
 * @param {string} to
 */
export async function claimName(from, to) {
  try {
    await link(from, to);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    // A drive without hard links (exFAT, some shares): a copy that only a new name takes.
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS' && code !== 'EMLINK') throw err;
    await copyFile(from, to, constants.COPYFILE_EXCL);
  }
  await unlink(from).catch(() => {});
}

/**
 * A name in Downloads that nothing has yet: `atlas.upload.log`, then `atlas (2).upload.log`.
 * @param {string} name
 * @param {string} [home]
 */
export function freeDownload(name, home = homedir()) {
  const folder = join(home, 'Downloads');
  mkdirSync(folder, { recursive: true });
  for (let n = 1; ; n++) {
    const file = join(folder, `${name}${n > 1 ? ` (${n})` : ''}.upload.log`);
    if (!taken(file)) return file;
  }
}

/**
 * The command that shows `file` in its folder, to copy as it is, or null where none is known.
 * @param {string} file
 * @param {NodeJS.Platform} platform
 */
export function revealCommand(file, platform) {
  // A name with a control character cannot be shown whole, so it cannot be copied either.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(file)) return null;
  if (platform === 'win32') return `explorer "${dirname(file)}"`;
  const quoted = (/** @type {string} */ s) => `'${s.replaceAll("'", `'\\''`)}'`;
  if (platform === 'darwin') return `open -R ${quoted(file)}`;
  return platform === 'linux' ? `xdg-open ${quoted(dirname(file))}` : null;
}
