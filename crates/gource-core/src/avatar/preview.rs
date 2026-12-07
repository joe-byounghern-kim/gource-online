// SPDX-License-Identifier: GPL-3.0-or-later

//! The avatar preview (viewer#182) of an avatar editor: one contributor's
//! avatar drawn twice on the background, with nothing else. On the left it
//! is drawn as it always shows (tint and parts), and on the right as it
//! shows during AI-assisted work (its accessories at full strength, with
//! their glow). The player draws it for `?avatar-preview#spec=…`
//! (apps/player README; `src/avatar-preview.ts`).

use glam::{Vec2, Vec3};

use super::{AvatarSpec, default_face, display_colour, resolve_parts};
use crate::hash::colour_hash;
use crate::settings::Settings;
use crate::style::SHADES_LENS;
use crate::view::{AvatarView, CameraView, DecoKind, SceneView, UserDecor, UserView};

/// Which avatars the preview draws.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub enum PreviewView {
    /// As it always shows (left) and during AI-assisted work (right).
    #[default]
    Both,
    /// Only as it always shows.
    Base,
    /// Only as it shows during AI-assisted work.
    Ai,
}

impl PreviewView {
    /// `both`, `base` or `ai`.
    pub fn from_name(name: &str) -> Option<PreviewView> {
        match name {
            "both" => Some(PreviewView::Both),
            "base" => Some(PreviewView::Base),
            "ai" => Some(PreviewView::Ai),
            _ => None,
        }
    }
}

/// The two avatars' height, as a share of the view's height.
const HEIGHT: f32 = 0.62;
/// The gap between the two avatars, as a share of one avatar's width.
const GAP: f32 = 0.5;

/// Fill `view` with the preview of `spec` (None: the default look) for the
/// log name `name` at `seconds` into the preview. `view.viewport` and
/// `view.ui_scale` must be set. The name gives the colour without a tint and,
/// with `avatar-faces` on, the default face for the slots the spec leaves
/// out. The settings also give the background, the colour seed
/// (`hash-seed`), `decor-motion` (a steady glow when off) and `hide=avatars`
/// (the default look on both sides). `which` picks one avatar or both; one
/// alone is centred at the same size.
pub fn preview_scene(
    view: &mut SceneView,
    spec: Option<&AvatarSpec>,
    name: &str,
    settings: &Settings,
    seconds: f64,
    which: PreviewView,
) {
    view.clear();
    view.camera = CameraView::default();
    view.background = settings.background_colour;
    let spec = spec.filter(|_| !settings.hide_avatars);
    let face = (settings.avatar_faces && !settings.hide_avatars).then(|| default_face(name));
    let (parts, hair) = resolve_parts(spec, face.as_ref());
    let colour = match spec.and_then(|s| s.tint) {
        Some(tint) => display_colour(tint),
        // `assignUserImage`'s softening of the name colour.
        None => {
            (colour_hash(name.as_bytes(), settings.hash_seed as i32) * 0.6 + Vec3::ONE * 0.4) * 0.9
        }
    };
    // The pulse of the accessory glow: 0.75 cycles a second, as in a run.
    let phase = (seconds * 0.75).rem_euclid(1.0) as f32;
    let base = AvatarView {
        parts: parts.map(|p| p.map_or(0, |i| i + 1)),
        hair,
        accessories: spec.map_or(0, |s| s.accessories),
        ai: 0.0,
        phase,
        motion: if settings.decor_motion { 1.0 } else { 0.0 },
    };
    // The default camera sees 600 world units of height at z = 0.
    let aspect = if view.viewport.y > 0.0 {
        view.viewport.x / view.viewport.y
    } else {
        1.0
    };
    let world = Vec2::new(600.0 * aspect, 600.0);
    let mut height = world.y * HEIGHT;
    // Two avatars and a gap must fit across, with a margin.
    let fit = world.x * 0.9 / ((2.0 + GAP) * 0.75);
    height = height.min(fit);
    let size = Vec2::new(height * 0.75, height);
    let offset = size.x * (1.0 + GAP) * 0.5;
    let avatars: &[(f32, f32)] = match which {
        PreviewView::Both => &[(-offset, 0.0), (offset, 1.0)],
        PreviewView::Base => &[(0.0, 0.0)],
        PreviewView::Ai => &[(0.0, 1.0)],
    };
    // During AI-assisted work an author without an eyewear accessory shows
    // the default AI decoration there: the default style's shades.
    let mut shades = UserDecor {
        mask: DecoKind::Shades.bit(),
        dynamic: DecoKind::Shades.bit(),
        envelope: 1.0,
        scale: 1.0,
        motion: base.motion,
        ..UserDecor::default()
    };
    shades.tint[DecoKind::Shades.index()] = SHADES_LENS;
    for &(x, ai) in avatars {
        view.users.push(UserView {
            pos: Vec2::new(x, 0.0),
            size,
            colour,
            alpha: 1.0,
            avatar: AvatarView { ai, ..base },
            decor: if ai > 0.0 {
                shades
            } else {
                UserDecor::default()
            },
            ..UserView::default()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::avatar::{Accessory, PartSlot};

    fn view() -> SceneView {
        SceneView {
            viewport: Vec2::new(800.0, 400.0),
            ui_scale: 1.0,
            ..SceneView::default()
        }
    }

    #[test]
    fn two_avatars_side_by_side_the_right_one_with_ai() {
        let (spec, _) = AvatarSpec::parse("v:2,tint:3366cc,acc:crown,eyes:wink");
        let mut v = view();
        preview_scene(
            &mut v,
            spec.as_ref(),
            "jane",
            &Settings::default(),
            0.25,
            PreviewView::Both,
        );
        let [a, b] = &v.users[..] else {
            panic!("{:?}", v.users)
        };
        assert!(a.pos.x < 0.0 && b.pos.x > 0.0 && a.pos.y == 0.0);
        assert_eq!((a.avatar.ai, b.avatar.ai), (0.0, 1.0));
        // the default AI decoration on the AI side only (the renderer hides it under an eyewear accessory)
        assert!(!a.decor.has(DecoKind::Shades) && b.decor.has(DecoKind::Shades));
        assert_eq!(a.avatar.accessories, Accessory::named("crown").bit());
        assert_eq!(a.colour, display_colour([0x33, 0x66, 0xcc]));
        // only the spec's part without default faces (the engine default)
        assert_eq!(a.avatar.parts.iter().filter(|&&p| p != 0).count(), 1);
        assert_ne!(a.avatar.parts[PartSlot::Eyes.index()], 0);
        // both fit the view
        assert!(b.pos.x + b.size.x * 0.5 < 600.0 * 2.0 * 0.5);
        assert!(a.size.y <= 600.0 * HEIGHT);
    }

    #[test]
    fn faces_motion_and_hidden_avatars_follow_the_settings() {
        let (spec, _) = AvatarSpec::parse("v:2,acc:crown");
        let faces = Settings {
            avatar_faces: true,
            decor_motion: false,
            ..Settings::default()
        };
        let mut v = view();
        preview_scene(
            &mut v,
            spec.as_ref(),
            "jane",
            &faces,
            0.0,
            PreviewView::Both,
        );
        assert!(v.users[0].avatar.parts.iter().filter(|&&p| p != 0).count() >= 3);
        assert_eq!(v.users[1].avatar.motion, 0.0);
        // the same name, the same face; no spec, the name colour
        let mut w = view();
        preview_scene(&mut w, None, "jane", &faces, 3.0, PreviewView::Both);
        assert_eq!(w.users[0].avatar.parts, v.users[0].avatar.parts);
        assert_eq!(w.users[0].avatar.accessories, 0);
        let hidden = Settings {
            hide_avatars: true,
            ..faces
        };
        preview_scene(
            &mut w,
            spec.as_ref(),
            "jane",
            &hidden,
            0.0,
            PreviewView::Both,
        );
        assert!(w.users.iter().all(|u| u.avatar.is_empty()));
        assert_eq!(w.users.len(), 2);
    }

    #[test]
    fn one_view_alone_is_centred() {
        let (spec, _) = AvatarSpec::parse("v:2,acc:crown");
        for (which, ai) in [(PreviewView::Base, 0.0), (PreviewView::Ai, 1.0)] {
            let mut v = view();
            preview_scene(
                &mut v,
                spec.as_ref(),
                "jane",
                &Settings::default(),
                0.0,
                which,
            );
            assert_eq!(v.users.len(), 1);
            assert_eq!((v.users[0].pos.x, v.users[0].avatar.ai), (0.0, ai));
        }
        assert_eq!(PreviewView::from_name("ai"), Some(PreviewView::Ai));
        assert_eq!(PreviewView::from_name("left"), None);
    }

    #[test]
    fn a_narrow_view_shrinks_the_avatars_to_fit() {
        let mut v = SceneView {
            viewport: Vec2::new(200.0, 400.0),
            ..SceneView::default()
        };
        preview_scene(
            &mut v,
            None,
            "jane",
            &Settings::default(),
            0.0,
            PreviewView::Both,
        );
        let half_width = 600.0 * 0.5 * 0.5;
        assert!(v.users[1].pos.x + v.users[1].size.x * 0.5 <= half_width);
    }
}
