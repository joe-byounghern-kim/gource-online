// SPDX-License-Identifier: MIT

// The lines a person pastes into their own terminal, inside their project folder. Nothing in them is a placeholder: each
// finds the project's top folder itself and keeps it as one quoted argument, whatever its name holds.
//
// npx starts in a new empty folder with its own package.json, so the project's npm settings, workspaces and local packages
// cannot choose what runs. It asks before its first download (no `--yes`), then runs from the cache. A saved file never
// replaces one: a taken name gets the next number, as a browser's download does.
//
// The Unix line is one single-quoted argument of `sh`, so zsh, bash and fish hand it over unread. It may hold no single
// quote. PowerShell reads the folder as a relative path, so a console with another code page cannot garble its name.
import { shellLogCommand } from './git-log.js';

const AWAY = 'Go to your project folder first, then paste this again.';

/** What a saved file is for: a sentence, then the one address to open, alone on its line. */
export interface NextStep { readonly say: string; readonly url: string }

// A caller's text goes into the line as it is, and a person runs the line. Each may hold only characters that mean nothing
// inside double quotes in sh, or single quotes in PowerShell: no quote, `$`, backtick, backslash or line break.
const VERSION = /^\d[0-9A-Za-z.+-]*$/, SAY = /^[A-Za-z0-9 ,.:-]+$/, URL_TEXT = /^https?:\/\/[A-Za-z0-9._~:/?#=[\]-]+$/;
function plain(what: string, text: string, allowed: RegExp): string {
  if (!allowed.test(text)) throw new TypeError(`${what} holds a character a pasted line cannot carry`);
  return text;
}
const checked = ({ say, url }: NextStep): NextStep => ({ say: plain('say', say, SAY), url: plain('url', url, URL_TEXT) });

const sh = (steps: string): string => `sh -c '${steps}'`;
const FIND = `r=$(git rev-parse --show-toplevel) || { echo "${AWAY}"; exit 1; }`;
// `cd ""` stays where it is, which is the project: go on only with a folder that was made.
const CLEAN = 'd=$(mktemp -d) && cd "$d" && echo {} >package.json';
const FREE = 'n="$HOME/Downloads/${r##*/}"; f="$n.gitlog"; i=2; while [ -e "$f" ] || [ -L "$f" ]; do f="$n ($i).gitlog"; i=$((i+1)); done; mkdir -p "$HOME/Downloads"';
const told = ({ say, url }: NextStep): string =>
  `printf "\\n%s\\n%s\\n" "Your file:" "$f" "${say}" "${url}"; if [ "$(uname)" = Darwin ]; then open -R "$f"; fi`;

const PS_FIND = `$c = git rev-parse --show-cdup; if (!$?) { '${AWAY}'; return }; $r = [IO.Path]::GetFullPath("$($PWD.ProviderPath)/$c").TrimEnd('\\', '/')`;
// Each step stops the line when it fails, so npx never starts in the project; the way back follows only a step in.
const psClean = (run: string): string => `$t = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()); [void](New-Item $t -ItemType Directory -ErrorAction Stop); Push-Location -LiteralPath $t -ErrorAction Stop; try { '{}' | Set-Content package.json -ErrorAction Stop; ${run} } finally { Pop-Location }`;
const PS_FREE = '$d = Join-Path $HOME Downloads; [void](New-Item $d -ItemType Directory -Force -ErrorAction Stop); $n = Join-Path $d (Split-Path $r -Leaf); $f = "$n.gitlog"; $i = 2; while (Test-Path -LiteralPath $f) { $f = "$n ($i).gitlog"; $i++ }';
const psTold = ({ say, url }: NextStep): string => `if (!$LASTEXITCODE) { '', 'Your file:', $f, '', '${say}', '${url}'; Invoke-Item -LiteralPath $d }`;

/** One command for each kind of terminal. */
export interface Lines { readonly unix: string; readonly windows: string }

const npx = (version: string, unixArgs: string, windowsArgs: string) => {
  const from = `--ignore-scripts gource-online@${plain('version', version, VERSION)}`;
  return { unix: `npx ${from} ${unixArgs}`, windows: `npx.cmd ${from} ${windowsArgs}` };
};

/** Plays the project's history on this computer. Like the others, it throws a TypeError for text the line cannot carry. */
export function watchLines(version: string): Lines {
  const run = npx(version, '"$r"', '$r');
  return { unix: sh(`${FIND}; ${CLEAN} && ${run.unix}`), windows: `& { ${PS_FIND}; ${psClean(run.windows)} }` };
}

/** Saves the project's history in Downloads under the project's name, shows it there, and says what to open next. */
export function saveLines(version: string, next: NextStep): Lines {
  const run = npx(version, '--output "$f" "$r"', '--output $f $r'), step = checked(next);
  return { unix: sh(`${FIND}; ${FREE} && ${CLEAN} && ${run.unix} && { ${told(step)}; }`),
    windows: `& { ${PS_FIND}; ${PS_FREE}; ${psClean(run.windows)}; ${psTold(step)} }` };
}

/** The same file with Git alone, for a computer without Node.js. */
export function gitLines(next: NextStep): Lines {
  const log = (output: string) => shellLogCommand(output), step = checked(next);
  return { unix: sh(`${FIND}; ${FREE} && ${log('"$f"')} && { ${told(step)}; }`), windows: `& { ${PS_FIND}; ${PS_FREE}; ${log('$f')}; ${psTold(step)} }` };
}
