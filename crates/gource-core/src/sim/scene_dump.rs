// SPDX-License-Identifier: GPL-3.0-or-later

//! Binary dump of the drawn directories and files of the current frame, for
//! the GPU budget page of viewer#234 (`scripts/perf/gpu-budget/`). It walks
//! the tree in `extract_tree`'s order (pre-order, children in order) and
//! keeps what that pass draws as file discs: the directories in the frustum
//! (as of the last `extract_view`) and their visible files, each as one
//! plain disc in its own colour. `hide_files`, pull-request disc styling and
//! the merge flash are not applied; edges, bloom, users and labels are left
//! out.
//!
//! Layout, little-endian: `b"GSCN"`, u32 version (1), u32 dirs, u32 files,
//! then per directory `[x, y, radius, r, g, b, a]` f32, then per file
//! `[dir u32][x, y, w, h, r, g, b, alpha f32]` (absolute position, `dir`
//! indexes the directory list), then the camera `[target x, target y,
//! distance]` f32.

use super::Simulation;
use crate::view::SceneView;

impl Simulation {
    /// The dump described in the module documentation, for the frame last
    /// passed to `extract_view`; `view` is that scene view, for its camera.
    pub fn scene_dump(&self, view: &SceneView) -> Vec<u8> {
        let tree = &self.tree;
        let mut dirs: Vec<u8> = Vec::new();
        let mut files: Vec<u8> = Vec::new();
        let (mut ndirs, mut nfiles) = (0u32, 0u32);
        let put = |b: &mut Vec<u8>, v: f32| b.extend_from_slice(&v.to_le_bytes());

        let mut stack = vec![tree.root()];
        while let Some(d) = stack.pop() {
            let node = &tree.dirs[d];
            if node.in_frustum {
                let index = ndirs;
                ndirs += 1;
                for v in [node.pos.x, node.pos.y, node.dir_radius] {
                    put(&mut dirs, v);
                }
                for v in node.col.to_array() {
                    put(&mut dirs, v);
                }
                for &f in &node.files {
                    let file = &tree.files[f];
                    if file.is_hidden() {
                        continue;
                    }
                    nfiles += 1;
                    files.extend_from_slice(&index.to_le_bytes());
                    let pos = file.pawn.pos + node.pos;
                    let colour = file.colour();
                    for v in [pos.x, pos.y, file.pawn.dims.x, file.pawn.dims.y] {
                        put(&mut files, v);
                    }
                    for v in [colour.x, colour.y, colour.z, file.alpha()] {
                        put(&mut files, v);
                    }
                }
            }
            for &child in node.children.iter().rev() {
                stack.push(child);
            }
        }

        let mut out = Vec::with_capacity(16 + dirs.len() + files.len() + 12);
        out.extend_from_slice(b"GSCN");
        for v in [1u32, ndirs, nfiles] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&dirs);
        out.extend_from_slice(&files);
        let camera = &view.camera;
        for v in [
            camera.target.x,
            camera.target.y,
            (camera.target.z - camera.pos.z).abs(),
        ] {
            put(&mut out, v);
        }
        out
    }
}
