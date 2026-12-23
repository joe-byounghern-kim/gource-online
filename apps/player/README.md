# Gource player

The standalone player (GPL-3.0-or-later), deployed as its own site (viewer.gource.online) and
bundled by `npx gource-online`. It plays one Gource log, which it gets in one of these ways:

- **By URL:** `#src=<log URL>&title=<text>&avatars=<avatar data URL>&share=<page URL>&o.<option>=<value>`. The player
  fetches the log itself, with no credentials, no referrer and no redirects, and the optional avatar data
  the same way.
  **Copy link** then gives the page `share` names (on one of `GOURCE_PLAYER_SOURCES`; any other is dropped) with the
  view's options in its fragment, instead of the player's own long link.
- **By postMessage:** from the page that opened it, or the page that embeds it in an iframe.
- **A live event:** `#live=<live API URL>&key=<secret>&title=<text>`. The player polls the live API for new commits
  and follows them as they arrive; the secret goes only to that API, in each poll's body. See
  [docs/features/live-events.md](../../docs/features/live-events.md).
- **From a local file:** opened or dropped on the page. The file is read on this computer.

The first two follow the MIT handoff protocol in `packages/protocol/src/player.ts`, documented in
[docs/features/player-handoff.md](../../docs/features/player-handoff.md). The player has no sign-in,
no account and no paid features. It only shows the data it is given: it never merges histories or alters a
log. Merging several histories and re-hosting their background images is the hosted service's job. It reads no cookies and requests nothing but the log it plays and the
avatar data its link names. It
tells the page that opened or embeds it how playback went (counts and sizes only, never a name; the
protocol's `event` message), and nothing to any other page.

## What comes from Gource

The player's code is new: Gource is a desktop program with no page around it. What it shows is Gource.
The canvas is `packages/viewer`, which runs the engine ported in `crates/` (see `crates/README.md`).
The options panel lists Gource's own options, with their names and defaults. The label font is GNU
FreeFont, the font Gource ships (`assets/fonts/README`).

| Folder | What | Gource equivalent |
|---|---|---|
| `src/screens/`, `src/ui/` | The viewer screen, the seek bar and the options panel | The HUD and `slider.cpp`; the options are `gource_settings.cpp`'s |
| `src/record/` | Recording to MP4 in the page | `--output-ppm-stream` piped to an external encoder |
| `src/ai/` | AI statistics and contributor styles | None |
| `src/handoff.ts`, `src/links.ts` | Getting a log by link or by postMessage | None; Gource reads a path or standard input |

## Build settings

| Variable | Meaning |
|---|---|
| `GOURCE_PLAYER_SENDERS` | Space-separated exact HTTPS origins whose pages may hand over a log and embed the player. |
| `GOURCE_PLAYER_SOURCES` | Space-separated exact HTTPS origins the player may fetch a `#src=` log, or a link's `avatars` data, from, besides its own. |
| `GOURCE_PLAYER_TEST_BUILD` | `1` makes a test build: http loopback origins, the placeholder engine (`?mock=1`) and the sample logs (`/samples/`). A release build has none of them; the dev server always has them. |
| `VITE_E2E_HOOKS` | `1` adds the test hooks: `window.__gource`, `?fixed-dt=<seconds>`, `?mock-record=1`. Never in a release build. |
| `GOURCE_SOURCE_REF`, `GOURCE_REPO_URL` | The source the page links: a tag or commit (default: the commit's `v*` release tag, else none) and the repository (default: the public `joe-byounghern-kim/gource-online`). With no ref the page links the repository's front page; in the public repository only a release tag is linked (`src/build-info.ts`). |

With none set, the player plays only local files and logs on its own origin, and cannot be embedded.

### A shared link's preview

The page carries Open Graph and card tags (`src/build-info.ts`, `linkPreview`; added to `index.html` at build time).
The fragment of a link (`#src=…`) is never sent to the place that draws a preview, so every link to a player
previews the same way. There is no `og:url`: the link that was shared is the address.

- Every build: `og:type`, `og:title`, `og:description` and a small card.
- A build whose senders include a `gource.online` origin also names that site and its share picture,
  `<site>/og.jpg` (1200×630, served by the site for any origin to embed), and says `noindex`: the hosted player
  has one address for every recording, and the site is the page to find.
- A self-hosted build names no picture and no rule for search engines. To add your own, edit `index.html`, or let
  your host add the tags.
- The `player-dist` archive of a public release is the build for gource.online (its policy names that site too):
  to host the player yourself, build it with your own settings.

```sh
scripts/build-web.sh            # the engine (packages/viewer/src/wasm)
pnpm -C apps/player dev         # http://localhost:5174/?mock=1 uses the placeholder engine
pnpm -C apps/player build       # dist/, with _headers for the static host
pnpm -C apps/player test        # unit tests
pnpm -C apps/player test:e2e    # the placeholder engine on the dev server, the built player on real origins, the real engine
GOURCE_PLAYER_TEST_BUILD=1 VITE_E2E_HOOKS=1 scripts/serve.sh
E2E_REAL=1 E2E_BASE_URL=http://127.0.0.1:8787 pnpm -C apps/player exec playwright test tests/viewer-real.spec.ts tests/ai-real.spec.ts tests/pr-real.spec.ts tests/record-real.spec.ts
```

## Screens

The player plays on one viewer screen (`src/screens/viewer.ts`): playback and seeking, the options panel, recording and
MP4 export, and the AI statistics. A log by URL keeps its link equal to the view (`o.<option>` in the
fragment). Opening a local file or another link while a page is handing over a log cancels that
handoff, and the page is told (`cancelled`).

With no log to play, the start screen (`src/start.ts`) offers a local file first, then how to make one: Gource's
one line to paste in the project folder, which plays it with `npx gource-online@<version>` or saves a file with Git alone
(`watchLines` and `gitLines` in `packages/protocol`; PowerShell on Windows). The version comes from
`apps/cli/package.json` at build time. It points to the hosted site (the `gource.online` origin among
`GOURCE_PLAYER_SENDERS`, else `https://gource.online`; left out when embedded), says what Gource is, and links the
public repository. It stays hidden while a log by link loads or a page may still hand one over.

Both the start screen and the settings panel link the licence, the source of the build and the third-party notices.

The screens report recordings and take a run-ending hook through `src/host.ts`. The player plugs in
its events for the page that opened or embeds it (`src/events.ts`) and no run-ending hook.

### Speed

The bar offers Slow, Normal and Fast (`SPEEDS` in `src/screens/viewer.ts`). Normal plays the whole history in 20 s to
2 min, by its number of commits: the engine's `seconds-per-day=auto` (`crates/gource-core/src/pace.rs`), the player's
default where Gource's is 10. Slow and Fast are Gource's time scale at 0.5 and 2 on top, so people and beams keep up
with the dates. Any other speed (a link's `o.seconds-per-day` or `o.time-scale`, the settings panel's, the `+ - , .`
keys') shows as a fourth choice, such as `10 s/day`. The record dialog asks for the length of the video instead: the same speed as on screen, 15, 30, 60 or 90 seconds, a length
or a speed of one's own. The engine finds the speed for a length (`record_seconds_per_day`,
`crates/gource-web/src/record/estimate.rs`). A saved preset keeps the length (`record-length`, no option of the
engine's), and `seconds-per-day=auto` for that speed, so it suits any history.

### Record a video from a link

Add the recording query to the player address before its `#src=...` fragment. Keep the whole
fragment. The [agent skill](../../skills/gource-online/SKILL.md) uses these defaults.

```text
?record=1&record-download=1&record-length=30&record-max-seconds=30&record-viewport=1280x720&record-framerate=30&record-tail-seconds=1&record-metadata=none
```

`record=1` opens the dialog after the log loads. Only then do these two dialog settings apply.

- `record-length` fits the history to a target of 1 to 14400 seconds. A short history can
  finish sooner. `record-max-seconds` separately limits the recording.
- `record-download=1` selects **Use browser download** for this dialog. It uses the existing
  1 GiB memory limit, ignores remembered values and leaves them unchanged. For larger videos
  keep the default file picker in Chrome or Edge.

The person or their browser agent checks the values and clicks **Record** and **Start recording**.
Opening a link alone never starts encoding or downloading. An agent waits for the download,
saves it before closing the browser and verifies the file. The player cannot see where the
browser saved it. Neither dialog setting is passed to the engine or embedded in a recipe.

### The seek bar

The bar is the run's playback time (`0:24 / 1:07`), at the speed in force, not the log's bytes as Gource's slider is. A
seek shows the history as it stood then: the engine adds and removes only the files that differ from those on screen
(`crates/gource-core/src/sim/seek.rs`), so nothing else moves, the camera stays, and a paused view stays paused.
Dragging the bar holds playback and seeks along with the pointer; where a seek takes over 50 ms (about 100,000 files),
the drag shows only the date and the seek waits for its end. The arrow keys move 5 seconds.

Gource's own seek, which starts on an empty scene, remains what `start-position` and a loop do, and so a recording
from the current position.

### Ending and replay

With reduced motion enabled, the player waits for Play. When the engine reaches the end of a
non-looping history, Play and Play again both restart the loaded log with its current settings.
Space on the canvas does the same. A restart needs no second download or handoff. The session's
`playback_ended` event still belongs to leaving or replacing the log.

Ordinary file labels that cross the viewport edge or crowd another name are omitted from the
frame. Selection and hover still show the file independently. The log and simulation are unchanged.

### Styles

Manual colours and other controls sit under More options at every width. The player uses
`#0b0c0e` as its default background. An explicit background colour still wins.

The settings panel opens with a style picker (`src/style-presets.ts`, #183): Default (Gource's own look), Calm, Clear
and Abstract, and Custom once anything a style sets has changed. A style replaces the viewer's look settings: it sets
every look, playback and label option (colours, sizes, speeds), its own value or Gource's default, so it looks the
same whatever was set before. Of `hide`, it sets only the date and the labels; the progress bar, the mouse, bloom,
users, files, the tree, the root, pull requests, AI decorations and custom avatars stay as the viewer set them, and so do avatar faces. It
never touches filters, the title, the colour seed, the file limit or the end of the run, and never re-simulates. The
speed it sets (Calm is Slow, the others Normal) is no part of the look: at another speed the style is still that style,
and a link's own speed replaces the style's. No
style hides the progress bar, which is the page's seek bar: Gource does not seek with `hide=progress`, and a viewer who
chose a quiet style still needs to find their place (cloud #334; Calm and Abstract hid it before, and their remembered
choice took the seek bar from every log after). A link's own `hide=progress` still hides it, until the viewer chooses a
style, which shows the bar again (unless the mouse is hidden: Gource hides the bar with it). No style hides the mouse
pointer either: a viewer would not expect it gone. A mouse the viewer hides stays hidden whatever the style; a progress
bar the viewer or a link hid stays hidden until a style is chosen. Neither counts for any style; a link made while Calm and Abstract still hid them opens in its style with them
hidden, the viewer's to show again. Clear's font scale
is a fixed 1.2: on a canvas at least 1600 device pixels tall at a device pixel ratio of 1, Gource's automatic scale is
2 or more, so Clear's labels are smaller there than Default's.

The record dialog offers the same styles beside the viewer's saved presets, and "Current view" for the live view's
look again. A saved preset sets the look it was saved with; the options of a run it may hold (a stop position,
filters) stay out.

The viewer's last choice is kept with the other saved settings (`gource.style.v1`) and applies to a view whose link or
page sets no style option of its own. A link made in Gource's default look carries none, so it opens in the viewer's
remembered style. `?preset=calm|clear|abstract|default` in the page's query (not the fragment, so not part of the
handoff protocol) opens the first log with that style, under the link's own `o.<option>` values; an unknown value is
ignored, and the choice is not remembered. For a log by URL, the page's link then carries the style's options instead
of the parameter; a handed-over or local log leaves the address as it was.

### Custom avatars

Every contributor gets a face from their name (`avatar-faces`, on in the player, off in the engine), and a spec from the
log or from the page replaces parts of it ([custom-avatars.md](../../docs/features/custom-avatars.md)). A page that
hands over a log may send avatar data after it (`avatars-pending`, then `avatars`; `player-handoff.md`, "Supplemental
avatar data"). A link may name avatar data too: `avatars=<URL>` beside `src`, under the same rule as `src` (the
player's own origin or one of `GOURCE_PLAYER_SOURCES`; any other URL is dropped and the log plays without it). The
player fetches it with the log and reads only `{"avatars": [[name, spec], ...]}` (status 200, `application/json`, at
most 4 MiB, at most 4096 pairs); anything else counts as none. The link it keeps and shares carries `avatars` on.
Either way the player then waits up to 4 s before the first frame: after 1 s a slot reserved under the bar says
"Loading avatars…" with **Start without avatars**. Data that comes once playback started is ignored. With
`hide=avatars` it neither fetches nor waits. A player
without this feature (0.2.0-beta.4 and earlier) refuses a link with `avatars` as it refuses any unknown key.

The build serves the avatar art at `/avatars/` (`catalogue.json`, `base.png`, `parts/<slot>/<id>.png`,
`ai/shades.png`), generated by `scripts/avatars/build.mjs` and readable from any origin; every other file keeps
`Cross-Origin-Resource-Policy: same-origin` (`src/headers.ts`).

`?avatar-preview` opens the preview mode (`src/avatar-preview.ts`): one spec drawn by the real engine, `base`, `ai` or
both side by side, from `#spec=…&name=…&view=…&background=…` or `avatar-preview` messages from an allowed sender. It
answers each message with the applied spec and the dropped ids, and runs no handoff, no playback events and no
timeout. It loads only the engine and the preview code, not the viewer screen.

A recording carries the `gource.online` mark and an end card, and opens with a one-second title card, unless the
record dialog's "gource.online mark and end card" and "Title card" are unticked (`record-branding=off`,
`record-title-card=off`). Both are free to turn off and never paid. The cards name the repository only for a public
log whose title is `owner/repo` (or what "Name on cards" says), and state no years or contributors when the host's
handoff marks the log `partial` (`partial=1` in a link, `partial: true` in `begin`, only to a player that announced
`partial-history`). With the title card on, Start first measures the video (the exact dry run) so the card can state
its length; stopping that measurement records without the length on the card.
