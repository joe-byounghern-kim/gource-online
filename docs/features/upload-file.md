<!-- SPDX-License-Identifier: MIT -->
# Upload file format (`gource-online pack`)

`gource-online pack` writes an **upload file**: the history of one or more local repositories, reduced to what a
playback needs, for a person to read and then upload to a hosting service themselves. This page describes the file so
that a service can check it with its own code. The description is MIT-licensed: implementing a reader or a writer
needs no code from this repository.

The command runs on the person's computer, makes no network request and uploads nothing. The writer is
`apps/cli/src/pack.js`; its tests are `apps/cli/test/pack.test.js` and `apps/cli/test/ai.test.js`.

```
gource-online pack [<repository>]... [--output <file>] [--force] [--label <name>]... [--anonymize]
```

- Up to 50 repository paths; none means the current project. Playback (`gource-online [repository]...`)
  takes as many, and serves this format on this computer when it is given more than one.
- `--output` names the file. Without it the file goes to the Downloads folder as `<name>.upload.log`, under a name that
  is not taken. A file that is already there is replaced only with `--output` and `--force`.
- `--label`, given once per repository in the same order, names the folder that repository's lines go under. Without
  it each label is the repository's top folder name, with every run of characters outside the label alphabet replaced
  by `-` (and cut to 64 characters); a name that leaves nothing usable becomes `project`.
- `--anonymize` writes every author as `author-<n>`.

## What is in the file, and what is not

| In the file | Never in the file |
| --- | --- |
| Commit times (committer time, unix seconds) | Emails of authors, committers or co-authors |
| Author names as shown (after `.mailmap`), except as below | Commit subjects and messages |
| Action per file: added, changed, deleted | Commit, tree and blob hashes; file modes |
| File paths relative to the repository, under its label | Trailers other than the AI marks below; signatures |
| AI co-author marks (`ai=`), as the player shows them | Absolute paths, folder names outside the repository, file contents |

The command does not ask git for subjects at all. It reads the author's and committer's recorded identities and the
`Co-authored-by` and `Made-with` trailers in memory only, to recognise AI agents with the same rules and table as the
engine (`crates/gource-sources/src/classify.rs`); only agent ids and models from a fixed grammar are written.

## Layout

UTF-8, lines end with LF, the file ends with LF. The first line is the header; every other line is a change line.

```
#gource-online-upload v1 web=4 api=2
1700000000|Jane Doe|A|/web/src/main.ts||ai=co:claude:Claude Opus 5.5
1700000000|Jane Doe|A|/web/README.md
1700000050|author-1|A|/api/server.js
1700000100|Ana|M|/web/src/main.ts
1700000200|Cursor Agent|D|/api/old.js||ai=au:cursor
1700000300|Ana|A|/web/docs/logo@2x.png
```

### Header

```
header  = "#gource-online-upload" SP "v" version 1*( SP label "=" count ) LF
version = "1"                                 ; this page describes version 1
count   = "0" / %x31-39 *DIGIT                ; change lines under /<label>/
```

One `label=count` per repository (1 to 50), in the order the repositories were given. Labels are unique, compared
without case. A reader refuses a file whose magic word or version it does not know.

### Labels

One path segment: 1 to 64 characters of `A-Z a-z 0-9 . _ -`, not `.` or `..`, and no text shaped like a GitHub token
(`gh[pousr]_…`, `github_pat_…`). A label never holds `:` or `/`, so an uploaded folder `/<label>/` cannot be mistaken
for a hosted repository folder written as `/<owner>:<repo>/`.

### Change lines

```
line    = time "|" author "|" action "|" path [ "||" ai ] LF
time    = %x31-39 *DIGIT                      ; unix seconds, > 0
action  = "A" / "M" / "D"
path    = "/" label "/" rest                  ; label is in the header
```

This is the custom log format the player reads (`timestamp|username|A/M/D|/path`), in its four-field form, or its
six-field form with an empty colour field and a meta field that holds only `ai=`. The player and Gource read the file
as it is; they skip the header as a line they do not understand.

- **path**: the file's path in its repository, under `/<label>/`. At most 4096 UTF-16 code units in all (the
  `length` of a JavaScript string). Each control character (U+0000–U+001F, U+007F–U+009F), line or paragraph
  separator (U+2028, U+2029), bidirectional control (U+061C, U+200E, U+200F, U+202A–U+202E, U+2066–U+2069), `|`
  and `\` in a path is written as `_`. A change is left out, and the command says how many it left out, when its
  path has an empty, `.` or `..` segment, is longer than 4096 code units or holds token-shaped text. A path may hold
  `@` (`logo@2x.png`): it is the repository's own file name.
- **ai**: as the engine writes it (`crates/gource-sources/src/meta.rs`), on the first line of a commit only:

  ```
  ai     = "ai=" credit *( "," credit )        ; at most 4 credits, at most 512 bytes
  credit = ( "au" / "co" ) ":" agent [ ":" model ]
  ```

  `au` is an agent that is the author, `co` an agent that assisted. `agent` is a registry id (`claude`, `codex`,
  `copilot`, `cursor`, `aider`, `jules`, `devin`, `amp`, `openhands`, `amazon-q`); `model` is
  `Claude <Family> [<version>]` or `Claude <version> <Family>` for `claude`, and `[A-Za-z0-9._-]+(/[A-Za-z0-9._:-]+)?`
  for `aider`, with `%`, `:`, `,`, `;`, `|` and `=` percent-encoded (`ollama/llama3%3A8b`). A model that holds
  token-shaped text, or that does not fit `[A-Za-z0-9 ._:/+,-]{1,64}` once decoded, is left out, and its credit kept without a model (unless the same agent has another model).

### Authors

The author is the name as shown (`%aN`), written as it is, except that a name becomes `author-<n>` when it:

- contains `@`, `|`, `%`, `/` or `\`;
- contains a control character, a line or paragraph separator or a bidirectional control (as listed for paths);
- contains token-shaped text;
- starts or ends with white space: the characters JavaScript's `String.prototype.trim` removes (U+0009–U+000D,
  U+0020, U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF);
- is longer than 128 UTF-16 code units;
- is empty, or, compared without case, is `self` or starts with `contributor-`, `unknown-` or `author-`.

Any other name is written exactly as recorded. `<n>` counts from 1 per file, in order of first appearance in the
file; the same name gets the same number wherever it appears. With `--anonymize` every name is numbered this way. A name written as it is therefore never contains `@`,
`|`, `%`, `/`, `\`, a control or bidirectional character, token-shaped text or white space at either end, is at most 128 code units long, and is never
one of the reserved forms;
`author-<n>` always stands for a numbered author.

### Order

Lines are grouped by commit: a commit's lines are consecutive and share the time and author. Commits are merged across
repositories by time: the next commit written is the earliest of each repository's next commit, and a tie goes to the
repository given first. Within a repository commits keep git's order (`git log --reverse`), which is not always in
time order, so a reader must not assume that times never decrease. Merge commits and commits without file changes
have no lines.

The custom log has no commit boundary of its own: a reader treats consecutive lines with the same time and author as
one commit, so two commits of the same second by the same author, in one repository or in two, play as one, and the
AI marks of either apply to both. Gource reads its own custom logs the same way.

## Checking a file (for a receiving service)

A service that accepts upload files should check, before it keeps anything:

1. The header: the magic word, a known version, labels in the label grammar, unique without case, and counts.
2. Every other line: 4 or 6 fields as above; a time; an action; a path under a label of the header, within the path
   rules; in the six-field form an empty fifth field and an `ai=` field in the grammar above. Times may go back:
   do not require them to increase.
3. Authors: either `author-<n>` or a name the author rule above would write as it is.
4. No `@` outside paths, and no token-shaped text anywhere.
5. Each label's count matches its lines.

A receiver may refuse a file with no change lines at all; `pack` does not write one.

The format cannot prove that a file came from a real repository or from this command; a service should present
uploaded histories as uploaded, not as verified.

## Versioning

A change that a version 1 reader would misread gets a new version number. Adding a meta key, a field or a header item
is such a change.
