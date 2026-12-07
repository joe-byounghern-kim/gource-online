# Credits: avatar parts

Every part, accessory and hair colour in this folder was made for Gource Online. The sources are
the SVG files and `hair-colours.json` here, and `data/avatars.png` is generated from them. None of
them is traced from, or based on, a game, a brand, a mascot or another project's art.

Licence: GPL-3.0-or-later, like the rest of this repository. The catalogue metadata (ids, slots,
display names and colours) is also published under the MIT licence in
`@gource-online/protocol` (`src/avatar-catalogue.ts`), so that other tools can name parts.

## Provenance

Each batch below says who made it, when and how. No image-generating model was used: every part is
SVG geometry written as code (by a language model, as the table says).

| Batch | Files | Made by | Date | Method |
| --- | --- | --- | --- | --- |
| 1 | `top/00`–`12`, `eyes/00`–`09`, `mouth/00`–`09`, `face/00`–`09`, `body/00`–`10`, `accessories/00`–`23`, `hair-colours.json` | An AI coding agent (Anthropic's Claude) working in this repository at the maintainer's request | 2026-12-05 | The agent wrote a Node.js script that computes the shapes (circles, arcs and paths around the head's centre) and writes each SVG file. The script was an authoring aid and is not kept: the SVG files it wrote are the sources, committed as it wrote them, and are edited as files from now on. On 2026-12-06 the `data-weight` attributes and the hair colours' weights were removed (the default faces now come from `default-faces.json`); no shape changed. |
| 2 | `accessories/24-no-eyewear.svg` | The same AI coding agent | 2026-12-06 | Written by hand. It holds no shapes: only the slot and the box the eyewear slot uses. |
| 3 | `default-faces.json` | The same AI coding agent | 2026-12-06 | Written by hand from the batch 1 weights, to freeze the default-face pool (revision 1). |

If you add a part, it must be your own work or CC0. Add a batch above that says who made it, when
and how (by hand, by a script, or with an AI model, and which), and add a line below for anything
that is not original to this project:

| Part | Source | Licence |
| --- | --- | --- |
| (none) | | |
