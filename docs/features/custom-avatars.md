<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Custom avatars (viewer#182)

Status: version 2 implemented in the engine, the player and `@gource-online/protocol`. Date:
2026-12-06. Version 1 (tint and six accessories) shipped first; version 2 adds faces, hair, 24
accessories, default faces, a soft glow, avatar data handed over beside a log, the avatar files for
pages that draw avatars themselves, and an avatar preview.

## 1. Summary

A contributor may have a custom avatar: a **tint** that replaces the name colour, **parts** drawn
over Gource's avatar (hairstyle, eyes, mouth, face detail, body detail), a **hair colour**, and up to
one **accessory** per accessory slot, which shows only while the contributor's work is AI-assisted.
A spec comes from one of two places:

- the custom log, keyed by the user name it appears with, so a log stays one streamable text file and
  C++ Gource reads it unchanged (§2);
- the page that hands the player a log, as a separate list of `[name, spec]` pairs that may arrive a
  little later (§8).

Without specs a log gives the same batches, view hashes and frames as before. A contributor without
a spec gets a **default face** from their name when the `avatar-faces` option is on (the player's
default, §5). A viewer can turn custom avatars off (`hide=avatars`, the panel's **Custom avatars**
switch), and a recording draws the same avatars as the run on screen.

## 2. Format

The custom log's meta field (after an explicit colour slot) carries the pair `avatar` on a line of the
contributor it describes:

```
1790942378|jane|A|/src/a.rs||avatar=v:2,tint:3366cc,acc:crown+glasses,top:curly,eyes:round,mouth:grin,face:freckles,body:hoodie,hair:auburn
```

The grammar, limits and fallback rules are stated once, in `crates/gource-core/src/avatar.rs` and in
the MIT protocol package (`packages/protocol/README.md`, "Custom avatars"; `src/avatar.ts`). Both pass
the shared vectors `packages/protocol/vectors/avatar-specs.json` (88 spec texts, 19 log lines, 18 logs
to strip and 9 default faces). In short:

- `v` is required: `1` or `2`. `tint:RRGGBB`, `acc:<id>+<id>...`, `top`, `eyes`, `mouth`, `face`,
  `body` (one part id each) and `hair` (a hair colour id) are optional, in any order.
- At most 192 bytes of printable ASCII without `% ; | =`, 12 fields and 8 accessory ids read; ids are
  1 to 24 bytes of `[a-z][a-z0-9-]*`. The canonical text built from every slot's longest id fits in
  192 bytes (a protocol test checks it, and `validateAvatarSpec` reports `length` otherwise).
- A malformed spec counts once in `bad_meta` and is ignored. A newer `v` is ignored silently. A bad
  tint or id drops only that field. Unknown fields and ids, repeats and a second accessory for a taken
  slot are dropped, the first winning. Nothing about a spec can cost a line.
- The first valid spec per user name wins, for at most 4096 names per log. A spec belongs to the name
  as written in the log line (an empty name is Gource's `Unknown`).
- `none` is a real id in `top`, `face` and `body`: it clears that slot even when default faces are on.
  `no-eyewear` is the accessory counterpart: an accessory without art that takes the eyewear slot and
  draws nothing there, so `v:2,acc:crown+no-eyewear` wears a crown without the default AI shades (§4).
  Every accessory slot may get its own `no-<slot>` id later; only `no-eyewear` exists now.
- Writers (`validateAvatarSpec`, `formatAvatarSpec`) are strict and write the canonical order: `v:2`,
  `tint`, `acc` (slot order, then catalogue order), `top`, `eyes`, `mouth`, `face`, `body`, `hair`.
  They write only the slots they are given: a slot left out shows the author's default face. An editor
  that saves a look someone chose uses `formatCompleteAvatarSpec(input, name)`, which fills every part
  slot and `hair` the input leaves out with that name's default face (the longest such spec still fits),
  so the saved look never changes with the default faces or the player's `avatar-faces` setting.

### Compatibility

| Spec | Version 1 viewer | Version 2 viewer |
|---|---|---|
| `v:1` with tint and accessories only | tint, accessories | tint, accessories |
| `v:1` with part fields, within 128 bytes | tint, accessories (parts are unknown fields) | everything |
| `v:1` over 128 bytes | ignored (malformed) | everything |
| `v:2` | ignored silently (newer version) | everything |
| `v:3` and later | ignored silently | ignored silently |

`acc` means "worn while AI-assisted" in every version; a later version must not change that.
Reserved: a colour variant of an accessory will be written `<id>.<variant>` (for example
`acc:crown.silver`), and only in a version 3 spec or later. Version 1 and 2 readers count such an id as
malformed and drop it, so a writer never emits one under `v:1` or `v:2`. Writers
emit `v:2`, so version 1 viewers show the default look for new specs rather than half of one.

**Rule for a version 3.** Everything a viewer draws for an avatar stays under the one key `avatar`, so
`stripAvatarPairs` keeps removing all of it. A version 3 writer that wants older viewers to show
something may put two `avatar` pairs in a log for the same name: a `v:2` spec on the contributor's first
line and the `v:3` spec on a later line. A version 2 viewer ignores the `v:3` spec and keeps the `v:2`
one; a version 3 viewer must then prefer the newest version it reads for a name, which is the only
change it makes to "the first valid spec wins".

## 3. Catalogue and art

| Slot | Kind | Ids |
|---|---|---|
| `top` | part, in the hair colour | `none` `short` `side-part` `spiky` `curly` `afro` `bun` `long` `ponytail` `mohawk` `bob` `buzz` `wavy` |
| `eyes` | part | `dots` `round` `happy` `sleepy` `wink` `wide` `sparkle` `focused` `glance` `lashes` |
| `mouth` | part | `smile` `grin` `open` `flat` `smirk` `tongue` `cat` `ooh` `laugh` `teeth` |
| `face` | part | `none` `freckles` `blush` `beard` `moustache` `stubble` `goatee` `mole` `brows` `plaster` |
| `body` | part | `none` `collar` `v-neck` `hoodie` `stripes` `buttons` `overalls` `zip` `pocket` `heart` `sash` |
| `hair` | colour | `black` `dark-brown` `brown` `auburn` `ginger` `blonde` `platinum` `grey` `blue` `pink` `green` `purple` |
| `head` | accessory | `crown` `beanie` `headphones` `wizard-hat` `top-hat` `cap` `party-hat` `antenna` `laurel` `propeller` |
| `eyewear` | accessory | `glasses` `visor` `monocle` `star-glasses` `goggles` `no-eyewear` (no art) |
| `neck` | accessory | `bowtie` `scarf` `tie` `necklace` |
| `chest` | accessory | `flower` `medal` `heart-pin` `star-pin` `chip-pin` |

Every part and accessory is an original SVG in `data/avatars` (one file per item, its anchor rectangle
as the `viewBox`, its colour, rim and first catalogue revision as attributes; `CREDITS.md` says who
made each batch, when and how). An accessory may have no art only as `no-<slot>`. `scripts/avatars/build.mjs` rasterises them with the project's own small SVG
rasteriser into `data/avatars.png` (512x448, grey plus alpha; 64 px cells, and 32 px cells for the
eyes, mouth and face, which are drawn small; 4 px gutters, mipmaps to level 2) and writes the Rust table
(`gource-core/src/avatar/catalogue.rs`), the atlas table (`gource-render/src/avatar_atlas.rs`), the
protocol's `AVATAR_CATALOGUE` (`packages/protocol/src/avatar-catalogue.ts`) and the player's avatar
files (§9). `build.mjs --check` runs in CI and fails on stale output. Accessory positions are bits in
saved batches and part and hair colour positions are indexes within their slot, so every slot only
appends; released ids are never renamed. `data/avatars/README.md`
says how to add one.

`AVATAR_CATALOGUE` has the shape `{ spec, revision, limits, avatar, slots, items, aiDefaults }`:

- `spec` is the newest spec version (2) and `revision` an append-only number that grows when items are
  added (1 now). An item's `since` is the revision that added it; `deprecated` marks one a writer should
  no longer offer (readers still draw it).
- `limits` repeats the spec limits and the supplement's (`entries` 4096, `nameChars` 256).
- `avatar` is the base graphic (`width` 384, `height` 512, `image`, the neutral `colour`).
- `slots` lists `{ id, name, kind, layer }`. `layer` is the drawing order, back to front: base 0,
  body 1, face 2, mouth 3, eyes 4, top 5, head 6, eyewear 7, neck 8, chest 9, AI decoration 10; `hair`
  has none, as it colours `top`.
- `items` lists `{ id, slot, name, kind, since, weight?, colour, image?, anchor? }`: `colour` is the
  item's own colour (`"hair"` for a hairstyle, drawn in the hair colour; `null` for an item that draws
  nothing, such as `none` or `no-eyewear`), `image` its file and `anchor` its rectangle in base pixels.
  `weight` is the item's weight in the default-face pool (§5), for information; 0 when not in the pool. `hides` (slots an item hides while it shows) is reserved; no item uses
  it yet.
- `aiDefaults` lists the default AI decoration a page should draw for the AI state when it composes an
  avatar itself: the AI shades (`ai/shades.png`), in the eyewear slot.

## 4. Look and AI state

- **Tint.** Softened the way Gource softens name colours (60/40 with white, then 0.9;
  `avatar::display_colour`); a selected user is still drawn white. Decorations tinted in the contributor
  colour follow the tint.
- **Parts.** Drawn over the avatar graphic in their catalogue colours, hairstyles in the hair colour.
  They are always drawn, AI or not.
- **Accessories.** Drawn only while the user's work on screen belongs to an AI-credited commit: the
  `ai` attribution selector (an Assist or Agent credit, never a bot account). They fade with that
  credit's envelope, which the simulation carries on the user's view apart from the AI decorations, so
  `hide=decorations`, `ai-style=none` and a style without a matching rule do not hide them. A log
  without AI credits therefore shows no accessories at all; an avatar editor should say so.
- **With the AI decorations.** A contributor's accessory wins its slot: the AI shades (eyewear) and hat
  (head) are not drawn while an accessory of their slot shows, so the two never show through each
  other. `no-eyewear` counts as an eyewear accessory: it removes the shades and draws nothing, and gives
  no glow colour. A slot without an accessory keeps the AI
  decoration, so a contributor without a spec shows the default AI look. The halo floats 0.08 avatar
  heights higher over a head accessory; cape, badge and glow keep their places.
- **Glow.** One soft quad per user in the bloom stream, centred on the avatar, about one avatar width
  in radius at strength 0.35, in the colour of the largest accessory worn. It is never summed: a user
  whose AI decoration glow shows gets that one only. It pulses at 0.75 Hz from the simulation clock, is
  steady with `decor-motion=off` (and in the preview under reduced motion), and follows `hide=bloom` and
  `hide=avatars`.
- **Size.** Faces are small on screen. Below 14 device pixels of avatar height per `ui_scale` unit the
  eyes, mouth and face detail are left out; below 6 every part is. Each fades in over the 4 pixels above
  its threshold rather than popping, so zooming does not flicker. Accessories always draw. This
  replaces a hover card or a strip of large faces, which would need new UI for one feature.
- **Off.** `hide=avatars` turns everything above off, the default faces included; `hide=users` hides
  the users as before.

## 5. Default faces

With `avatar-faces` on, a part slot that a user's spec leaves out takes the name's default part, and a
user without a spec gets a whole default face (no tint, no accessories). The pick depends only on the
name: FNV-1a 64 over its UTF-8 bytes, keyed per slot with the engine's SplitMix keyed hash and a fixed
seed (`avatar.face.v1`), then a weighted draw over the slot's entries in the frozen pool
`data/avatars/default-faces.json` (revision 1). It
is independent of `hash-seed`, the log and the platform. `defaultAvatarParts(name)` in the protocol
gives the same result, and both sides pass the `defaults` vectors, non-ASCII names included.

The pool is frozen: a new part is never added to it, so adding parts changes no default face (a protocol
and an asset test add parts and check every vector). A different pool would need a new revision and a
new hash key, and would change every default face.

The engine's own default is off (C++ Gource draws no faces); the player's is on. The value reaches the
engine like any other option, the built-in styles keep the viewer's choice (`style-presets.ts` excludes
it, like `hide=avatars`), and a recording passes it explicitly: the recording runs with the engine's
copy of the live settings, and its recipe always states `avatar-faces`, `true` or `false`, so a reader
that applies the recipe to either default gets the same faces.

## 6. Engine

- **Reading.** `gource-sources` reads `avatar` in the meta field (`meta.rs`). The first valid spec on
  any line of a commit goes to `CommitSink::avatar` for the commit's user right before the commit
  (`custom.rs`). `EventLog` keeps the log's table and, apart from it, the supplied table of §8; a
  supplied spec wins over the log's for its name (`events.rs`).
- **Batches.** A batch that carries new avatars is wrapped: `"GEB" 5`, the first avatar index, the
  count, entries (user varint, flags: bit 0 a tint follows, bit 1 the five part bytes and the hair byte
  follow; then the accessory bits as a `u32`), then the inner v2 or v3 batch. Version 1 of custom avatars
  wrote `"GEB" 4`, with no parts flag and a one-byte accessory mask; those batches are still read as
  written (`gource-sources/tests/avatar.rs` pins one), but the encoder now writes version 5 for every log with avatars,
  version 1 specs included. Logs without avatars keep their exact v2 or v3 bytes. Supplied specs are
  not in batches: they belong to the run, not the log.
- **Simulation.** Users take their spec when they are created, so seeks and restarts keep it; a spec
  that arrives later (streaming, or supplied) is applied on the next update (`resolve_avatars`).
  `SimStatus::avatar_users` counts users on screen drawn with a custom avatar. The view hash covers the
  parts, the hair colour, the accessories and the AI envelope.
- **Drawing.** The avatar block follows the user block in one draw command: per user its parts back to
  front, then its accessories. Budget: at most 5 part quads and 4 accessory quads per user, plus one glow
  quad in the bloom stream (`gource-render/src/avatar/tests.rs` pins it). The atlas is uploaded as grey
  plus alpha and multiplied by each quad's colour.
- **Status.** The engine status reports `avatars` (specs in the log) and `avatar_users`.
- **CLI.** `gource-rs convert` keeps each user's first valid spec when it writes a custom log without a
  config, on the first line of that user's next commit that is not a PR event line.

## 7. Off switch and recording

`hide=avatars` (alias option `hide-avatars`) is a live option. The player's panel shows it as **Custom
avatars** among the hide switches, a link keeps it as `o.hide=avatars`, and the recording dialog offers
it. A recording forks the engine with a clone of its event log (supplied specs included) and the same
settings, so it draws the same avatars.

## 8. Avatar data beside a log

A page that hands the player a log may send the avatars separately, so a log can play before they are
ready and the same log can be shown with different avatars. The messages, limits and receiver rules are
in [player-handoff.md](player-handoff.md), "Supplemental avatar data". In short: the player announces
`features: ['avatars']`; the sender declares `avatars-pending` during the handoff and sends one
`avatars` list of `[name, spec]` pairs (or an empty list). The player waits for it up to 4 s, offering
**Start without avatars** after 1 s in a slot reserved under the bar; data that arrives after playback
started is ignored. A view that starts with `hide=avatars` neither waits nor fetches. Each spec is applied to that author name before the first frame
(`GourceApp.set_avatar`), read by the same parser as a log's spec, and wins over the log's spec for that
name. Without a declaration nothing changes.

A log opened by link can carry the same list: the link's `avatars=<URL>` names a JSON document,
`{"avatars": [[name, spec], ...]}`, which the player fetches beside the log under the log's own source rules, and
waits for in the same way. Shared and reloaded links keep it. The details are in
[player-handoff.md](player-handoff.md), "Supplemental avatar data", "By link".

The engine has no randomness of its own here: what each author wears is whatever the page or the link's data
gives it. A run without either (a local file, `npx gource-online`, a link without `avatars`) shows log specs
and default faces only.

## 9. Avatar files and the preview

### Static render

The player's build serves the avatar art as files, so a page can draw avatars without an iframe and
without bundling the art (which stays under the engine's licence):

- `avatars/catalogue.json`: `AVATAR_CATALOGUE` as JSON, byte for byte;
- `avatars/base.png`: the base graphic, half scale (192x256), grey plus alpha;
- `avatars/parts/<slot>/<id>.png`: each part and accessory as a grey-plus-alpha mask at half scale,
  sized to its anchor;
- `avatars/ai/shades.png`: the default AI shades.

78 files, 114,811 bytes. To compose an avatar, stack the base and each part at its `anchor` (scaled
from base pixels to the drawn size) in `layer` order, and colour each mask with CSS `mask-image` over a
`background-color`: the tint's display colour for the base, the item's `colour`, or the hair colour for
a hairstyle. Show accessories and `aiDefaults` only for the AI state, with the same precedence as §4.

`/avatars/*` is served with `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy:
cross-origin`, so a page on another origin may fetch and draw them; every other file keeps the player's
`same-origin` policy (`apps/player/src/headers.ts`). The files are the same for every page, so they
carry nothing about anyone.

### Preview

`?avatar-preview` opens the player's preview mode: one spec drawn by the real engine, as it shows
always (`base`), during AI-assisted work (`ai`), or both side by side. Its input is in the fragment
(`#spec=...&name=...&view=...&background=...`) and in `avatar-preview` messages from an allowed sender;
it answers with the applied canonical spec and the dropped ids. It runs no handoff, sends no `ready` and
no playback events and has no handoff timeout. See [player-handoff.md](player-handoff.md), "Avatar
preview".

## 10. Trust and writing specs

A spec is decoration, not proof of identity. Anyone who can write a log line can write a spec for any
name, and the engine draws every valid one. A page that shows a look as a person's own must:

1. **Strip every spec from the log.** Once the log is final, after the last actor renaming or
   composition, remove every `avatar` pair with `stripAvatarPairs(log)`. It matches the key exactly, on
   every line that has a meta field (PR event lines, pairs past the eighth and fields over 512 bytes
   included), and never looks at the value: the engine percent-decodes and trims a value, so
   `avatar=%20v%3A1%2Cacc%3Aglasses` is a spec.
2. **Then add only specs it verified**, either in the log with `logLineWithAvatar(line, spec)` or,
   preferably, beside it (§8), keyed by the name the final log writes. Specs beside the log keep the log
   the same whatever avatars are shown.
3. **Never on a pseudonymous label**, and only for a name whose every commit resolves to the same
   verified account (a repository's `.mailmap` can map a name onto someone else).

Build each spec with `validateAvatarSpec` / `formatAvatarSpec` and keep the canonical text. Which parts
a contributor may wear is decided before the spec is written; the engine draws any valid spec. A log
without specs is unchanged byte for byte.

## 11. Size

The release `gource_web_bg.wasm` is 2,687,053 bytes, 568,602 with `gzip -9` (441,442 with Brotli 11).
Over `web-mvp` `2c82cd7` (version 1) that is +357,100 bytes raw (348.7 KiB, within F1's 400 KiB raw
share) and +34,297 bytes gzip (+33.5 KiB), mostly the 512x384 grey-plus-alpha atlas (393,216 bytes
raw, 43,548 gzip): 64 px cells for hairstyles and accessories, 32 px cells for the eyes, mouth, face
and body details. Together with what came before, the module is +243.7 KiB gzip over the 8a3ecec base,
past the cumulative +210 KiB budget; `docs/web-mvp/PERFORMANCE.md` ("Download size") has the numbers
and the options. The player's avatar files (§9) are fetched only by pages that draw avatars themselves.

## 12. Tests

- Protocol: `test/avatar.test.ts` (the shared vectors, default faces, the catalogue's shape, the length
  bound, the line helper, strict writers, stripping, the display colour) and `test/player.test.ts`
  (features, avatar data limits, data with the log or after it, none, out of order, no declaration; the
  preview messages).
- Rust: `gource-core` (`avatar/tests.rs`, `sim/avatar_tests.rs`: supplied specs win and survive a
  restart, the event log, options), `gource-sources/tests/avatar.rs` (vectors, default faces against the
  protocol's vectors, stripped logs, meta fields, batches and the cap, the writers), `gource-render`
  (`avatar/tests.rs`: drawing order and colours, AI fade, one glow and its precedence, reduced motion,
  hide switches, the atlas table, the size rule, the quad budget; `deco/tests.rs`), `gource-web`
  (status, batches, the preview, `tests/record.rs`).
- Assets: `scripts/avatar-assets.test.mjs` (`build.mjs --check`).
- Player: `tests/unit/headers.test.ts` (the avatar headers and files), `tests/player.spec.ts` (avatar
  data with the log, after it, never, late, bad, by link and on a retry; the avatar files and the
  preview's fragment and updates), `tests/player-real.spec.ts` (the real engine draws
  `samples/avatars.log`'s avatars, the switch removes them and equals the stripped log pixel for pixel;
  avatar data beside the log and by link reaches the engine by author name; `no-eyewear` removes the AI
  shades and draws nothing in their place), `tests/release-build.spec.ts` (the
  files in a release build), `tests/viewer-controls.spec.ts` (the switch, the option and the link).
