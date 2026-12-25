# @gource-online/protocol

The shared contract of [Gource Online](https://github.com/joe-byounghern-kim/gource-online),
MIT-licensed for use by any client or service.

**Analytics change in 0.2.0-beta.12.** Remove `repo` from `analysis_started` producers.
`sanitizeBatch` discards the field from older senders while preserving the code host (`host`)
and analysis option flags. The player cannot relay analysis events.

## API

- `parseRepoUrl`, `validateBranch`, `validateDate`, `validateSubdir`: which repository URLs and
  analysis options a clone service accepts, with the test vectors in `vectors/repo-urls.json`;
- the clone service API types (`/api/analyze`, `/api/jobs/:id`, `/api/features`);
- additive personal-discovery/consent/analysis and rich PR mode API types, plus a whitelisted
  final-log/index descriptor reader (no identity evidence, account IDs or private index rows);
- revisioned analysis display state (`ActivityProjectStage`, `ActivityProjectProgress`,
  `ActivityAnalysisState`, `readActivityAnalysis`), optional on `ActivityJobResponse`, and
  authenticated current-account resume (`ActivityResumeResponse`, `readActivityResume`);
- feature ids and the feature registry parser;
- frozen snapshot responses with an optional canonical `share_url`, and bounded owner-only
  `GET /api/snapshots?limit=10&cursor=...` pages. `readActivitySnapshotList` copies only creation,
  expiry, state, project count, period and byte size. A null period means older listing metadata
  is unavailable. Pages contain at most `SNAPSHOT_PAGE_SIZE` entries and an opaque `next_cursor`
  or null. Cursors are positions, not authorization. Published share links use `snapshotShareUrl`
  and always enter the guarded playback route. They never contain storage credentials and do
  not bypass source visibility revalidation;
- repository boundaries in a multi-repository activity log: one top-level directory
  `/<owner>:<repo>/` and one actor `<owner>/<repo>` per repository
  (`activityRepositoryDirectory`, `activityRepositoryActor`), and `activityRepositoryOf` /
  `activityRepositoryFilter`, which also accept the legacy `/<owner>/<repo>/` layout;
- Gource's git log command (`LOG_ARGS`, `PRETTY_AI`) that `gource-rs convert --from git` reads;
- custom avatar specs (`parseAvatarSpec`, `validateAvatarSpec`, `formatAvatarSpec`,
  `formatCompleteAvatarSpec`, `logLineWithAvatar`, `stripAvatarPairs`, `AVATAR_ACCESSORIES`), with the test vectors in
  `vectors/avatar-specs.json`;
- live events: the player's `#live=` link (`parseLiveFragment`, `liveEventUrl`), the poll (`liveRequest`,
  `parseLiveRequest`, `LIVE_FETCH`), its answer (`parseLiveHeaders`, `formatLiveHeaders`, `parseLiveItems`,
  `formatLiveItems`), the player's side of its rules (`LiveCursor`, `livePollDelayMs`, `liveBackoffMs`) and its
  limits (`LIVE_*`).

No runtime dependencies. The rest of Gource Online is GPL-3.0-or-later; see `LICENSING.md`
in the repository.

Nothing here is Gource's code. `LOG_ARGS` states the arguments of the git command Gource runs
(`formats/git.cpp`), so every producer of a log uses the same one.

## Lines to paste

`watchLines(version)`, `saveLines(version, next)` and `gitLines(next)` return a line for a person to paste into a terminal,
for Unix shells and for PowerShell. The person runs it, so pass only text you wrote yourself. `version`, `next.say` and
`next.url` may hold plain characters only: a quote, `$`, a backtick, a backslash or a line break throws a `TypeError`. A
page's own address is not safe by itself: a browser keeps such characters in a host name.

## Analysis progress and resume

`readActivityJob` remains compatible with responses without `analysis`. If present, that
state must validate: 1–50 unique projects (one for rich PR analysis), exact opaque IDs,
safe canonical `owner/repo` names, closed stages/codes, ready-only completion counts,
revision 0–1024, real UTC dates strictly under ten calendar years, and the original strict
UTC `expires_at`. ETA is explicitly unknown (`estimate_seconds: null`). Readers copy and
freeze only public allowlisted fields, including nested records and arrays.

`GET /api/activity/resume` authenticates the current account without accepting request
account/job authority. `readActivityResume` accepts `{ analysis: null }` or a validated
running/ready/failed job with analysis state, never a queued/cancelled job. Existing job
SSE event names carry the same DTO with the revisioned latest state. Reconnect replays
that state, not invented stage history. Deduplicate by job ID and revision. Reads, resume,
and SSE replay never extend the original creation-based TTL or revive expired work.

`activityAnalysisRetry` defines the only valid retry receipt: `kind: 'new-analysis'`,
`requires_confirmation: true`, `reacquires_sources: true`, `additional_analysis_jobs: 1` and the
exact `projects` to keep. `coverage_incomplete` keeps every project. A partial source/provider
failure with a ready and a failed project must carry it, excluding only the failed projects
(**Continue with available projects**). Session, consent, grant and quota failures never carry it.
It means an explicitly confirmed new acquisition with a new job/idempotency key and one
additional analysis job, never an automatic retry or revival of the failed job. Current grants,
quotas, source access, and fresh consent/discovery as needed still apply. Neither resume nor
warm caches supply authority.

## Custom avatars

A custom log may give a contributor a custom avatar: a tint that replaces the name colour, parts drawn over the
avatar (hairstyle, eyes, mouth, face detail, body detail), a hair colour, and up to one accessory per accessory slot,
worn only while the contributor's work is AI-assisted. The spec is the meta pair `avatar` on a line of that
contributor, and it belongs to the line's user name as written in the log:

```
1790942378|jane|A|/src/a.rs||avatar=v:2,tint:3366cc,acc:crown+glasses,top:curly,eyes:round,hair:auburn
```

- **Format:** `v:1` or `v:2` (required), `tint:RRGGBB`, `acc:<id>+<id>...`, and one id each for `top`, `eyes`,
  `mouth`, `face`, `body` and `hair`, all optional, joined by `,` in any order; at most 192 bytes (`MAX_AVATAR_BYTES`)
  of printable ASCII without `% ; | =`, 12 fields and 8 accessory ids read, ids of 1 to 24 bytes. Version 1 viewers
  ignore a `v:2` spec as a whole, so writers emitting `v:2` never show half an avatar there.
- **Catalogue:** `AVATAR_CATALOGUE` lists the slots (`AVATAR_PART_SLOTS`, `hair`, `AVATAR_ACCESSORY_SLOTS`: `head`,
  `eyewear`, `neck`, `chest`), every item with its name, colour, drawing layer, anchor, image and the catalogue
  `revision` that added it, the spec `limits` and the default AI decoration (`aiDefaults`). The player serves the same
  catalogue at `/avatars/catalogue.json` with the art beside it, readable from any origin. `AVATAR_ACCESSORIES` keeps
  the accessories in canonical order.
- **Default faces:** `defaultAvatarParts(name)` gives the parts and hair colour a viewer with `avatar-faces` on draws
  for a name, from a hash of its UTF-8 bytes and a frozen pool (`AVATAR_FACE_POOL`), so adding catalogue items changes
  no default face; the `defaults` vectors hold on both sides.
- **Reading never costs playback.** The engine keeps the first valid spec per user name, for at
  most 4096 names. Anything it cannot use falls back to the default look: a malformed spec is
  ignored as a whole, a newer `v` is ignored silently, a bad tint or id drops only that part, and
  unknown fields and ids, repeated fields and a second accessory for a taken slot are dropped (the
  first wins). `parseAvatarSpec` reads exactly as the engine does and reports `malformed` the
  way the engine counts a bad meta value.
- **Writers are strict.** `validateAvatarSpec` rejects what a reader would drop (`empty`, `tint`,
  `accessory`, `slot`, `part`, `length`), and `formatAvatarSpec` writes the canonical text: `v:2`, the tint in
  lower case, the accessories in canonical order, then `top`, `eyes`, `mouth`, `face`, `body` and `hair`.
  `formatCompleteAvatarSpec(input, name)` also fills every part slot and `hair` the input leaves out with the name's
  default face: an editor saving a chosen look uses it, so the look never changes with the viewer's `avatar-faces`.
  `no-eyewear` is an accessory without art (catalogue `colour` null): it takes the eyewear slot and draws nothing
  there, removing the default AI shades.
- **Putting a spec in a log:** `logLineWithAvatar(line, spec)` adds the pair to one line, after
  the colour slot (an empty one when the line has none) or after the other meta pairs, in place of
  any old `avatar` pair. It returns null when the line cannot carry it: not a custom log line, a PR
  event line (an `ev` pair), or a meta field that would pass 512 bytes (`MAX_META_BYTES`) or eight
  pairs (`MAX_META_PAIRS`). Write each spec once, on the contributor's first line in the log, so the
  avatar is there when the contributor first appears; use another line of theirs when it returns
  null. A log without specs stays byte for byte what it was. C++ Gource stops reading at the colour
  slot, so it reads these lines unchanged.
- **A spec is decoration, not proof of identity.** Anyone who writes a log line can write a spec
  for any name, and viewers draw every valid one. A host that shows a look as someone's own first
  removes every spec with `stripAvatarPairs(log)`, then adds only the specs it verified itself.
  `stripAvatarPairs` takes one line or a whole log and removes every meta pair whose key is
  exactly `avatar`: on every line that has a meta field, in every position, PR event lines, pairs
  past the eighth and fields over 512 bytes included. It never looks at the value, because the
  engine percent-decodes and trims it: `avatar=%20v%3A1%2Cacc%3Aglasses` is a spec. Every other
  line comes back unchanged. The `strip` cases of the shared vectors hold on both sides.
- **Beside the log:** a page that hands the player a log may send `[name, spec]` pairs separately instead
  (`avatars-pending`, then `avatars`; see "Player handoff" in `docs/features/player-handoff.md`), after the player
  announced `features: ['avatars']` (`playerSupports`). `playerAvatarsMessage(id, pairs)` builds the message. Such a
  spec wins over the log's for that name, and the log itself stays the same whatever avatars are shown.
  A link does the same with `avatars=<URL>` beside `src` (`playerUrl(player, { src, avatars, options }, sources)`):
  the URL serves `playerAvatarData(pairs)`, the JSON `{"avatars": [[name, spec], ...]}`, which the player reads with
  `parsePlayerAvatarData`. Add it only to links for a player that reads it; an older one refuses the link.
- **Viewing:** viewers draw custom avatars unless `hide` includes `avatars` (`o.hide=avatars`).
  `avatarDisplayColour` gives the colour a tint is drawn in, for previews.
