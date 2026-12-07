// SPDX-License-Identifier: GPL-3.0-or-later

//! The avatar block, the accessory glow and the avatar atlas table.

use glam::{Vec2, Vec3};

use gource_core::avatar::catalogue::{ACCESSORIES, PARTS};
use gource_core::avatar::{Accessory, PART_SLOTS, PartSlot};
use gource_core::settings::Settings;
use gource_core::view::{AvatarView, CameraView, SceneView, UserView};

use super::*;
use crate::avatar_atlas::{AVATAR_ATLAS_HEIGHT, AVATAR_ATLAS_WIDTH};
use crate::{Frame, FrameBuilder, MonospaceGlyphs, Stream, TextureId};

const VP: Vec2 = Vec2::new(800.0, 600.0);

fn part(slot: PartSlot, id: &str) -> u8 {
    let i = PARTS
        .iter()
        .position(|p| p.slot == slot && p.id == id)
        .unwrap();
    i as u8 + 1
}

fn scene(avatars: &[AvatarView]) -> SceneView {
    let mut v = SceneView {
        viewport: VP,
        ui_scale: 1.0,
        background: Vec3::splat(0.1),
        camera: CameraView::default(),
        ..SceneView::default()
    };
    for (i, a) in avatars.iter().enumerate() {
        v.users.push(UserView {
            pos: Vec2::new(-100.0 + i as f32 * 100.0, 80.0),
            size: Vec2::new(20.0, 20.0 * 512.0 / 384.0),
            colour: Vec3::new(0.9, 0.6, 0.6),
            alpha: 0.8,
            avatar: *a,
            ..UserView::default()
        });
    }
    v
}

fn build(view: &SceneView, settings: &Settings) -> Frame {
    let mut b = FrameBuilder::new();
    let mut f = Frame::default();
    let mut glyphs = MonospaceGlyphs;
    b.build(view, settings, 0.0, &mut glyphs, &mut f);
    f
}

fn avatar_quads(f: &Frame) -> &[QuadVertex] {
    let cmds: Vec<_> = f
        .commands
        .iter()
        .filter(|c| c.texture == TextureId::Avatar)
        .collect();
    assert!(cmds.len() <= 1, "one avatar command at most");
    match cmds.first() {
        Some(c) => {
            let first = c.first_quad as usize * 4;
            &f.quads[first..first + c.quad_count as usize * 4]
        }
        None => &[],
    }
}

fn face() -> AvatarView {
    let mut a = AvatarView {
        hair: [0x80, 0x40, 0x20],
        phase: 0.25,
        motion: 1.0,
        ..AvatarView::default()
    };
    a.parts[PartSlot::Top.index()] = part(PartSlot::Top, "curly");
    a.parts[PartSlot::Eyes.index()] = part(PartSlot::Eyes, "round");
    a.parts[PartSlot::Body.index()] = part(PartSlot::Body, "stripes");
    a
}

fn crown_glasses(ai: f32) -> AvatarView {
    AvatarView {
        accessories: Accessory::named("crown").bit() | Accessory::named("glasses").bit(),
        ai,
        ..face()
    }
}

#[test]
fn parts_are_drawn_back_to_front_in_their_colours_on_their_rectangles() {
    let v = scene(&[face()]);
    let f = build(&v, &Settings::default());
    let q = avatar_quads(&f);
    assert_eq!(q.len(), 3 * 4);
    let u = &v.users[0];
    // body, then eyes, then the hair (PartSlot::DRAW)
    for (k, (slot, id)) in [
        (PartSlot::Body, "stripes"),
        (PartSlot::Eyes, "round"),
        (PartSlot::Top, "curly"),
    ]
    .into_iter()
    .enumerate()
    {
        let i = part(slot, id) as usize - 1;
        let cell = PART_CELLS[i].unwrap();
        assert_eq!(q[k * 4].uv, [cell.uv[0], cell.uv[1]]);
        assert_eq!(q[k * 4].pos, corners(u, &cell)[0].to_array());
        let rgb = match PARTS[i].colour {
            PartColour::Hair => u.avatar.hair,
            PartColour::Fixed(c) => c,
        };
        assert_eq!(q[k * 4].colour, rgba(rgb, 0.8).to_array());
    }
    // the hair is drawn in the hair colour
    assert_eq!(
        q[8].colour,
        [
            0x80 as f32 / 255.0,
            0x40 as f32 / 255.0,
            0x20 as f32 / 255.0,
            0.8
        ]
    );
    // right after the users, before the AI front block
    let users = f
        .commands
        .iter()
        .position(|c| c.texture == TextureId::User && c.program == crate::Program::Textured)
        .unwrap();
    assert_eq!(f.commands[users + 1].texture, TextureId::Avatar);
}

#[test]
fn accessories_show_only_with_ai_and_fade_with_it() {
    let s = Settings::default();
    let blooms = |f: &Frame| {
        f.commands
            .iter()
            .filter(|c| c.stream == Stream::Bloom)
            .map(|c| c.quad_count)
            .sum::<u32>()
    };
    // no AI: the parts only, no glow
    let f = build(&scene(&[crown_glasses(0.0)]), &s);
    assert_eq!(avatar_quads(&f).len(), 3 * 4);
    assert_eq!(blooms(&f), 0);
    // half way: both accessories at half the user's alpha, after the parts, in slot order
    let f = build(&scene(&[crown_glasses(0.5)]), &s);
    let q = avatar_quads(&f);
    assert_eq!(q.len(), 5 * 4);
    for (k, id) in ["crown", "glasses"].into_iter().enumerate() {
        let a = Accessory::named(id);
        let v = &q[(3 + k) * 4];
        let cell = ACCESSORY_CELLS[a.index()].unwrap();
        assert_eq!(v.colour, rgba(a.colour(), 0.8 * 0.5).to_array());
        assert_eq!(v.uv, [cell.uv[0], cell.uv[1]]);
    }
    // and the user glows once, never once per accessory
    assert_eq!(blooms(&f), 1);
}

#[test]
fn one_soft_glow_per_user_on_the_avatar_in_its_largest_accessorys_colour() {
    let v = scene(&[crown_glasses(1.0)]);
    let s = Settings::default();
    let mut base = Vec::new();
    glow(&v, &s, true, &mut base);
    assert_eq!(base.len(), 4, "one quad");
    let u = &v.users[0];
    let t = base[0].texcoord;
    assert!((t[1] - u.pos.x).abs() < 1e-4 && (t[2] - u.pos.y).abs() < 1e-4);
    assert!((t[0] - GLOW_RADIUS * u.size.x).abs() < 1e-4);
    // the crown's rectangle is larger than the glasses'
    let largest =
        glow_accessory(Accessory::named("crown").bit() | Accessory::named("glasses").bit())
            .unwrap();
    let area = |a: Accessory| {
        let r = ACCESSORY_CELLS[a.index()].unwrap().rect;
        (r[2] - r[0]) * (r[3] - r[1])
    };
    assert!(
        area(largest) >= area(Accessory::named("crown")).max(area(Accessory::named("glasses")))
    );
    // colour: that accessory's, times strength, intensity, alpha and the pulse at phase 0.25
    let pulse = 1.0 - GLOW_PULSE * 0.5;
    let k = GLOW_STRENGTH * s.bloom_intensity * 0.8 * pulse;
    let [r, _, _] = largest.colour();
    assert!((base[0].colour[0] - r as f32 / 255.0 * k).abs() < 1e-5);
    const { assert!(GLOW_STRENGTH <= 0.35 && GLOW_RADIUS <= 1.0) };

    // the multiplier scales the radius, the intensity the colour
    let wider = Settings {
        bloom_multiplier: 2.0,
        bloom_intensity: 1.5,
        ..Settings::default()
    };
    let mut out = Vec::new();
    glow(&v, &wider, true, &mut out);
    assert!((out[0].texcoord[0] - 2.0 * t[0]).abs() < 1e-4);
    assert!((out[0].colour[0] - 2.0 * base[0].colour[0]).abs() < 1e-5);

    // hide=bloom: no glow, the accessories still show
    let hidden = Settings {
        hide_bloom: true,
        ..Settings::default()
    };
    let mut out = Vec::new();
    glow(&v, &hidden, true, &mut out);
    assert!(out.is_empty());
    assert_eq!(avatar_quads(&build(&v, &hidden)).len(), 5 * 4);
}

#[test]
fn reduced_motion_holds_the_glow_steady() {
    let at = |phase: f32, motion: f32| {
        let mut a = crown_glasses(1.0);
        a.phase = phase;
        a.motion = motion;
        glow_strength(&scene(&[a]).users[0])
    };
    assert!((at(0.0, 1.0) - 0.8).abs() < 1e-6);
    assert!((at(0.5, 1.0) - 0.8 * (1.0 - GLOW_PULSE)).abs() < 1e-6);
    for phase in [0.0, 0.25, 0.5, 0.75] {
        assert_eq!(at(phase, 0.0), 0.8);
    }
}

#[test]
fn hide_avatars_and_hide_users_draw_no_avatar() {
    let v = scene(&[crown_glasses(1.0), face()]);
    for s in [
        Settings {
            hide_avatars: true,
            ..Settings::default()
        },
        Settings {
            hide_users: true,
            ..Settings::default()
        },
    ] {
        let f = build(&v, &s);
        assert!(avatar_quads(&f).is_empty());
        assert!(f.commands.iter().all(|c| c.texture != TextureId::Avatar));
    }
    // a scene without avatars has no avatar command at all
    let plain = scene(&[AvatarView::default(); 3]);
    let f = build(&plain, &Settings::default());
    assert!(f.commands.iter().all(|c| c.texture != TextureId::Avatar));
}

#[test]
fn the_atlas_table_covers_the_catalogue() {
    assert_eq!(PART_CELLS.len(), PARTS.len());
    assert_eq!(ACCESSORY_CELLS.len(), ACCESSORIES.len());
    // (cell, art pixels): 56 px of art in a 64 px cell, 24 px in the 32 px cells of eyes, mouth, face and body
    let mut cells: Vec<(AvatarCell, f32)> = Vec::new();
    for (a, cell) in ACCESSORIES.iter().zip(ACCESSORY_CELLS) {
        assert_eq!(a.art, cell.is_some(), "{}", a.id);
        cells.extend(cell.map(|c| (c, 56.0)));
    }
    for (p, cell) in PARTS.iter().zip(PART_CELLS) {
        assert_eq!(p.art, cell.is_some(), "{}", p.id);
        let small = !matches!(p.slot, PartSlot::Top);
        cells.extend(cell.map(|c| (c, if small { 24.0 } else { 56.0 })));
    }
    for (c, art) in &cells {
        let [u0, v0, u1, v1] = c.uv;
        assert!(0.0 <= u0 && u0 < u1 && u1 <= 1.0 && 0.0 <= v0 && v0 < v1 && v1 <= 1.0);
        assert!(((u1 - u0) * AVATAR_ATLAS_WIDTH as f32 - art).abs() < 1e-3);
        assert!(((v1 - v0) * AVATAR_ATLAS_HEIGHT as f32 - art).abs() < 1e-3);
        let [x0, y0, x1, y1] = c.rect;
        assert!(x0 < x1 && y0 < y1);
    }
    // no two cells share art, nor overlap
    for (i, (a, _)) in cells.iter().enumerate() {
        for (b, _) in &cells[i + 1..] {
            let apart = a.uv[2] <= b.uv[0]
                || b.uv[2] <= a.uv[0]
                || a.uv[3] <= b.uv[1]
                || b.uv[3] <= a.uv[1];
            assert!(apart, "{:?} {:?}", a.uv, b.uv);
        }
    }
    assert_eq!(PART_SLOTS, PartSlot::ALL.len());
}

#[test]
fn the_png_is_the_declared_size_and_grey_alpha() {
    let png = include_bytes!("../../../../data/avatars.png");
    let be = |i: usize| u32::from_be_bytes([png[i], png[i + 1], png[i + 2], png[i + 3]]);
    assert_eq!(&png[12..16], b"IHDR");
    assert_eq!((be(16), be(20)), (AVATAR_ATLAS_WIDTH, AVATAR_ATLAS_HEIGHT));
    assert_eq!((png[24], png[25]), (8, 4), "8-bit grey+alpha");
}

#[test]
fn the_accessory_glow_yields_to_the_ai_decoration_glow_never_adding_to_it() {
    use gource_core::view::{DecoKind, UserDecor};
    let mut v = scene(&[crown_glasses(1.0)]);
    v.users[0].decor = UserDecor {
        mask: DecoKind::Glow.bit(),
        scale: 1.0,
        ..UserDecor::default()
    };
    let s = Settings::default();
    let mut out = Vec::new();
    glow(&v, &s, true, &mut out);
    assert!(out.is_empty(), "the larger decoration glow shows instead");
    // with the decorations hidden, the accessory glow is the only one
    glow(&v, &s, false, &mut out);
    assert_eq!(out.len(), 4);
}

#[test]
fn small_avatars_draw_fewer_parts_and_always_their_accessories() {
    // 600 world units fill the 600 px viewport at the default camera: world height = device pixels.
    let quads_at = |height: f32, ui_scale: f32| {
        let mut v = scene(&[crown_glasses(1.0)]);
        v.ui_scale = ui_scale;
        v.users[0].size = Vec2::new(height * 0.75, height);
        avatar_quads(&build(&v, &Settings::default())).len() / 4
    };
    // three parts (body, eyes, top) and two accessories
    assert_eq!(quads_at(40.0, 1.0), 5);
    // under FACE_MIN_PX: the eyes go, body and hairstyle stay
    assert_eq!(quads_at(FACE_MIN_PX - 2.0, 1.0), 4);
    // under PART_MIN_PX: only the accessories
    assert_eq!(quads_at(PART_MIN_PX - 2.0, 1.0), 2);
    // the thresholds are per ui_scale unit: the same avatar on a 2x screen is "smaller"
    assert_eq!(quads_at(20.0, 2.0), 4);
}

#[test]
fn parts_fade_in_above_their_size_thresholds() {
    // (body, eyes, top) alphas at avatar height `height`: the user's 0.8 times the size fade.
    let alphas = |height: f32| -> Vec<f32> {
        let mut v = scene(&[face()]);
        v.users[0].size = Vec2::new(height * 0.75, height);
        avatar_quads(&build(&v, &Settings::default()))
            .chunks(4)
            .map(|q| q[0].colour[3])
            .collect()
    };
    let near = |a: &[f32], b: &[f32]| {
        a.len() == b.len() && a.iter().zip(b).all(|(x, y)| (x - y).abs() < 1e-5)
    };
    let half = FACE_MIN_PX + SIZE_FADE_PX * 0.5;
    assert!(
        near(&alphas(half), &[0.8, 0.8 * 0.5, 0.8]),
        "{:?}",
        alphas(half)
    );
    assert!(near(&alphas(FACE_MIN_PX + SIZE_FADE_PX), &[0.8; 3]));
    let low = PART_MIN_PX + SIZE_FADE_PX * 0.25;
    assert!(
        near(&alphas(low), &[0.8 * 0.25, 0.8 * 0.25]),
        "{:?}",
        alphas(low)
    );
    assert_eq!(size_alpha(PART_MIN_PX - 0.1, PART_MIN_PX), 0.0);
}

#[test]
fn no_eyewear_takes_its_slot_and_draws_nothing_not_even_a_glow() {
    let none = Accessory::named("no-eyewear");
    assert!(!none.info().art && ACCESSORY_CELLS[none.index()].is_none());
    let alone = AvatarView {
        accessories: none.bit(),
        ai: 1.0,
        ..face()
    };
    let f = build(&scene(&[alone]), &Settings::default());
    assert_eq!(avatar_quads(&f).len(), 3 * 4, "the parts only");
    assert_eq!(glow_accessory(none.bit()), None);
    let mut out = Vec::new();
    glow(&scene(&[alone]), &Settings::default(), false, &mut out);
    assert!(out.is_empty());
    // with a crown: the crown draws and glows
    let crowned = AvatarView {
        accessories: none.bit() | Accessory::named("crown").bit(),
        ..alone
    };
    assert_eq!(
        avatar_quads(&build(&scene(&[crowned]), &Settings::default())).len(),
        4 * 4
    );
    assert_eq!(
        glow_accessory(crowned.accessories),
        Some(Accessory::named("crown"))
    );
}

#[test]
fn the_quad_budget_is_five_parts_four_accessories_and_one_glow_per_user() {
    // The worst case: a part with art in every part slot and an accessory in every slot.
    let mut a = AvatarView {
        hair: [0x80, 0x40, 0x20],
        ai: 1.0,
        phase: 0.5,
        motion: 1.0,
        ..AvatarView::default()
    };
    for slot in PartSlot::ALL {
        let i = PARTS.iter().position(|p| p.slot == slot && p.art).unwrap();
        a.parts[slot.index()] = i as u8 + 1;
    }
    for slot in gource_core::avatar::AccessorySlot::ALL {
        let i = ACCESSORIES.iter().position(|x| x.slot == slot).unwrap();
        a.accessories |= 1 << i;
    }
    let users = 3;
    let v = scene(&vec![a; users]);
    let s = Settings::default();
    let f = build(&v, &s);
    assert_eq!(avatar_quads(&f).len() / 4, users * (PART_SLOTS + 4));
    let mut out = Vec::new();
    glow(&v, &s, false, &mut out);
    assert_eq!(out.len() / 4, users);
}
