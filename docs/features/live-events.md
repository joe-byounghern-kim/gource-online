<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Live events in the player

The player follows a live event: a log that grows while people watch, served by a live API that answers polls with
whole commits. Issue #252. The contract is MIT, in `packages/protocol/src/live.ts`; the hosted service implements the
API side, and the player's tests use a local one (`apps/player/tests/live-fixture.ts`).

## The link

```
https://viewer.example/#live=<live API URL>&key=<secret>&title=<text>
```

- **Keys:** `live`, `key` and `title`, each at most once; any other key (an `o.` option, `src`, `share`) refuses the
  link. A link with `live` is an event link; `parseLiveFragment` reads it, `liveEventUrl` writes it.
- **`live`:** an absolute `https:` URL (or `http:` on a loopback address), on the player's own origin or one of
  `GOURCE_PLAYER_SOURCES`, with no credentials, query or fragment. The player's CSP `connect-src` already lists those
  origins.
- **`key`:** the event's secret, 22–64 characters (at least 128 bits) of `A–Z a–z 0–9 _ -`. Anyone with the link can watch; the event's
  owner revokes it on the service.
- **`title`:** optional, as for `#src=` links (at most 200 characters, no control or bidirectional-override
  characters).

**Where the secret goes.** Only to the live API, in the body of each poll. The player never writes it anywhere else:
not into a copied link (an event has no "Copy link"), a recording's recipe or file name, the recent-logs list,
analytics events, the page title, or any storage. Back, or opening another log, replaces the address so the key
leaves the history entry.

## The poll

`POST <live URL>` with `LIVE_FETCH` (no credentials, no referrer, no redirects, no cache):

- **Body form** (the player's default): `key=<secret>\nafter=<n>\n` as `text/plain`, a CORS-simple request with no
  preflight. **Header form:** `Gource-Live-Key` and `Gource-Live-After`, with a preflight. `liveRequest` builds
  either; `parseLiveRequest` reads either on the server side and refuses a request that has both or neither.
- **Answer:** `text/plain`, at most 4 MiB, of whole items: a line `@<seq>`, then that commit's custom-log lines (at
  most 1 MiB per item). Pull-request lines (`.pull-requests/#N …||ev=pr-opened;…`) are items like any other and
  go through the player's pull-request handling.
- **Headers** (`LIVE_HEADERS`, all exposed to the page): `Gource-Live-Epoch`, `-Next` (the last sequence number in
  this page, or `after` when empty), `-More` (1 when more items are waiting), `-Head` (the newest sequence number),
  `-State` (`live` or `ended`), `-Now` (server time, unix ms), `-Poll` (seconds until the next poll), `-Gaps`
  (activity that could not be recorded, a count) and `-Limit` (`reached` when the event stopped taking activity).

`LiveCursor` keeps the player's side of the rules:

1. One request at a time.
2. Items, not bytes, are the unit: the player keeps the items after its `after` and sets `after` to the page's last.
   A page that starts past `after + 1` means a lost page: the player starts again from `after=0` (a gap restart).
   Items it already has (a retried or cached page) are skipped.
3. An empty page waits `Poll` seconds (1–300, default 2); a page with `More` polls again at once.
4. Catching up ends at the first page's `Head`.
5. The event closes once, on `ended` with no `More` and every item up to `Head`; the player then has the whole log.
6. A newer `Epoch` (the operator reset the event) drops everything and starts at `after=0`; an older one is ignored.
7. 404 stops polling: the event is unavailable (a wrong or revoked key, or a deleted event).
8. Any other failure (a status, a dropped connection, a malformed answer) backs off 2, 4, 8 … 30 s, or `Retry-After`
   (at least 2 s, at most an hour), and keeps the cursor.

Answers that bring nothing new several times in a row (repeated restarts, older epochs, `More` without items) back off
the same way after the first, and so do repeated gap restarts at the same place in an epoch, even when the pages
before the gap arrive each time: a misbehaving server is not polled in a tight loop.

`pollLive` (`packages/viewer/src/worker/live-source.ts`) runs these rules in the parser worker. Each item is one
commit for the parser (`LogParser.push_item`), so how items fall into pages never changes the log.

## The player

- **Clock.** The view follows server time minus a delay of the poll interval plus one second, so a commit is
  usually on screen before its time is shown. A history that is already there when someone opens the link is
  replayed in at most a minute (`LIVE_CATCH_UP_SECONDS`), then the clock runs at one second per second. Auto-skip
  is off, and the clock never runs backwards: a commit older than the clock plays at once without moving it.
  `LiveClock` (`packages/viewer/src/live-clock.ts`) computes the floor each frame; the engine's
  `GourceApp.set_live_clock` applies it.
- **Clock before a page.** Until an epoch's first page (at the start, after a new epoch or a lost page) the engine's
  clock is held where it is (`set_live_clock(-Infinity)`), so it neither runs ahead on its own nor jumps to real time.
- **Controls.** While the event runs, a Live mark replaces the seek bar: "Catching up", then "Live" (green); while
  polls fail, "Reconnecting…", neutral at first and orange after 30 s; "Stopped" (orange) when the page could not
  take an answer, with a Retry in the banner. Notes in the status line say that times are arrival times, that some
  activity may be missing (`Gaps`, or an event that ended at its limit), that new activity is not shown (`Limit`),
  or that the event is unavailable.
  Pause and the other controls work as usual.
- **Repository areas** are on by default: event logs use one-segment prefixes (`/<owner>:<repo>/…`), one area per
  repository.
- **Display cap.** At most 100,000 files are shown (`LIVE_DISPLAY_FILE_CAP`); above that the files unchanged for
  longest leave the view (pull-request nodes are exempt). The cap stays for the replay after the end; a seek orders
  the files it shows by when they last changed. The cap is the engine's `GourceApp.set_file_cap`.
- **The end.** When the event closes, the run becomes an ordinary seekable replay of the whole log, keeping the notes.
- **Recording is after the end.** A live event is recorded once it has ended: a recording needs the whole log, so the
  Record dialog works from the end on; while the event runs it says the full history has not arrived yet. This is the
  intended behaviour. Recording what has arrived so far while the event runs is a follow-up (#254, not started).
- **Reset and unavailable.** A new epoch starts the view over with the new log. A 404 before anything arrived shows
  "This live event is unavailable."; after that, the view keeps what it has and shows the note.

## Not covered

- Recording during the event: recording is after the end (see above); recording what has arrived so far is #254.
- Speed while live: the clock is real time; speed applies to the replay after the end.
- An option that restarts the run (for example a different `seconds-per-day`) replays the log so far at once and
  then follows the clock again.

## Performance

At the hosted limits (1,000,000 changed lines over 300,000 files) with the display cap, live play holds 60 fps and
an hour's catch-up about 50 fps on an Apple M1 Pro, with 385 MiB of wasm memory at the peak; see "Live events at
the hosted limits" in [../web-mvp/PERFORMANCE.md](../web-mvp/PERFORMANCE.md).
