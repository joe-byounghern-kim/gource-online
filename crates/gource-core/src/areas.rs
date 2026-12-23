// SPDX-License-Identifier: GPL-3.0-or-later

//! Port-only `repo-areas` (viewer#232): one area per top-level directory.
//!
//! A multi-repository log puts each repository in one top-level directory
//! (`/<owner>:<repo>/`, viewer#86). With the option on, each top-level
//! directory is laid out as its own Gource tree:
//!
//! - its node (the *area root*) takes no layout force and does not move by
//!   itself, as Gource's root does;
//! - its children spread around it as the root's children do (no push along
//!   the edge from the global root);
//! - its nodes push only nodes of the same area apart;
//! - the area roots sit on a grid ([`grid_columns`], [`place_cells`]) whose
//!   cells are as large as each area's extent plus a margin, so areas never
//!   overlap however uneven they are. Areas keep the order in which they
//!   first appeared. When a cell moves (another area grew, or a new one
//!   arrived) the whole area slides with it, at [`AREA_RATE`] per second.
//!
//! An area is named by its top-level directory, the first segment of its
//! path (`o:a` for `/o:a/src/`), never by a tree node: Gource's root is the
//! longest prefix of every path seen so far, and its nodes are path
//! compressed, so the node that holds a repository changes as files arrive.
//!
//! - While the root is `/`, each child of the root is an area, named by its
//!   first segment, and files in the root itself (a single repository's
//!   top-level files) form one more area, named `""`. The grid is placed so
//!   that the root, which never moves, sits at its cell's centre.
//! - While the root is deeper than `/` (every path seen so far shares a
//!   top-level directory), the whole tree is one area around the root, and
//!   it is Gource's own tree: root edges and all.
//!
//! Nothing here runs with the option off, so Gource's layout, the golden
//! scenarios and the view hashes are unchanged.

use std::collections::BTreeMap;

use glam::Vec2;

use crate::bounds::Bounds2D;
use crate::dirnode::DirId;
use crate::tree::DirTree;
use crate::vectors::cpp_min;

/// Space kept free around an area's extent, in world units on each side
/// (room for its contributors, who keep about 50 units from their files,
/// and its labels).
pub(crate) const AREA_MARGIN: f32 = 80.0;
/// How fast an area slides toward its cell, per second (as a fraction of
/// the remaining distance, like the camera's lerp).
pub(crate) const AREA_RATE: f32 = 2.0;
/// The grid's preferred width-to-height ratio for square cells, 16:9 (a
/// video frame's, so a recording uses its width), as a fraction.
const GRID_ASPECT: (usize, usize) = (16, 9);

/// One area in the current layout.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct AreaSlot {
    /// The area root, or the tree root for the root's own files (or for the
    /// whole tree while the root is deeper than `/`).
    pub(crate) dir: DirId,
    /// Its name's index in [`Areas::order`].
    key: usize,
    /// Its extent relative to its position (visible file rings).
    pub(crate) extent: Bounds2D,
    /// Its cell's size and the cell's centre in world units.
    pub(crate) cell: Vec2,
    pub(crate) centre: Vec2,
}

/// The layout state kept between frames.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Areas {
    /// Area names (top-level directory names, `""` for the root's own
    /// files) in order of first appearance. Kept until the tree is reset, so
    /// an area that empties and comes back takes its old place.
    pub(crate) order: AreaOrder,
    pub(crate) slots: Vec<AreaSlot>,
    scratch_present: Vec<(usize, DirId)>,
    scratch_ids: Vec<DirId>,
    scratch_extents: Vec<Bounds2D>,
    scratch_sizes: Vec<Vec2>,
    scratch_centres: Vec<Vec2>,
}

/// The area `abspath` belongs to: its first segment (`""` for `/`).
pub(crate) fn area_name(abspath: &str) -> &str {
    abspath
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
}

/// The area a file belongs to: its top-level directory, or `""` for a file
/// in the root itself.
pub(crate) fn file_area_name(path: &str) -> &str {
    let path = path.trim_start_matches('/');
    path.find('/').map_or("", |i| &path[..i])
}

/// Area names in order of first appearance. Playback notes the areas of
/// each commit it processes and a seek or a recording's preparation notes
/// those of every commit before its cursor, by the one rule of
/// `Simulation::area_change`, so playing to a moment and seeking to it give
/// the same order (a file that later goes away still counts).
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct AreaOrder {
    names: Vec<String>,
    index: BTreeMap<String, usize>,
}

impl AreaOrder {
    /// `name`'s place, appended on first sight.
    pub(crate) fn index(&mut self, name: &str) -> usize {
        if let Some(&i) = self.index.get(name) {
            return i;
        }
        self.names.push(name.to_string());
        self.index.insert(name.to_string(), self.names.len() - 1);
        self.names.len() - 1
    }

    /// A change at `path` brings its area; true when it is a new one.
    pub(crate) fn note(&mut self, path: &str) -> bool {
        let before = self.names.len();
        self.index(file_area_name(path));
        self.names.len() > before
    }

    /// The last area noted.
    pub(crate) fn last(&self) -> Option<&str> {
        self.names.last().map(String::as_str)
    }

    fn clear(&mut self) {
        self.names.clear();
        self.index.clear();
    }
}

impl AreaSlot {
    /// The rectangle shown for the area (its background image, its name):
    /// the cell less a quarter of the margin on each side, so neighbouring
    /// areas keep a gap. Min and max corners.
    pub(crate) fn rect(&self) -> (Vec2, Vec2) {
        let half = (self.cell * 0.5 - Vec2::splat(AREA_MARGIN * 0.25)).max(Vec2::ZERO);
        (self.centre - half, self.centre + half)
    }
}

impl Areas {
    pub(crate) fn clear(&mut self) {
        self.order.clear();
        self.slots.clear();
    }

    /// The slot of area root `d`, if it has one this frame.
    pub(crate) fn slot_of(&self, d: DirId) -> Option<&AreaSlot> {
        self.slots.iter().find(|slot| slot.dir == d)
    }

    /// `slot`'s area name.
    pub(crate) fn name(&self, slot: &AreaSlot) -> &str {
        &self.order.names[slot.key]
    }

    /// Take the order a prefix scan found (a seek or a recording's
    /// preparation lands on the same grid whatever was played before).
    /// Areas it does not know keep their relative order after it.
    pub(crate) fn replace_order(&mut self, scanned: AreaOrder) {
        let mut order = scanned;
        for name in &self.order.names {
            order.index(name);
        }
        for slot in &mut self.slots {
            slot.key = order.index(&self.order.names[slot.key]);
        }
        self.order = order;
    }

    /// Every area's rectangle together: what the overview camera frames, so
    /// no cell is cut at the screen's edge. `None` without areas.
    pub(crate) fn bounds(&self) -> Option<Bounds2D> {
        let mut bounds = Bounds2D::default();
        for slot in &self.slots {
            let (min, max) = slot.rect();
            bounds.update(min);
            bounds.update(max);
        }
        (!bounds.first).then_some(bounds)
    }
}

/// Columns of the grid for `n` areas: the fewest that make a grid of
/// square cells at least as wide as [`GRID_ASPECT`] (`ceil(sqrt(n × 16/9))`,
/// in integers), then as few as fill the same number of rows (four areas
/// are 2 × 2, not 3 + 1).
pub(crate) fn grid_columns(n: usize) -> usize {
    if n <= 1 {
        return n;
    }
    let (w, h) = GRID_ASPECT;
    let mut cols = 1;
    while cols * cols * h < n * w {
        cols += 1;
    }
    let mut cols = cols.min(n);
    let rows = n.div_ceil(cols);
    while cols > 1 && n.div_ceil(cols - 1) == rows {
        cols -= 1;
    }
    cols
}

/// Cell centres for cells of `sizes` in row-major order on a grid of
/// `cols` columns: each column as wide as its widest cell, each row as tall
/// as its tallest, the whole grid centred on the origin (y grows downward,
/// as on screen).
pub(crate) fn place_cells(sizes: &[Vec2], cols: usize, out: &mut Vec<Vec2>) {
    out.clear();
    if sizes.is_empty() || cols == 0 {
        return;
    }
    let rows = sizes.len().div_ceil(cols);
    let mut widths = vec![0.0f32; cols];
    let mut heights = vec![0.0f32; rows];
    for (i, s) in sizes.iter().enumerate() {
        widths[i % cols] = widths[i % cols].max(s.x);
        heights[i / cols] = heights[i / cols].max(s.y);
    }
    let total = Vec2::new(widths.iter().sum(), heights.iter().sum());
    for i in 0..sizes.len() {
        let (c, r) = (i % cols, i / cols);
        let x = widths[..c].iter().sum::<f32>() + widths[c] * 0.5;
        let y = heights[..r].iter().sum::<f32>() + heights[r] * 0.5;
        out.push(Vec2::new(x, y) - total * 0.5);
    }
}

impl DirTree {
    /// Whether the areas are the root's children: areas are on and the root
    /// is `/`. With a deeper root the tree is one area and Gource's own.
    pub(crate) fn areas_split(&self) -> bool {
        self.areas_on && self.dirs[self.root].abspath == "/"
    }

    /// Whether `d` is an area root (a child of the root `/`) while areas
    /// are on.
    pub(crate) fn is_area_root(&self, d: DirId) -> bool {
        self.areas_split() && self.dirs[d].parent == Some(self.root)
    }

    /// Place every area in its cell, sliding each toward it by `dt`. Runs
    /// after [`DirTree::number_tree`], which records each node's area.
    pub(crate) fn layout_areas(&mut self, dt: f32) {
        if !self.areas_on {
            self.areas.slots.clear();
            return;
        }
        let root = self.root;
        let split = self.areas_split();

        // the current areas, in order of first appearance
        let mut present = std::mem::take(&mut self.areas.scratch_present);
        present.clear();
        if !split {
            // one area, while anything in it shows
            if self.is_visible(root) {
                let name = area_name(&self.dirs[root].abspath);
                present.push((self.areas.order.index(name), root));
            }
        } else {
            if self.root_has_visible_files() {
                present.push((self.areas.order.index(""), root));
            }
            for i in 0..self.dirs[root].children.len() {
                let c = self.dirs[root].children[i];
                if !self.is_visible(c) {
                    continue;
                }
                let name = area_name(&self.dirs[c].abspath);
                present.push((self.areas.order.index(name), c));
            }
        }
        present.sort_by_key(|&(order, _)| order);

        // each area's extent relative to its position: the rings of its
        // visible nodes (the root's own ring only, for the root's files)
        let mut extents = std::mem::take(&mut self.areas.scratch_extents);
        extents.clear();
        extents.resize(present.len(), Bounds2D::default());
        let mut ids = std::mem::take(&mut self.areas.scratch_ids);
        ids.clear();
        ids.extend(self.dir_map.values().copied());
        for &d in &ids {
            if !self.dirs.contains(d) || !self.is_visible(d) {
                continue;
            }
            let area = if d == root || !split {
                root
            } else {
                self.dirs[d].area.unwrap_or(root)
            };
            let Some(i) = present.iter().position(|&(_, a)| a == area) else {
                continue;
            };
            let origin = self.dirs[area].pos;
            let node = &self.dirs[d];
            let r = Vec2::splat(node.parent_radius.max(1.0));
            extents[i].update(node.pos - origin - r);
            extents[i].update(node.pos - origin + r);
        }

        self.areas.scratch_ids = ids;

        // the grid
        let mut sizes = std::mem::take(&mut self.areas.scratch_sizes);
        let mut centres = std::mem::take(&mut self.areas.scratch_centres);
        sizes.clear();
        for e in &extents {
            let e = if e.first {
                Bounds2D::new(Vec2::ZERO, Vec2::ZERO)
            } else {
                *e
            };
            sizes.push(Vec2::new(e.width(), e.height()) + Vec2::splat(2.0 * AREA_MARGIN));
        }
        place_cells(&sizes, grid_columns(sizes.len()), &mut centres);

        // the root never moves: its cell's centre is the root, or the grid's
        let root_pos = self.dirs[root].pos;
        let shift = match present.iter().position(|&(_, d)| d == root) {
            Some(i) => {
                let e = &extents[i];
                let mid = if e.first { Vec2::ZERO } else { e.centre() };
                root_pos + mid - centres[i]
            }
            None => root_pos,
        };

        let step = cpp_min(1.0, dt * AREA_RATE);
        self.areas.slots.clear();
        for (i, &(key, d)) in present.iter().enumerate() {
            let e = extents[i];
            let mid = if e.first { Vec2::ZERO } else { e.centre() };
            let centre = centres[i] + shift;
            if d != root {
                let target = centre - mid;
                let pos = self.dirs[d].pos;
                let next = if self.dirs[d].position_initialized {
                    pos + (target - pos) * step
                } else {
                    self.dirs[d].position_initialized = true;
                    target
                };
                self.translate_area(d, next - pos);
            }
            let pos = self.dirs[d].pos;
            self.areas.slots.push(AreaSlot {
                dir: d,
                key,
                extent: e,
                cell: sizes[i],
                centre: pos + mid,
            });
        }
        self.areas.scratch_present = present;
        self.areas.scratch_extents = extents;
        self.areas.scratch_sizes = sizes;
        self.areas.scratch_centres = centres;
    }

    fn root_has_visible_files(&self) -> bool {
        let root = &self.dirs[self.root];
        root.files.iter().any(|&f| !self.files[f].is_hidden())
    }

    /// Move an area root and every node under it by `delta` (file
    /// positions are relative to their node, so they follow).
    fn translate_area(&mut self, area: DirId, delta: Vec2) {
        if delta == Vec2::ZERO {
            return;
        }
        let mut stack = vec![area];
        while let Some(d) = stack.pop() {
            let node = &mut self.dirs[d];
            node.pos += delta;
            node.spos += delta;
            stack.extend(node.children.iter().copied());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_prefer_wide_grids_without_ragged_rows() {
        let cols: Vec<usize> = (0..=9).map(grid_columns).collect();
        assert_eq!(cols, [0, 1, 2, 3, 2, 3, 3, 4, 4, 3]);
    }

    #[test]
    fn cells_take_their_column_width_and_row_height() {
        let sizes = [
            Vec2::new(100.0, 50.0),
            Vec2::new(300.0, 80.0),
            Vec2::new(60.0, 200.0),
        ];
        let mut out = Vec::new();
        place_cells(&sizes, 2, &mut out);
        // columns 100 and 300 wide, rows 80 and 200 tall: 400 × 280
        assert_eq!(out[0], Vec2::new(50.0, 40.0) - Vec2::new(200.0, 140.0));
        assert_eq!(out[1], Vec2::new(250.0, 40.0) - Vec2::new(200.0, 140.0));
        assert_eq!(out[2], Vec2::new(50.0, 180.0) - Vec2::new(200.0, 140.0));
    }
}
