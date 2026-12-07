// SPDX-License-Identifier: GPL-3.0-or-later

//! Unit tests of the avatar spec text form, the catalogue and default faces.
//! The shared vectors (`packages/protocol/vectors/avatar-specs.json`) are
//! checked by `gource-sources/tests/avatar.rs`, which also reads them from
//! logs.

use super::*;

fn read(text: &str) -> (Option<String>, bool) {
    let (spec, malformed) = AvatarSpec::parse(text);
    (spec.map(|s| s.to_text()), malformed)
}

fn acc(id: &str) -> Accessory {
    Accessory::named(id)
}

fn spec(tint: Option<[u8; 3]>, accessories: u32) -> AvatarSpec {
    AvatarSpec {
        tint,
        accessories,
        ..AvatarSpec::default()
    }
}

#[test]
fn a_full_spec_round_trips_through_its_canonical_text() {
    let text = "v:2,tint:3366cc,acc:crown+glasses,top:curly,eyes:round,mouth:grin,face:freckles,body:hoodie,hair:auburn";
    let (s, malformed) = AvatarSpec::parse(text);
    let s = s.unwrap();
    assert!(!malformed);
    assert_eq!(s.tint, Some([0x33, 0x66, 0xcc]));
    assert_eq!(s.accessories, acc("crown").bit() | acc("glasses").bit());
    assert_eq!(PARTS[s.part(PartSlot::Top).unwrap()].id, "curly");
    assert_eq!(PARTS[s.part(PartSlot::Body).unwrap()].id, "hoodie");
    assert_eq!(HAIR_COLOURS[s.hair().unwrap()].id, "auburn");
    assert_eq!(s.to_text(), text);
    assert_eq!(AvatarSpec::parse(&s.to_text()), (Some(s), false));
    assert!(s.is_valid());
    assert!(text.len() <= MAX_AVATAR_BYTES);
}

#[test]
fn version_1_specs_still_read() {
    assert_eq!(
        read("v:1,tint:3366cc,acc:crown+glasses"),
        (Some("v:2,tint:3366cc,acc:crown+glasses".into()), false)
    );
    // Phase 1's reserved `parts` field stays ignored.
    assert_eq!(
        read("v:1,parts:head-round,acc:glasses"),
        (Some("v:2,acc:glasses".into()), false)
    );
}

#[test]
fn the_canonical_text_orders_fields_and_lists_accessories_in_slot_order() {
    assert_eq!(
        read("hair:pink,body:stripes,acc:flower+bowtie+glasses+headphones,top:none,tint:ABCDEF,v:2"),
        (
            Some("v:2,tint:abcdef,acc:headphones+glasses+bowtie+flower,top:none,body:stripes,hair:pink".into()),
            false
        )
    );
    // Catalogue order inside a slot does not matter: one per slot.
    assert_eq!(
        read("v:2,acc:chip-pin+wizard-hat"),
        (Some("v:2,acc:wizard-hat+chip-pin".into()), false)
    );
}

#[test]
fn one_accessory_per_slot_the_first_wins() {
    assert_eq!(
        read("v:2,acc:beanie+crown+headphones"),
        (Some("v:2,acc:beanie".into()), false)
    );
    let s = AvatarSpec::from_parts(None, &[acc("headphones"), acc("crown")]).unwrap();
    assert_eq!(s.accessories, acc("headphones").bit());
    assert_eq!(AvatarSpec::from_parts(None, &[]), None);
    for slot in AccessorySlot::ALL {
        let mask = Accessory::slot_mask(slot);
        assert_ne!(mask, 0, "{slot:?}");
        for a in Accessory::all() {
            assert_eq!(mask & a.bit() != 0, a.slot() == slot, "{a:?}");
        }
    }
}

#[test]
fn unknown_fields_ids_and_newer_versions_fall_back_silently() {
    assert_eq!(
        read("v:2,cape:red,acc:jetpack+glasses,top:mullet,eyes:round,hair:teal"),
        (Some("v:2,acc:glasses,eyes:round".into()), false)
    );
    // An id of another slot is unknown in this one.
    assert_eq!(read("v:2,top:round"), (None, false));
    assert_eq!(read("v:2,acc:jetpack"), (None, false));
    assert_eq!(read("v:3,tint:3366cc"), (None, false));
    assert_eq!(read("v:2"), (None, false));
}

#[test]
fn malformed_text_is_ignored_and_reported() {
    for text in [
        "",
        "v1",
        "tint:3366cc",
        "v:01,tint:3366cc",
        "V:2,tint:3366cc",
        "v:2, tint:3366cc",
        "v:2,acc:crown,",
        "v:2,acc:caf\u{e9}",
    ] {
        assert_eq!(read(text), (None, true), "{text:?}");
    }
    let long = format!("v:2,acc:crown,x:{}", "a".repeat(MAX_AVATAR_BYTES));
    assert_eq!(read(&long), (None, true));
    // A bad value drops only its field or id.
    assert_eq!(
        read("v:2,tint:#3366cc,acc:Crown+flower,top:Curly,eyes:dots"),
        (Some("v:2,acc:flower,eyes:dots".into()), true)
    );
}

#[test]
fn fields_after_the_twelfth_are_not_read() {
    let with_fillers = |n: usize| {
        let mut text = String::from("v:2");
        for i in 0..n {
            text.push_str(&format!(",x{i}:y"));
        }
        text + ",eyes:round"
    };
    assert_eq!(read(&with_fillers(11)), (None, false));
    assert_eq!(
        read(&with_fillers(10)),
        (Some("v:2,eyes:round".into()), false)
    );
}

#[test]
fn validity_rejects_empty_unknown_bits_shared_slots_and_unknown_parts() {
    assert!(!AvatarSpec::default().is_valid());
    assert!(spec(Some([0; 3]), 0).is_valid());
    assert!(!spec(None, 1 << Accessory::COUNT).is_valid());
    assert!(!spec(None, acc("crown").bit() | acc("beanie").bit()).is_valid());
    assert!(
        spec(
            None,
            acc("crown").bit() | acc("glasses").bit() | acc("bowtie").bit() | acc("flower").bit()
        )
        .is_valid()
    );
    let mut s = AvatarSpec::default();
    assert!(s.set_part(PartSlot::Eyes, "round"));
    assert!(!s.set_part(PartSlot::Eyes, "curly"));
    assert!(s.is_valid());
    s.parts[PartSlot::Eyes.index()] = PartSlot::Eyes.parts().len() as u8 + 1;
    assert!(!s.is_valid());
    let mut s = AvatarSpec::default();
    assert!(s.set_hair("blue"));
    assert!(s.is_valid());
    s.hair = HAIR_COLOURS.len() as u8 + 1;
    assert!(!s.is_valid());
}

#[test]
fn the_catalogue_is_well_formed() {
    // At least 8 options in every part slot and 16 accessories.
    for slot in PartSlot::ALL {
        let parts = slot.parts();
        assert!(parts.len() >= 8, "{slot:?}: {}", parts.len());
        assert!(parts.iter().all(|p| p.slot == slot));
        assert!(parts.iter().any(|p| p.weight > 0), "{slot:?}");
        let mut ids: Vec<_> = parts.iter().map(|p| p.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), parts.len(), "{slot:?}: repeated id");
    }
    assert!((16..=32).contains(&Accessory::COUNT));
    assert!(HAIR_COLOURS.len() >= 8);
    // Phase 1's accessories keep their ids, slots and bits.
    for (i, (id, slot)) in [
        ("crown", AccessorySlot::Head),
        ("beanie", AccessorySlot::Head),
        ("headphones", AccessorySlot::Head),
        ("glasses", AccessorySlot::Eyewear),
        ("bowtie", AccessorySlot::Neck),
        ("flower", AccessorySlot::Chest),
    ]
    .into_iter()
    .enumerate()
    {
        let a = acc(id);
        assert_eq!((a.index(), a.slot()), (i, slot));
    }
    for (i, a) in Accessory::all().enumerate() {
        assert_eq!(a.index(), i);
        assert_eq!(a.bit(), 1 << i);
        assert_eq!(Accessory::from_id(a.id()), Some(a));
    }
    assert_eq!(Accessory::canonical().count(), Accessory::COUNT);
    assert_eq!(Accessory::from_id("Crown"), None);
}

#[test]
fn the_longest_canonical_spec_fits() {
    fn longest(ids: impl Iterator<Item = &'static str>) -> &'static str {
        ids.max_by_key(|s| s.len()).unwrap()
    }
    let mut s = AvatarSpec {
        tint: Some([0; 3]),
        ..AvatarSpec::default()
    };
    for slot in AccessorySlot::ALL {
        s.add(acc(longest(
            Accessory::all()
                .filter(|a| a.slot() == slot)
                .map(|a| a.id()),
        )));
    }
    for slot in PartSlot::ALL {
        assert!(s.set_part(slot, longest(slot.parts().iter().map(|p| p.id))));
    }
    assert!(s.set_hair(longest(HAIR_COLOURS.iter().map(|h| h.id))));
    let text = s.to_text();
    assert!(
        text.len() <= MAX_AVATAR_BYTES,
        "{} bytes: {text}",
        text.len()
    );
    assert_eq!(AvatarSpec::parse(&text), (Some(s), false));
}

#[test]
fn default_faces_are_stable_weighted_and_varied() {
    let a = default_face("jane");
    assert_eq!(a, default_face("jane"));
    for slot in PartSlot::ALL {
        let i = a.parts[slot.index()] as usize;
        assert_eq!(PARTS[i].slot, slot);
        assert!(PARTS[i].weight > 0);
    }
    // Many names give many faces.
    let mut faces: Vec<_> = (0..200)
        .map(|i| default_face(&format!("user {i}")))
        .collect();
    faces.sort_by_key(|f| (f.parts, f.hair));
    faces.dedup();
    assert!(faces.len() > 190, "{} distinct faces of 200", faces.len());
    // Every weighted part turns up across names.
    for slot in PartSlot::ALL {
        for (k, p) in slot.parts().iter().enumerate() {
            if p.weight == 0 {
                continue;
            }
            let i = (SLOT_PARTS[slot.index()].0 + k) as u8;
            assert!(
                (0..3000).any(|n| default_face(&format!("n{n}")).parts[slot.index()] == i),
                "{slot:?}:{}",
                p.id
            );
        }
    }
}

#[test]
fn a_spec_part_wins_over_the_default_face_and_none_draws_nothing() {
    let face = default_face("jane");
    let mut s = AvatarSpec::default();
    assert!(s.set_part(PartSlot::Top, "none"));
    assert!(s.set_part(PartSlot::Eyes, "wink"));
    assert!(s.set_hair("green"));
    let (parts, hair) = resolve_parts(Some(&s), Some(&face));
    assert_eq!(parts[PartSlot::Top.index()], None);
    assert_eq!(
        PARTS[parts[PartSlot::Eyes.index()].unwrap() as usize].id,
        "wink"
    );
    let mouth = face.parts[PartSlot::Mouth.index()];
    assert_eq!(
        parts[PartSlot::Mouth.index()],
        PARTS[mouth as usize].art.then_some(mouth)
    );
    assert_eq!(hair, HAIR_COLOURS[s.hair().unwrap()].colour);
    // Without default faces only the spec's parts are drawn.
    let (parts, _) = resolve_parts(Some(&s), None);
    assert_eq!(parts.iter().filter(|p| p.is_some()).count(), 1);
    assert_eq!(resolve_parts(None, None).0, [None; PART_SLOTS]);
}

#[test]
fn the_display_colour_is_gources_name_colour_softening() {
    let white = display_colour([255, 255, 255]);
    assert!((white - Vec3::splat(0.9)).abs().max_element() < 1e-6);
    let black = display_colour([0, 0, 0]);
    assert!((black - Vec3::splat(0.36)).abs().max_element() < 1e-6);
    let red = display_colour([255, 0, 0]);
    assert!((red - Vec3::new(0.9, 0.36, 0.36)).abs().max_element() < 1e-6);
}
