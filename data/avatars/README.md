# Avatar part sources

The SVG files here are the sources of every custom avatar part and accessory (viewer#182,
`docs/features/custom-avatars.md`). `scripts/avatars/build.mjs` turns them into the atlas
`data/avatars.png` and the generated catalogue files. Never edit the generated files by hand.

```sh
node scripts/avatars/build.mjs                 # write the atlas and the catalogue files
node scripts/avatars/build.mjs --check         # CI (scripts/avatar-assets.test.mjs): fail if any is stale
node scripts/avatars/build.mjs --sheet out.png # also write a contact sheet of every part on the avatar
```

## Layout

| Folder | Spec field | Holds |
| --- | --- | --- |
| `top/` | `top` | hairstyles, drawn in the hair colour (`data-colour="hair"`) |
| `eyes/` | `eyes` | eyes |
| `mouth/` | `mouth` | mouths |
| `face/` | `face` | freckles, blush, facial hair and the like |
| `body/` | `body` | a detail on the body: collar, stripes, a pocket |
| `accessories/` | `acc` | accessories, drawn only while the contributor's work is AI-assisted; `data-slot` is `head`, `eyewear`, `neck` or `chest` |
| `hair-colours.json` | `hair` | the hair colour palette |

A file is named `NN-id.svg`. `NN` gives the order in the catalogue and `id` is the id that specs use:
`[a-z][a-z0-9-]*`, at most 24 bytes. The `<title>` is the display name. **Never rename or reorder an
accessory, part or hair colour.** An accessory's position is its bit in saved batches and frozen logs,
and a part's or hair colour's position within its slot is its index in a saved batch (wrapper version
5), so each slot only appends: add new items at the end of their slot. The shared vectors in
`packages/protocol/vectors/avatar-specs.json` pin the order, and a protocol and a Rust test fail when it
changes. Specs name items by id, so never rename a released one either. Default faces
draw from the frozen pool in `default-faces.json`, never from the whole catalogue, so a new part changes
no default face; do not add it to the pool (a different pool needs a new revision and hash key, and
changes every default face). Raise `REVISION` in `scripts/avatars/build.mjs` and give each new item
`data-since` with it.

An accessory without art is allowed only as `no-<slot>` (today `no-eyewear`): it takes its slot, draws
nothing and has no `data-colour`. Its file keeps the slot's usual `viewBox` and holds no shapes.

## Adding a part

1. Copy a file of the same slot and draw your shape. Then run the build and look at the sheet.
2. The `viewBox` is the anchor. It is a rectangle in avatar pixels of `data/user.png` (384 x 512;
   the head's centre is about (188, 155) with radius 108, and the body runs from y 250 to 438). The
   part is drawn over exactly that rectangle of each user's avatar, so draw in those coordinates.
3. Draw in greys only. The engine multiplies the grey by the part's colour (`data-colour`: `rrggbb`,
   or `hair` for hairstyles), so light grey shows the colour and darker greys shade it.
4. Optional root attributes:
   - `data-rim`: a dark outline in avatar pixels. Hair defaults to 4, accessories to 5, and the
     other slots to 0.
   - `data-clip="avatar"`: keep only what lies on the avatar graphic. This is the default for
     `body/`.
   - `data-since`: the catalogue revision that added it (default 1).
   - `data-deprecated="true"`: editors stop offering it; viewers still draw it. Never delete a released item.

The rasteriser (`scripts/avatars/svg.mjs`) is ours and deliberately small. It handles `g`, `path`,
`circle`, `ellipse`, `rect`, `polygon`, `polyline` and `line`; transforms; and fill and stroke
in greys with opacity. Anything else, such as text, images, filters, gradients or dashes, fails the
build instead of drawing differently from what you saw.

## Style

Use flat shapes with soft greys and one or two darker shades. The shapes must read at 20 px: the
avatar is small on screen, so make features bold and simple. Eyes, mouth, face and body details are
rasterised into 24 px of art (32 px atlas cells) and hairstyles and accessories into 56 px, to keep the
atlas small in the wasm module. Every source here was drawn for this
project, so keep it that way. Add a batch to CREDITS.md that says who made the part, when and how (by
hand, by a script, or with an AI model).
