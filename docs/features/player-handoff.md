# Player handoff protocol

`packages/protocol/src/player.ts` (MIT) defines how a page gives the player a log to play. The hosted
site, third-party pages and the CLI talk to the player only through this protocol. Issue #123.

## Public log by URL

The page opens the player at `playerUrl(player, { src, title?, avatars?, share?, options }, sources)`:

```
https://viewer.example/#src=<log URL>&title=<text>&avatars=<avatar data URL>&share=<page URL>&o.<option>=<value>
```

- **Fragment:** everything is in the fragment, which browsers never send to a server. `playerUrl`
  refuses a handoff whose fragment would be longer than `PLAYER_MAX_FRAGMENT` (16384 characters,
  after percent-encoding), so the player can read every URL it builds.
- **`src`:**
  - It is an absolute URL, or a path on the player's own origin.
  - Its origin must be the player's own or one of `sources`.
  - It must not carry credentials or a fragment, and must not be the player page itself.
- **Fetching `src`:** the player fetches `src` itself, with `PLAYER_LOG_FETCH`: `credentials: 'omit'`,
  no referrer and `redirect: 'error'`, so an open redirect on an allowed source cannot lead elsewhere.
  - The log server answers with CORS for the player's origin and **never** sends
    `Access-Control-Allow-Credentials`.
  - The player and the hosted site can be on the same site, so SameSite cookies do not protect a
    log. The URL path must only ever reach what anyone could download.
  - Owner-only logs never go by URL.
  - The player's CSP `connect-src` must include the `src` origins.
- **Options and title:**
  - `o.<option>` values are Gource options: at most 64, names `[a-z][a-z0-9-]*`, values up to
    1024 characters. The player still validates each one with the engine.
  - An option with a list of choices takes only those. `date-format` is one: `%A, %d %B, %Y %X` (day and time, the
    default), `%A, %d %B, %Y` (day) and `%B %Y` (month), for a history that knows no exact times. A player without it
    (0.2.0-beta.12 and earlier) ignores it and shows the day and time.
  - `controls` is the player's own: a page that embeds the player and hands the log over by `postMessage` may ask for
    `simple`, which leaves play and seek in a row under the picture and hides the title, back, recording, settings,
    speed, counts and "Play again". The page then offers those itself where it wants them. It changes nothing in a
    link, a window of its own or an older player.
  - The title is at most 200 characters, with no control or bidirectional-override characters.
    The player shows it as text only.
  - Unknown or repeated keys are refused. A player refuses the whole link then, so a page adds a key only
    for a player that reads it (`avatars` and `share` below).
- **`avatars`:** optional, the URL of the log's supplemental avatar data (see "Supplemental avatar data", "By
  link").
- **`share`:** optional, the page where people see this log, on one of `sources`, without credentials or a
  fragment; any other is dropped. The player's "Copy link" then gives `playerShareUrl(share, options)`: that
  page's address with the view's options in its fragment (`https://site.example/github/owner/repo#seconds-per-day=1`),
  instead of the player's own long link. The page reads them and hands them back as `options`. The player opens
  nothing from it. A player without it (0.2.0-beta.5 and earlier) refuses the whole link.

A live event, whose log grows while it plays, has its own link (`#live=…&key=…&title=…`) and poll, described in
[live-events.md](live-events.md).

## Log bytes by postMessage

Such a log can be private, and the protocol does not say which. So while one plays, the player keeps changed settings
in memory (style rules, AI options, recording defaults and presets), and they end with it; earlier stored settings are
still read. Its name stays out of the tab title. The player clears `window.opener` when the handoff ends, however it ends,
and at once when it plays a log by URL.

This path is for logs that must not appear in a URL, browser history or server logs, such as
owner-only results. The sender opens the player in a new window, or embeds it in an iframe, and
talks to that window only.

1. Player → sender: `features` with `{ features }` (the words of `PLAYER_FEATURES`, see "Supplemental
   avatar data" below), then `ready`, posted to `window.opener`, or else to `window.parent` when that is not
   the player itself. They carry nothing private, so their `targetOrigin` may be each allowed sender origin
   in turn. `features` always arrives before `ready`; a player older than it sends only `ready`.
2. Sender → player:
   - `begin` with `{ id, bytes, chunk_bytes, chunks, title?, options }`.
   - `chunks` × `chunk` with `{ id, seq, data }`. `data` is an `ArrayBuffer`, transferred.
   - `end` with `{ id }`.
3. Player → sender: `ack` with `{ id }`, or `error` with `{ id?, code }`. A sender that gives up
   partway sends `error` with its handoff's `id`, which ends that handoff at once.
   The player sends `error` with `cancelled` when it stops waiting because the person opened another
   log (a local file, or another `#src=` link), so the sender need not wait out its timeout.

### Messages and limits

- Every message carries `protocol: 'gource-player'` and `version: 1`. The player ignores messages
  of other protocols. It refuses another version with `version` and a malformed message with
  `invalid`.
- The limits are fixed by the protocol, so every sender meets every player's:
  - A log is at most `PLAYER_MAX_LOG_BYTES` (256 MiB, the hosted log cap).
  - `chunk_bytes` is between `PLAYER_MIN_CHUNK_BYTES` (64 KiB) and `PLAYER_MAX_CHUNK_BYTES` (4 MiB).
  - Every chunk but the last is exactly `chunk_bytes`, and `chunks` is `ceil(bytes / chunk_bytes)`.
  - The whole handoff must arrive within `PLAYER_HANDOFF_TIMEOUT_MS` (60 s) of `ready`.

### The receiver

`PlayerHandoffReceiver` takes one log, in order:
- A chunk out of sequence, a different `id`, or an early `end` gives `order`.
- A chunk of the wrong size gives `size`.
- The first error ends the handoff, and is reported once. Completion ends it too. Everything after
  that is `ignored`, so a stray message never looks like a failure of a log that is already playing.
- `ready`, `ack`, an `error` for another handoff, and other protocols are `ignored` and change
  nothing.

### The sender

`playerHandoffMessages` builds the sender's side. Each chunk's buffer is a fresh copy of exactly its
bytes, never the input's whole underlying buffer: a view such as Node's pooled `Buffer` shares that
buffer with other data. A `SharedArrayBuffer` input is refused.

## Supplemental avatar data

Some of what a log shows can come after the log itself: custom avatars
([custom-avatars.md](custom-avatars.md)), which a sender may compute separately from the log. Waiting for them
must never hold up a log that can already play, so they travel as a separate, optional message.

- **Support.** A player that takes them says `features` with `features: ['avatars']` before `ready`. A sender
  sends the messages below only to a player that did: an older player would refuse them as `invalid` during a
  handoff. A sender that does not know `features` ignores it, as `parsePlayerMessage` returns a code for it.
  `playerSupports(message, 'avatars')` checks it.
- **Declaring.** Sender → player: `avatars-pending` with `{ id }`, between `begin` and `end` of that log, at
  most once. One out of place (before `begin`, another `id`, malformed) is ignored; a second one makes the
  avatar data "none". Neither fails the handoff.
- **Sending.** Sender → player: `avatars` with `{ id, avatars }`, once, after `avatars-pending`, before or
  after `end`. `avatars` is a list of `[author name, spec]` pairs; an empty list means there is none. One
  without a declaration is ignored.
  `playerAvatarsMessage(id, avatars)` builds it and throws outside the limits:
  - at most `PLAYER_MAX_AVATAR_ENTRIES` (4096) pairs;
  - a name is 1 to `PLAYER_MAX_AVATAR_NAME` (256) UTF-16 units, with no `|`, line break, control character
    or bidirectional override;
  - a spec is the text of an `avatar` meta value: 1 to 192 characters of printable ASCII without `% ; | =`.
- **Meaning.** The player applies each spec to the author of that name exactly as an `avatar` meta value on
  that author's log lines would be, read by the same parser, and in place of any spec the log itself gives
  that name. A spec the parser cannot use is dropped and that author keeps the default look. The first pair of
  a name wins.
- **Errors.** Avatar data is supplemental, so it never fails the log: only the log's own messages (`begin`,
  the chunks, `end`) out of order or in the wrong sizes do. Once avatar data is declared, a malformed
  `avatars`, one for another `id`, a second `avatars` or a second declaration makes it "none", and a good list
  after that does not bring it back; before a declaration such messages are ignored. After the log is
  complete, a malformed `avatars` for this log, or the sender's `error` for this log, counts as "none".
  Every other message after the log is ignored. The `ack` still comes when the log is complete, so a sender
  may stop listening then and post `avatars` later to the window it holds.
- **Waiting.** The player starts playback as soon as the log can play, unless avatar data was declared and has
  not arrived. Then it waits: after `PLAYER_AVATARS_NOTICE_MS` (1 s) a reserved slot under the bar shows
  "Loading avatars…" with a **Start without avatars** button, laid out from the start so nothing moves; at
  `PLAYER_AVATARS_LIMIT_MS` (4 s) it starts without them. Data that arrives after playback started is
  ignored: looks never change during a run. Data that arrives before the log can play is applied before the
  first frame. A view that starts with `hide=avatars` does not wait at all: it starts as soon as the log can
  play, drops a pending supplement and does not fetch a link's; turning avatars on later shows the log's own
  specs and the default faces.
- **Without a declaration** nothing changes: local files, `npx gource-online` and older senders play as
  before.

### By link

A log by URL can name its avatar data in the same link: `avatars=<URL>` in the fragment, beside `src`.
A link that carries it can be shared and reloaded like any other, and shows the same avatars wherever it opens.

- **Trust.** The URL obeys exactly the rules of `src`: an absolute URL or a path on the player's own origin,
  from the player's origin or one of `sources` (the build's `GOURCE_PLAYER_SOURCES`), with no credentials and
  no fragment. A link whose `avatars` URL fails them still plays its log, without the avatar data: the player
  drops the parameter and does not fetch it. `playerUrl` throws on such a URL instead.
- **Fetching.** The player fetches it at the same time as the log, with `PLAYER_LOG_FETCH` (no credentials,
  no referrer, `redirect: 'error'`), each time the link is opened or reloaded. A retry of the same log reuses
  the outcome and does not wait again. The server answers with CORS for the
  player's origin like a log server, and never sends `Access-Control-Allow-Credentials`; the URL must only
  ever reach what anyone could download.
- **Document.** The response is status 200, `Content-Type: application/json` (parameters allowed), at most
  `PLAYER_MAX_AVATAR_DATA_BYTES` (4 MiB, which every list within the limits fits), UTF-8, and exactly this
  object:

  ```json
  {"avatars": [["Jane Doe", "v:2,tint:3366cc,acc:crown,top:curly"], ["bob", "v:1,acc:glasses"]]}
  ```

  The object has no other key. `avatars` follows the limits and rules of the `avatars` message: at most 4096
  pairs, the same name and spec checks, the first pair of a name winning, an empty list for none.
  `playerAvatarData(avatars)` writes it and `parsePlayerAvatarData(text)` reads it.
- **Errors.** Anything else is "none" and the log plays without the avatar data: a network or CORS error, a
  redirect, another status or content type, a longer body, bytes that are not UTF-8, JSON of another shape or a
  pair outside the limits. One bad pair makes the whole document "none".
- **Waiting.** The rule above applies unchanged. The player waits once the log can play: "Loading avatars…" and
  **Start without avatars** after 1 s, a start without them at 4 s, data after the start ignored. With
  `o.hide=avatars` the data is not fetched.
- **Sharing.** The link the player keeps in the address bar, and the one it shares, keep `avatars`.
- **Older players.** A player without this feature, including `0.2.0-beta.4` and earlier, refuses a link with
  an `avatars` key as it refuses any unknown key ("This player link is not valid"). It fetches nothing, and it
  plays nothing either. A page adds `avatars` only to links for a player that has the feature: one that serves
  `avatars/catalogue.json` (section 9 of [custom-avatars.md](custom-avatars.md)) reads it.

`PlayerHandoffReceiver` reports a declared list with the log (`complete` with `avatars`), or `avatars:
'pending'` and later one `avatars` result. The version stays 1: a version change would make every older
player refuse the whole handoff.

## Avatar preview

`?avatar-preview` in the player's query opens a mode of its own: no log, no handoff, no `ready`, no handoff
timeout and no playback events. It draws one avatar spec on the player's background, for an avatar editor
that embeds or opens it. Its input is in the fragment only, so no server sees it:
`?avatar-preview#spec=<spec>&name=<log name>&view=both|base|ai&background=rrggbb`. `view` picks the avatar as
it always shows (`base`), as it shows during AI-assisted work (`ai`) or both side by side (the default); the
name seeds the default face and, without a tint, the colour.

- Player → sender: `avatar-preview-ready` with `{ spec, revision }`, the newest spec version the player reads
  and its catalogue revision, to each allowed sender origin in turn.
- Sender → player: `avatar-preview` with `{ seq, spec, name, view?, background? }`; `seq` is an integer from 0
  to 2³¹ − 1, and `spec` and `name` are at most `PLAYER_MAX_AVATAR_PREVIEW_TEXT` (256) characters.
- Player → sender, to that sender's origin only: `avatar-preview-state` with `{ seq, ok, applied, dropped }`:
  whether the spec gives an avatar, the canonical text of what is drawn (empty for the default look) and the
  ids it dropped (unknown, or a second accessory for a slot).

A page that only needs pictures can skip the preview and draw avatars itself from the player's avatar files
([custom-avatars.md](custom-avatars.md), "Static render").

## The end of a replay

Player → sender: `replay-ended`, with nothing in it, each time the replay on screen reaches its end and stops: when
"Replay ended" and Play again show. A page that embeds the player may cover it then with what comes next. It also comes
when the person drags to the end, never while recording or with `loop`, and it is not a count (see `playback_ended`
below). A player older than 0.2.0-beta.13 never sends it, so such a page keeps a control of its own that does the same.
An older sender's `parsePlayerMessage` returns a code for it, as for any type it does not know, and ignores it.

## Events for the sender

Player → sender: `event` with `{ event, props }`, how playback went. `event` is one of `PLAYER_EVENTS`,
the player's own events of `ANALYTICS_EVENTS` (`packages/protocol/src/analytics.ts`). `props` holds only that
event's own properties, never the common `app_version` and `screen`, which the page adds itself. Each
text property is a fixed word or a short code, and each number is between 0 and 10⁹.
`parsePlayerMessage` refuses anything else, and the player never sends what it would refuse:
- `log_opened` with `{ source, log_size, commits }`, when the whole log is read. `source` is `url`,
  `message` or `file`. `log_size` is one of `SIZE_CLASSES` (`sizeBucket`). `commits` is rounded to two
  significant figures.
- `playback_started` with `{ first_frame_ms, fps_p50_5s? }`, after the first five seconds on
  screen, and `playback_ended` with `{ watched_s, completed }` when another log opens, the person
  goes back to the start screen, or `pagehide` fires. The player tries to send each event once
  per shown log. Reaching the last commit or hiding a tab alone does not end the log. If the log
  closes early, start is sent immediately before end. A slow stream may start before
  `log_opened`. An unfinished load ends with `completed: false` and sends no late open.
  - Delivery is best effort. In Chrome 159 tests, closing the window and returning to the
    start screen both delivered the end event. Navigation to another document could leave
    `MessageEvent.source` null for messages sent during `pagehide`. Discard them even if
    the origin matches. Always check both the exact window and origin (see [Origins](#origins)).
  - `watched_s` is rounded elapsed time on screen, including pauses. The beta.12 receiver
    accepts older messages with only `watched_s`. The beta.11 receiver rejects the entire
    event if it includes `completed`. Upgrade the receiver first.
  - If the end event or its boolean `completed` field is missing, completion is unknown.
    Never infer viewer counts or drop-off from missing data. An explicit `false` means
    no live pass qualified.
  - `true` requires a successful load and a live pass through the last visible commit of the
    selected range (including `start-date`, `stop-date` and filters). A one-commit range counts
    after its tick. Empty selections and early stops do not. A source marked partial can still
    finish its loaded range. This says nothing about the completeness of the repository.
    Playback follows log order and stops at the first visible commit past the end date.
    If that cuts off a later visible commit inside the selected dates, completion is false.
    With log days `1, 2, 1, 3, 4`, a pass through days 2–3 can also show the intervening
    day 1 and still complete. Check scenes separately for strict date limits. Completion,
    the log cursor and the total loaded count cannot tell you the exact filtered count.
  - Pausing and resuming is fine. A manual seek past zero disqualifies that pass, even if
    playback subsequently reaches the end. Seek to zero, restart or loop to try again.
    Restart and loop reapply the selected start and stop boundaries. A completed pass
    still counts if another pass stops early.
  - Recording and preview ticks never contribute. Ignore a live pass ending while the
    recording dialog is visible. Playback while the dialog loads still counts, including
    when loading fails or is retried. Prior and later ordinary completions still count.
    Only the boolean is relayed. The engine's pass counter stays local.
- `recording_started`, `recording_finished` and `recording_failed`, with the recording's resolution
  (`WxH`), frame rate and length, and for a failure its `reason`, a snake_case code.

No event carries a name, a path, an address or log text. The player posts each one to the window that
opened or embeds it, also after `window.opener` is cleared (it keeps that window from the start). It posts
with each allowed sender origin as `targetOrigin`, and only with the sender's own once a handoff fixed it,
so only a sender's page hears it. A player with no such window, such as a link opened on its own or
`npx gource-online`, sends nothing. The player makes no request for events. The sender decides whether
and how to count them, and ignores any `event` that is not from the player window it opened or embedded.
The receiver ignores `event`.

## Origins

Both sides check the other's exact origin before they look at a message:
- The player:
  - accepts messages only when `event.source` is the window it posted `ready` to, and `event.origin`
    is in its configured sender list;
  - keeps senders and log sources as two separate lists (`parsePlayerOrigins`, `playerOriginAllowed`).
- The sender:
  - accepts the player's messages only when `event.source` is the player window it opened or
    embedded, and `event.origin` is the player's origin;
  - posts with that exact origin as `targetOrigin`, never `'*'`.
- `parsePlayerOrigins` takes exact HTTPS origins. It allows http loopback origins only with
  `{ loopback: true }`, for development; production configuration must not pass it.
- A sandboxed page has origin `"null"`, which is never allowed.

## Headers this needs

The base headers send `Cross-Origin-Opener-Policy: same-origin`, which cuts the opener link both
ways. Under it, the new-window mode cannot work: the player's `window.opener` is null and `ready`
never arrives.
- The sender page uses `Cross-Origin-Opener-Policy: same-origin-allow-popups`. It opens the player
  without `noopener`, and keeps the returned window.
- The player document uses `Cross-Origin-Opener-Policy: unsafe-none`, or sends none.
- For the iframe mode, the player's CSP lists the senders in `frame-ancestors` instead of the base
  `'none'`. The sender's CSP allows the player in `frame-src`.

## The player

`apps/player` implements both paths (`src/handoff.ts`). Its settings are fixed when it is built:
- `GOURCE_PLAYER_SENDERS`: the pages that may hand it a log, and embed it (`frame-ancestors`);
- `GOURCE_PLAYER_SOURCES`: the origins it may fetch a `#src=` log from (`connect-src`);
- `GOURCE_PLAYER_TEST_BUILD=1`: also allows http loopback origins and the placeholder engine, for tests only.
  A release build allows neither.

A page may also put `?preset=<style>` in the player's query: a built-in style (`calm`, `clear`, `abstract` or
`default`) for the first log the player opens, under the handoff's `o.<option>` values. It is outside this
protocol: `playerUrl` neither builds nor checks it, and the player ignores an unknown value
([apps/player/README.md](../../apps/player/README.md#styles)).

It sends the headers above (`src/headers.ts`, emitted as `_headers`). `apps/player/tests/player.spec.ts`
runs the built player on real origins, with no request interception:
- a sender page in an iframe, and in a new window under `same-origin-allow-popups`;
- a frame of the sender page, which is ignored, and the opener's window after it moved to another
  allowed origin, which is ignored too (the first sender fixes the origin);
- a log server, including a redirect to an allowed log, which `redirect: 'error'` refuses;
- a hostile origin that may neither embed the player nor hand it a log, nor hear its events;
- avatar data with the log, after it, never (the notice, **Start without avatars**, the 4 s limit), late and
  out of order, and the avatar preview's fragment and live updates;
- the sender hearing a log open, start and end, by URL, handed over and embedded, never with a name.

## Not covered here

- The hosted site's CORS for public logs, and its sender.
