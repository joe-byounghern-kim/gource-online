<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Repository areas and background images (viewer#232)

A result that holds several repositories puts each in its own top-level directory (`/<owner>:<repo>/`). In Gource's layout they share one force-directed tree, so a large
repository spreads over a small one. Two additions, both off unless asked for:

## `repo-areas` (engine option)

`repo-areas=true` gives every top-level directory its own cell of a grid.

- **Names.** An area is named by its top-level directory (`owner:repo` for `/owner:repo/src/...`), not by a tree
  node: Gource's root is the common prefix of every path seen so far and its nodes are path-compressed, so the
  node that holds a repository changes as files arrive. While every path seen shares one top-level directory (a
  single repository, or the first one before the next arrives), the whole tree is that one area, drawn as Gource
  draws it, root edges included. The panel's cell images use the same names.

- **Cells.** A cell is sized to its repository's tree (its extent plus a margin), so a small project keeps a small
  cell beside a large one instead of being covered by it. A cell takes its new size at once but slides to its new
  place, so while the grid is settling (a repository arrives or grows sharply) neighbouring cells can overlap for a
  few seconds before they stand apart. Columns and rows take their widest and tallest cell. The grid is
  about 16:9 and never leaves a ragged last row for fewer columns. Files directly under the root, if any, form an
  area of their own around the root. Cells are in the order the repositories first appear in the log: the commit with a
  repository's first change that playback handles (any change of a commit it shows, a deletion included, or any
  pull-request row unless pull requests are hidden), even if that file is gone later, and counting the commits
  before a start date or start position. So the grid stays stable while
  it plays, and playing to a moment, seeking to it and recording from it give the same grid. A
  cell slides to its new place when the grid grows.
- **Inside a cell** the tree is Gource's own: the same forces, file rings, colours, users and beams. Directories of
  different repositories do not push each other. The root and its edges and bloom are not drawn; each
  repository's name sits in its cell's top-left corner.
- **Camera.** Overview frames every cell whole, not only the trees in them, on a portrait screen as on a landscape one
  (Gource's own framing, used whenever areas are off, fits a wide box by its height on a portrait screen). Gource's
  farthest camera distance (10000) still limits it: a grid much wider than that (about 8000 units on a phone held
  upright) is cut at the sides. Auto-rotation is off while areas are on (a rotated grid reads badly), and
  focusing a project frames its cell's tree as before.
- **Recording.** A recording that starts mid-history prepares the same cells as a seek.
- **Off** (the default) the layout, the C++ golden scenes and the view hash are unchanged. Turning it off during
  playback hands the tree back to Gource's forces; seeking and restarting keep it.
- It is an ordinary option: links carry it as `o.repo-areas=true`, saved results and recordings keep it
  (`SNAPSHOT_OPTION_KEYS`), and players without it ignore it with a console warning.

## Background images (player)

The panel's **Background images** section takes one image behind the whole view and, with `repo-areas` on, one per
cell (a row per repository on screen). The cell image covers the cell and moves and zooms with it; the whole-view
image covers the screen.

- **Files.** PNG, JPEG or WebP, recognised by their bytes, at most 8 MiB and 40 megapixels; anything larger is
  scaled down to 2048 px on its longest side. The engine draws at most 32 cell images.
- **Privacy.** An image chosen in the panel stays in that browser tab's memory. It is never uploaded, never put in a
  link, a saved result or a recording's recipe. A recording started while images are shown draws them.
- **Choosing again.** Of two images chosen in a row for one row, the later one stays; Remove while a replacement is
  still decoding keeps both away; a choice that fails leaves the image shown before it, with a note.
- **Not in links.** No link, saved result or handoff names a background image: the player refuses a link with a
  `bg` key, and a handoff by postMessage carries none. Images that travel with a shared history are a separate,
  later design.
