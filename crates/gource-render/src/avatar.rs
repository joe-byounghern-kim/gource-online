// SPDX-License-Identifier: GPL-3.0-or-later

//! Avatars (viewer#182): the parts and accessories drawn over each user's
//! graphic from the avatar atlas, and the glow of the accessories in the
//! bloom stream.
//!
//! The avatar block follows the user block in `frame.quads`, in
//! `view.users` order, and is one draw command with the avatar atlas: per
//! user, its parts back to front ([`PartSlot::DRAW`]), then its accessories
//! in canonical order. Parts are drawn at the user's alpha; accessories at
//! the user's alpha times the AI envelope ([`AvatarView::ai`]), so they come
//! and go with the user's AI-assisted work. Each part and accessory is drawn
//! over the rectangle of its cell ([`AvatarCell::rect`], fractions of the
//! avatar quad), so the source's view box lands where its author drew it on
//! `data/user.png`.
//!
//! Small avatars draw less, so a zoomed-out scene stays clean: below
//! [`FACE_MIN_PX`] device pixels per `ui_scale` unit of on-screen height
//! only the hairstyle and the body detail are drawn, and below
//! [`PART_MIN_PX`] no part at all. Above each threshold the parts fade in
//! over [`SIZE_FADE_PX`], so a zoom never pops a whole face in at once.
//! Accessories are always drawn: they are the AI signal, and they replace
//! the AI decoration of their slot. An accessory without art (`no-eyewear`)
//! draws nothing and only takes its slot.
//!
//! While accessories show, the user glows once, softly and locally: one
//! bloom quad on the avatar, radius [`GLOW_RADIUS`] avatar widths, in the
//! colour of its largest worn accessory at [`GLOW_STRENGTH`], both scaled by
//! the bloom settings (`bloom-intensity`, `bloom-multiplier`) and left out
//! with `hide=bloom` or `hide=avatars`. Glows are never summed: a user that
//! already has the AI decorations' larger glow gets no second one. The glow
//! pulses by [`GLOW_PULSE`] at most once a second, on the user's own phase
//! ([`AvatarView::phase`], from the simulation), unless `decor-motion=off`.
//! Every input comes from the view, so frames are deterministic.

use glam::{Mat4, Vec2, Vec4};

use gource_core::avatar::catalogue::PARTS;
use gource_core::avatar::{Accessory, PartColour, PartSlot};
use gource_core::settings::Settings;
use gource_core::view::{DecoKind, SceneView, UserView, project_with};

use crate::avatar_atlas::{ACCESSORY_CELLS, AvatarCell, PART_CELLS};
use crate::emit::{bloom_quad, quad4};
use crate::{BloomVertex, QuadVertex};

/// `TEXTURE_MAX_LEVEL` of the avatar atlas: as for the decoration atlas,
/// the 4 px gutter of a cell (64 or 32 px) is still a texel wide at mip 2.
pub const AVATAR_TEXTURE_MAX_LEVEL: i32 = 2;

/// Below this on-screen avatar height (device pixels per `ui_scale` unit)
/// eyes, mouth and face parts are not drawn.
pub(crate) const FACE_MIN_PX: f32 = 14.0;
/// Below this on-screen avatar height no part is drawn.
pub(crate) const PART_MIN_PX: f32 = 6.0;
/// Over this many pixels above its threshold a part fades in, so a camera
/// move never makes a whole face pop in at once.
pub(crate) const SIZE_FADE_PX: f32 = 4.0;

/// How opaque a part is at on-screen height `px` with threshold `min`: 0
/// below it, rising linearly to 1 over [`SIZE_FADE_PX`].
pub(crate) fn size_alpha(px: f32, min: f32) -> f32 {
    ((px - min) / SIZE_FADE_PX).clamp(0.0, 1.0)
}

/// Glow radius in avatar widths, centred on the avatar.
pub(crate) const GLOW_RADIUS: f32 = 1.0;
/// Glow colour strength before `bloom-intensity` (the bloom shader clamps
/// colour to 1): weaker than the AI decorations' glow.
pub(crate) const GLOW_STRENGTH: f32 = 0.35;
/// How far the glow dims at the low point of its pulse.
pub(crate) const GLOW_PULSE: f32 = 0.45;

fn rgba([r, g, b]: [u8; 3], alpha: f32) -> Vec4 {
    Vec4::new(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0, alpha)
}

/// Corners (top-left, top-right, bottom-right, bottom-left) of `cell`'s
/// rectangle on `u`'s avatar quad.
pub(crate) fn corners(u: &UserView, cell: &AvatarCell) -> [Vec2; 4] {
    let origin = u.pos - u.size * 0.5;
    let at = |x: f32, y: f32| origin + Vec2::new(x, y) * u.size;
    let r = cell.rect;
    [
        at(r[0], r[1]),
        at(r[2], r[1]),
        at(r[2], r[3]),
        at(r[0], r[3]),
    ]
}

/// The accessories of `u` that are drawn now (bit mask): none while its AI
/// envelope is 0.
pub(crate) fn shown_accessories(u: &UserView) -> u32 {
    if u.avatar.ai > 0.0 && u.alpha > 0.0 {
        u.avatar.accessories & Accessory::MASK
    } else {
        0
    }
}

/// `u`'s avatar height on screen, in device pixels.
fn screen_height(view: &SceneView, world_to_clip: &Mat4, u: &UserView) -> f32 {
    let project = |p: Vec2| project_with(world_to_clip, view.viewport, p.extend(0.0));
    (project(u.pos + Vec2::new(0.0, u.size.y * 0.5))
        - project(u.pos - Vec2::new(0.0, u.size.y * 0.5)))
    .length()
}

/// The avatar block: per user, its parts (as many as its size on screen
/// allows), then its accessories.
pub(crate) fn avatar_block(view: &SceneView, world_to_clip: &Mat4, out: &mut Vec<QuadVertex>) {
    let scale = view.ui_scale.max(0.01);
    for u in &view.users {
        let a = &u.avatar;
        if a.is_empty() || u.alpha <= 0.0 {
            continue;
        }
        let px = screen_height(view, world_to_clip, u) / scale;
        for slot in PartSlot::DRAW {
            let small = matches!(slot, PartSlot::Eyes | PartSlot::Mouth | PartSlot::Face);
            let min = if small { FACE_MIN_PX } else { PART_MIN_PX };
            if px < min {
                continue;
            }
            let size = size_alpha(px, min);
            let p = a.parts[slot.index()];
            if p == 0 {
                continue;
            }
            let i = p as usize - 1;
            let (Some(info), Some(Some(cell))) = (PARTS.get(i), PART_CELLS.get(i)) else {
                continue;
            };
            let colour = match info.colour {
                PartColour::Hair => a.hair,
                PartColour::Fixed(c) => c,
            };
            quad4(out, corners(u, cell), rgba(colour, u.alpha * size), cell.uv);
        }
        let worn = shown_accessories(u);
        if worn == 0 {
            continue;
        }
        for acc in Accessory::canonical() {
            if worn & acc.bit() == 0 {
                continue;
            }
            // An accessory without art (`no-eyewear`) only takes its slot.
            let Some(cell) = &ACCESSORY_CELLS[acc.index()] else {
                continue;
            };
            quad4(
                out,
                corners(u, cell),
                rgba(acc.colour(), u.alpha * a.ai),
                cell.uv,
            );
        }
    }
}

/// The glow factor of `u` now: the AI envelope and alpha, dimmed by the
/// pulse unless motion is off.
pub(crate) fn glow_strength(u: &UserView) -> f32 {
    let a = &u.avatar;
    let wave = 0.5 - 0.5 * libm::cosf(2.0 * core::f32::consts::PI * a.phase);
    let pulse = 1.0 - GLOW_PULSE * a.motion * wave;
    a.ai * u.alpha * pulse
}

/// The worn accessory with art whose rectangle is largest (the first of
/// equals in canonical order): the colour of `u`'s glow. None when it wears
/// only accessories without art.
pub(crate) fn glow_accessory(worn: u32) -> Option<Accessory> {
    let area = |acc: Accessory| {
        ACCESSORY_CELLS[acc.index()]
            .map_or(0.0, |c| (c.rect[2] - c.rect[0]) * (c.rect[3] - c.rect[1]))
    };
    Accessory::canonical()
        .filter(|acc| worn & acc.bit() != 0 && ACCESSORY_CELLS[acc.index()].is_some())
        .fold(None, |best: Option<Accessory>, acc| match best {
            Some(b) if area(b) >= area(acc) => Some(b),
            _ => Some(acc),
        })
}

/// The accessory glow quads, one per user at most, in the bloom format of
/// directory nodes: texcoord `(radius, centre.x, centre.y, 0)`. Nothing
/// with `hide=bloom`; none for a user whose AI decoration glow is drawn
/// (`decor_glow`).
pub(crate) fn glow(
    view: &SceneView,
    settings: &Settings,
    decor_glow: bool,
    out: &mut Vec<BloomVertex>,
) {
    if settings.hide_bloom {
        return;
    }
    for u in &view.users {
        if decor_glow && u.decor.has(DecoKind::Glow) && u.decor.fade(DecoKind::Glow) > 0.0 {
            continue;
        }
        let Some(acc) = glow_accessory(shown_accessories(u)) else {
            continue;
        };
        let strength = GLOW_STRENGTH * settings.bloom_intensity * glow_strength(u);
        if strength <= 0.0 {
            continue;
        }
        let radius = GLOW_RADIUS * u.size.x * settings.bloom_multiplier;
        let rgb = rgba(acc.colour(), 1.0) * strength;
        let dims = Vec2::splat(radius * 2.0);
        bloom_quad(
            out,
            u.pos - dims * 0.5,
            dims,
            Vec4::new(rgb.x, rgb.y, rgb.z, 1.0),
            [radius, u.pos.x, u.pos.y, 0.0],
        );
    }
}

#[cfg(test)]
mod tests;
