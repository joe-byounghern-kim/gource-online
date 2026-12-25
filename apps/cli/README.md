# gource-online

Watch your git repository's history grow, commit by commit, in your browser:
[Gource](https://gource.io) compiled to WebAssembly, running on your own computer.

Go to your project folder in a terminal and paste this line as it is:

```sh
sh -c 'r=$(git rev-parse --show-toplevel) || { echo "Go to your project folder first, then paste this again."; exit 1; }; d=$(mktemp -d) && cd "$d" && echo {} >package.json && npx --ignore-scripts gource-online@0.2.0-beta.14 "$r"'
```

<details><summary>Windows (PowerShell)</summary>

```powershell
& { $c = git rev-parse --show-cdup; if (!$?) { 'Go to your project folder first, then paste this again.'; return }; $r = [IO.Path]::GetFullPath("$($PWD.ProviderPath)/$c").TrimEnd('\', '/'); $t = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()); [void](New-Item $t -ItemType Directory -ErrorAction Stop); Push-Location -LiteralPath $t -ErrorAction Stop; try { '{}' | Set-Content package.json -ErrorAction Stop; npx.cmd --ignore-scripts gource-online@0.2.0-beta.14 $r } finally { Pop-Location } }
```

</details>

Your browser then plays the history. npm asks before it downloads the package the first time, and uses its cache
after that. Press Ctrl+C when done. It needs Node.js 18.18+, npm and git.

The line finds the project's top folder and starts npm in a new empty one, a trusted neutral folder, on purpose:
npm chooses settings, packages and commands before the CLI starts. Running inside a
checkout can select its own copy even with a version pin. `--prefix` alone is insufficient.
The CLI also resolves git and the optional browser opener outside the checkout, skipping
relative paths and npm bins. This assumes trusted tools, environment, cache and Git metadata.
Git reads configuration and can consult attributes and mailmaps. Use a trusted local clone
with the needed objects already present. This command is no sandbox for a hostile Git directory.

An agent can follow the hosted guide (`https://gource.online/llms.txt`) or, optionally, the Gource Online skill to view a selected repository in an isolated
browser, or record a requested MP4 and verify the saved file. Give it an approved private
destination outside the checkout. It must ask before any download you have not authorized.
`--output` saves a sensitive history file for later playback. It never makes a video.

The command reads commit history with `git log`, serves the player from `127.0.0.1` and opens your browser.
With `--no-open` it only prints the link.

Before reading the history, the CLI explains what goes into the log. It then prints the link
(on a line of its own) and keeps serving until you press Ctrl+C. In a terminal each step shows
its state as a mark: a spinner with the counts while git runs, a green tick once the history is
read, a green dot while the server runs:

```

  ◆ Gource Online 0.2.0-beta.14

  Your history stays on this computer.
  • Git reads commit metadata and may use configuration and .mailmap.
  • The log includes names, emails, dates, subjects and file paths.
  • The log excludes source file contents.
  • Shows the log in your browser from 127.0.0.1. Nothing is uploaded.

  Inspect the code:
  https://github.com/joe-byounghern-kim/gource-online

  ✓ Read the history of /home/you/your-repository
    456 commits, 204.0 KB, 2024-03-01 to 2026-11-17

  ● Gource is running at:

  http://127.0.0.1:60766/#src=%2F5538af5c08b44aae2f1d65d366ae5277%2Fyour-repository.gitlog&title=your-repository

  Opening it in your browser. Press Ctrl+C to stop.

  Public repositories and sign-in features:
  https://gource.online

  ○ Stopped.
```

Anywhere else it is the text below, all of it ASCII, and this text does not change with the marks.
Piped or redirected, with `NO_COLOR` set, `FORCE_COLOR=0` or `TERM=dumb`, it has no escape codes
at all. A terminal that takes colour but cannot draw the marks (the Linux console, the classic
Windows console, a session whose locale is not UTF-8) gets the same text with bold headings and
the counts updating in place. A `FORCE_COLOR` set by a CI service or a test runner does not add
codes to piped output. Every link and saved path is alone on its line, without colour or punctuation. Terminals known to open
links (iTerm2, VS Code, WezTerm, Ghostty, kitty, Windows Terminal, Orca, VTE) also get it as a link (OSC 8).

```
gource-online 0.2.0-beta.14

Your history stays on this computer.
  - Git reads commit metadata and may use configuration and .mailmap.
  - The log includes names, emails, dates, subjects and file paths.
  - The log excludes source file contents.
  - Shows the log in your browser from 127.0.0.1. Nothing is uploaded.

Inspect the code:
https://github.com/joe-byounghern-kim/gource-online

Reading the history of /home/you/your-repository
  456 commits, 204.0 KB, 2024-03-01 to 2026-11-17

Gource is running at:

  http://127.0.0.1:60766/#src=%2F5538af5c08b44aae2f1d65d366ae5277%2Fyour-repository.gitlog&title=your-repository

Opening it in your browser. Press Ctrl+C to stop.

Public repositories and sign-in features:
https://gource.online
```

Errors go to standard error: what happened, then what to do.

```
  ✗ /home/you is not inside a git repository.
    Go to your project folder first, or pass its path.
```

As plain text, the first line starts with the command's name:

```
gource-online: /home/you is not inside a git repository.
Go to your project folder first, or pass its path.
```

Ctrl+C stops it while it reads the history and while it serves, and it ends by itself: under `npx`
too, where npm passes the signal on a second time. Pressing it again later ends it there. While
`--output` writes the file, the file is saved first.

Exit status: 0 when Ctrl+C stops the server or after `--output`; 1 when it cannot run (no git, no
repository, no commits, the port is taken, git failed); 2 for an unknown option or argument. When
Ctrl+C stops it before the history is read, it ends by that signal, as a command that does not
handle the key would: a shell shows 130, and a script stops there.

A control character in a folder's name is printed as `?`, so a name cannot recolour the terminal
or draw a line of its own.

## What it reads, and where it goes

- **What:** for each commit, the author's and committer's names and emails, the time, the subject, AI
  co-author trailers (`Co-authored-by`, `Made-with`) and the paths it added, changed or
  deleted. Git can use `.mailmap` for the display name (`%aN`) even when that file is
  uncommitted. The log retains the original name and email but excludes source file contents.
  The CLI runs this Git command in the selected repository.

  ```
  git -c core.quotepath=off log --reverse --raw --encoding=UTF-8 --no-renames --no-show-signature --no-color --no-ext-diff --no-textconv \
    --pretty=format:"user:%aN%n%ct%nm1:%an%x1f%ae%x1f%cn%x1f%ce%x1f%(trailers:key=Co-authored-by,key=Made-with,unfold,separator=%x1f)%x1e%s"
  ```

- **Where:** nowhere. The history stays in memory (or in the file you name with `--output`)
  and is served only to your browser:
  - The server listens on `127.0.0.1`, not on your network.
  - The history sits at a random path that changes on every run.
  - Requests addressed to any other host name are refused.
  - The page may connect to this server only (`connect-src 'self'`), and no other page may
    embed it (`frame-ancestors 'none'`).
  - The player opens the history by its own link (`#src=…`), a fragment no server ever sees.
  - The command sends nothing anywhere, and it has no dependencies. (`npx` can download
    the package from the npm registry if you allow an online install.)
  - The terminal names the hosted site, gource.online, as links to open. Nothing contacts it.

Emails and trailers are only used to recognise AI agents in the browser; they are not shown.

## Options

`gource-online [options] [repository]...` accepts absolute or relative checkout paths
(including a subdirectory), up to 50. With no path it uses the current directory. Relative output paths
resolve from there too. Keep the file out of every repository and synced folder.

```
--since <date>     Only commits from this day on, such as 2026-01-01
--until <date>     Only commits up to this day, the day included
--port <n>         Port on 127.0.0.1 (default: any free port)
--no-open          Print the link instead of opening the browser
--output <file>    Save the history of one repository to <file> and exit
--force            Replace <file> if it is already there
-h, --help         Show this help
-v, --version      Show the version (only the version, for scripts)
```

`--help` also shows examples.

`--since` and `--until` take a day as `2026-01-31` and go with one repository or several. A day runs from midnight to
midnight in this computer's time zone, which the command prints, and a commit belongs to the day it was committed. The
command reads the whole history and keeps only the commits of those days. When there are none it says so and exits
with status 1.

On a machine reached over SSH, forward the port it prints
(`ssh -L <port>:127.0.0.1:<port> <host>`) and open the link on your computer, or make a
file with `--output history.gitlog` and open that.

Needs Node.js 18.18 or later and git.

## Several repositories together

```
gource-online ../app ../api --since 2026-01-01
```

This plays up to 50 repositories as one history, each under a folder with its name, with no file to save or open. When
two have the same name, the later one is numbered (`/api-2/`); the command prints each repository's path with its folder.

It reads each repository with the Git command shown under "Pack for upload", so the log holds less than
one repository's does (a name `pack` would number, such as one with an email in it, plays as `author-<n>`), and serves it as described above: on `127.0.0.1`, at a random path. Before reading, it prints:

```
Your history stays on this computer.
  - Git reads commit metadata and may use configuration and .mailmap.
  - The log keeps author names, times, actions, file paths and AI co-author marks.
  - It leaves out emails, subjects, commit hashes and source file contents.
  - Shows the log in your browser from 127.0.0.1. Nothing is uploaded.
```

A repository with no commits, or none in the period, is named and left out. A path that is no repository, or a history
Git cannot read, stops the command with status 1 before anything plays, so a replay never misses a project unnoticed. A
repository listed twice is a usage mistake (status 2). To save several in one file, use `pack`.

## Pack for upload

`gource-online pack` writes an upload file instead: one or more local repositories (up to 50) in one file that you can
read, and then upload yourself to a site that accepts it. The command itself uploads nothing and contacts nothing.

```
gource-online pack ../app ../api --label app --label api --output upload.log
```

- With no path it packs the current project. With no `--output` it writes `<name>.upload.log` in your Downloads
  folder, or `<name> (2).upload.log` when that is taken. In a terminal on a Mac it also shows the file in Finder.
- `--output <file>` names the file. One that is already there is replaced only with `--force`. New files are readable
  by you only.
- `--label <name>`, once per repository in the same order, names the folder its lines go under (`/app/src/...`).
  Without it each repository's folder name is used, with other characters as `-`, or `project` when none is left. Labels are 1 to 64 letters,
  digits, `.`, `_` or `-`, never `:` or `/`, and differ from each other.
- `--anonymize` writes every author as `author-<n>`.

The file keeps, for each change, the time, the author's name, the action, the path under the label and the AI
co-author marks the player shows. It never contains emails, commit subjects, commit hashes, file modes, other
trailers or file contents. A name with `@`, `|`, `%`, `/`, `\`, a control, separator or bidirectional
character, token-shaped text, white space at either end, more than 128 UTF-16 code units, or a reserved form
(`self`, `contributor-...`, `unknown-...`, `author-...`) is written as `author-<n>`. The format is described in
`docs/features/upload-file.md` in the source.

It runs this Git command in each repository. `-z` ends each path with a NUL, so no file name needs quoting. Emails and
the `Co-authored-by` and `Made-with` trailers are read in memory only, to recognise AI agents; no subject is read.

```
git -c core.quotepath=off log --reverse --raw -z --encoding=UTF-8 --no-renames --no-show-signature --no-color --no-ext-diff --no-textconv \
  --pretty=format:"user:%aN%n%ct%n%an%n%ae%n%cn%n%ce%n%(trailers:key=Co-authored-by,key=Made-with,unfold,separator=%x1f)"
```

Before reading, it prints:

```
Your history stays on this computer.
  - Git reads commit metadata and may use configuration and .mailmap.
  - The file keeps author names, times, actions, file paths and AI co-author marks.
  - It leaves out emails, subjects, commit hashes and source file contents.
  - Writes one file on this computer. Nothing is uploaded.
```

and at the end the file's size and line count, each label with its lines, how many authors it wrote as `author-<n>`,
any file changes whose path the file cannot carry, then the file's full path, the command that shows it in its folder,
and the player that opens it in your browser. Exit status: 0 when the file is
written, 1 when a repository cannot be read, has nothing to pack (no file changes in any repository) or the file
cannot be written, 2 for a usage mistake (a bad or repeated
label, a repository listed twice); Ctrl+C ends it as in watching. The file is written beside its name first and
takes that name only when complete, so a failure or Ctrl+C leaves no partial file. With `--force`, a symbolic link at
that name is replaced by the file, not followed. A folder called `pack` is watched as
`gource-online ./pack`.

## What comes from Gource

The command itself is new. It runs the git command that Gource runs (`formats/git.cpp`), with a few
fields added for AI co-authors, and the page it opens is Gource ported to WebAssembly: the simulation,
the layout and the look are Gource's (`crates/README.md` in the source maps the port to the C++).

## Licence and source

GPL-3.0-or-later, like Gource; the licence is in `COPYING`. This package contains the
compiled page (`dist/`). Its source, and the command's, is at
https://github.com/joe-byounghern-kim/gource-online (`apps/cli/` for the command, `apps/player/`, `packages/viewer/` and
`crates/` for the page).
