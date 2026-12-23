// SPDX-License-Identifier: GPL-3.0-or-later

//! Background images (port, viewer#232).
//!
//! The host gives the frame builder a list of images it has uploaded to the
//! backend, each under a key: the empty key is the whole view's image, any
//! other key a `repo-areas` cell's directory name (`owner:repo`). The whole
//! view's image is drawn first in screen space, covering the drawable as
//! CSS `background-size: cover` does (Gource's `--background-image` is
//! drawn at its own size instead; a browser window has no fixed size). Each
//! area's image then covers its cell in world space, so it moves and zooms
//! with the tree. Both come before the edges, at full opacity.

use glam::{Vec2, Vec4};

use crate::emit::{push_command, quad};
use crate::{Blend, DrawCommand, Frame, Program, Space, Stream, TextureId};

/// Most images at once: the whole view's and one per area for this many areas.
pub const MAX_BACKGROUND_AREAS: usize = 32;
pub const MAX_BACKGROUNDS: usize = MAX_BACKGROUND_AREAS + 1;

/// One uploaded image: its key, its size in pixels and the backend texture
/// slot it is in ([`TextureId::Background`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackgroundImage {
    pub key: String,
    pub width: u32,
    pub height: u32,
    pub slot: u8,
}

/// Texcoords that show `image` (width × height pixels) over a rectangle
/// of `rect` size without distortion, cropping the longer side equally.
pub fn cover_texcoords(image: Vec2, rect: Vec2) -> [f32; 4] {
    if image.x <= 0.0 || image.y <= 0.0 || rect.x <= 0.0 || rect.y <= 0.0 {
        return [0.0, 0.0, 1.0, 1.0];
    }
    let (ia, ra) = (image.x / image.y, rect.x / rect.y);
    if ia > ra {
        let u = (1.0 - ra / ia) * 0.5;
        [u, 0.0, 1.0 - u, 1.0]
    } else {
        let v = (1.0 - ia / ra) * 0.5;
        [0.0, v, 1.0, 1.0 - v]
    }
}

fn image_command(first: usize, space: Space, slot: u8) -> DrawCommand {
    DrawCommand {
        stream: Stream::Quads,
        first_quad: (first / 4) as u32,
        quad_count: 1,
        program: Program::Textured,
        space,
        offset: [0.0, 0.0],
        texture: TextureId::Background(slot),
        blend: Blend::Alpha,
    }
}

/// Emit the background images for `view` into `frame` (quads and
/// commands), before anything else of the scene.
pub(crate) fn emit(
    images: &[BackgroundImage],
    view: &gource_core::view::SceneView,
    frame: &mut Frame,
) {
    if images.is_empty() {
        return;
    }
    let size = |b: &BackgroundImage| Vec2::new(b.width as f32, b.height as f32);
    if let Some(b) = images.iter().find(|b| b.key.is_empty()) {
        let first = frame.quads.len();
        let vp = view.viewport;
        quad(
            &mut frame.quads,
            Vec2::ZERO,
            vp,
            Vec4::ONE,
            cover_texcoords(size(b), vp),
        );
        push_command(
            &mut frame.commands,
            image_command(first, Space::Screen, b.slot),
        );
    }
    for area in &view.areas {
        let name = view.str(area.name);
        if name.is_empty() {
            continue;
        }
        let Some(b) = images.iter().find(|b| b.key == name) else {
            continue;
        };
        let dims = area.max - area.min;
        if !(dims.x > 0.0 && dims.y > 0.0) {
            continue;
        }
        let first = frame.quads.len();
        quad(
            &mut frame.quads,
            area.min,
            dims,
            Vec4::ONE,
            cover_texcoords(size(b), dims),
        );
        push_command(
            &mut frame.commands,
            image_command(first, Space::World, b.slot),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gource_core::view::{AreaView, SceneView};

    #[test]
    fn cover_crops_the_longer_side_equally() {
        assert_eq!(
            cover_texcoords(Vec2::new(200.0, 100.0), Vec2::new(100.0, 100.0)),
            [0.25, 0.0, 0.75, 1.0]
        );
        assert_eq!(
            cover_texcoords(Vec2::new(100.0, 200.0), Vec2::new(100.0, 100.0)),
            [0.0, 0.25, 1.0, 0.75]
        );
        assert_eq!(
            cover_texcoords(Vec2::new(160.0, 90.0), Vec2::new(1600.0, 900.0)),
            [0.0, 0.0, 1.0, 1.0]
        );
        assert_eq!(cover_texcoords(Vec2::ZERO, Vec2::ONE), [0.0, 0.0, 1.0, 1.0]);
    }

    fn image(key: &str, slot: u8) -> BackgroundImage {
        BackgroundImage {
            key: key.into(),
            width: 64,
            height: 32,
            slot,
        }
    }

    #[test]
    fn whole_view_first_then_each_area_with_an_image() {
        let mut view = SceneView {
            viewport: Vec2::new(640.0, 360.0),
            ..SceneView::default()
        };
        for (name, x) in [("o:a", 0.0), ("o:b", 300.0), ("", -300.0)] {
            let name = view.push_text(name);
            view.areas.push(AreaView {
                name,
                min: Vec2::new(x, 0.0),
                max: Vec2::new(x + 200.0, 100.0),
            });
        }
        let mut frame = Frame::default();
        emit(
            &[image("o:b", 2), image("", 0), image("o:missing", 5)],
            &view,
            &mut frame,
        );
        let slots: Vec<(TextureId, Space)> = frame
            .commands
            .iter()
            .map(|c| (c.texture, c.space))
            .collect();
        assert_eq!(
            slots,
            [
                (TextureId::Background(0), Space::Screen),
                (TextureId::Background(2), Space::World)
            ]
        );
        assert_eq!(frame.quads.len(), 8);
        assert_eq!(frame.quads[2].pos, [640.0, 360.0]);
        assert_eq!(frame.quads[4].pos, [300.0, 0.0]);
        assert_eq!(frame.quads[6].pos, [500.0, 100.0]);
    }

    #[test]
    fn nothing_without_images() {
        let mut frame = Frame::default();
        emit(&[], &SceneView::default(), &mut frame);
        assert!(frame.quads.is_empty() && frame.commands.is_empty());
    }
}
