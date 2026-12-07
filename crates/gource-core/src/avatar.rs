// SPDX-License-Identifier: GPL-3.0-or-later

//! Custom avatars (viewer#182): a contributor's tint, face and hair, and the
//! accessories they wear while their work is AI-assisted.
//!
//! A log carries a spec in the custom log's meta field, under the key
//! `avatar` (`gource-sources`, module `meta`), on a line of the contributor it
//! describes: the spec belongs to the line's user name as it appears in the
//! log. [`crate::events::EventLog`] keeps the first valid spec per name, for
//! at most [`MAX_AVATARS`] names; the simulation draws the user with it unless
//! the viewer hides custom avatars (`hide=avatars`).
//!
//! # Text form
//!
//! The grammar is shared with `@gource-online/protocol` (`avatar.ts`, MIT),
//! and both implementations pass `packages/protocol/vectors/avatar-specs.json`:
//!
//! ```text
//! avatar = field *( "," field )        ; at most 192 bytes of ASCII 0x21-0x7E
//!                                      ; except % ; | =; fields after the 12th are not read
//! field  = name ":" value
//! name   = lower *( lower / DIGIT / "-" )            ; 1 to 16 bytes
//! v      = "1" / "2"                                 ; required: the format version
//! tint   = 6HEXDIG                                   ; RRGGBB, either case
//! acc    = id *( "+" id )                            ; ids after the 8th are not read
//! top / eyes / mouth / face / body = id              ; one part of that slot
//! hair   = id                                        ; a hair colour
//! id     = lower *( lower / DIGIT / "-" )            ; 1 to 24 bytes
//! ```
//!
//! Example: `v:2,tint:3366cc,acc:crown+glasses,top:curly,eyes:round,hair:auburn`.
//! The ids are the catalogue's ([`catalogue`], generated from the part sources
//! in `data/avatars` by `scripts/avatars/build.mjs`).
//!
//! Reading never fails a line; what it cannot use falls back to the default
//! look. The whole spec is ignored when it is too long, has a byte outside the
//! charset, a field without `:` or with a bad name, no `v`, or a `v` that is
//! not a number (all *malformed*, counted by the reader as one `bad_meta`),
//! and silently when `v` is a number above 2 (a newer format). Version 1 (the
//! phase 1 format) reads the same way. A bad `tint` value drops the tint and a
//! value that is not an id drops that id (both malformed); an unknown field,
//! an unknown id, a repeated field and a second accessory for a taken
//! [`AccessorySlot`] are dropped silently (the first wins). A spec left with
//! nothing is no spec.
//!
//! The canonical text ([`AvatarSpec::write`]) is `v:2`, then `tint:` in
//! lower case, then `acc:` with the accessories in canonical order (slot
//! order, then catalogue order), then the parts in [`PartSlot`] order and
//! `hair`, each only when the spec has it.
//!
//! # Look
//!
//! The tint replaces the user's name colour and is softened the way Gource
//! softens name colours (`assignUserImage`: mixed 60/40 with white, then
//! dimmed by 0.9, [`display_colour`]), so custom avatars keep Gource's look.
//! Parts are drawn over the avatar graphic in their catalogue colours (hair
//! parts in the hair colour). A part slot the spec leaves out takes the
//! name's default part ([`default_face`]) when `avatar-faces` is on, and is
//! empty otherwise. Accessories are drawn only while the user's work on
//! screen is AI-assisted, and glow; how is the renderer's (`gource-render`,
//! module `avatar`).

use glam::Vec3;

use crate::hash::{keyed_u64, stream_key};

pub mod catalogue;
pub mod preview;

use catalogue::{ACCESSORIES, FACE_POOL, HAIR_COLOURS, PARTS, SLOT_PARTS};

/// The text form's format version that writers emit.
pub const AVATAR_VERSION: u32 = 2;
/// Longest spec text, in bytes.
pub const MAX_AVATAR_BYTES: usize = 192;
/// Fields read from one spec.
pub const MAX_AVATAR_FIELDS: usize = 12;
/// Ids read from one `acc` value.
pub const MAX_ACCESSORY_IDS: usize = 8;
/// Names an [`crate::events::EventLog`] keeps a spec for; later ones keep
/// the default look.
pub const MAX_AVATARS: usize = 4096;
/// Part slots ([`PartSlot`]).
pub const PART_SLOTS: usize = 5;

const MAX_NAME_BYTES: usize = 16;
const MAX_ID_BYTES: usize = 24;

/// Where an accessory sits on the avatar. A spec holds at most one
/// accessory per slot.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum AccessorySlot {
    Head,
    Eyewear,
    Neck,
    Chest,
}

impl AccessorySlot {
    /// Every slot, in canonical (and draw) order.
    pub const ALL: [AccessorySlot; 4] = [
        AccessorySlot::Head,
        AccessorySlot::Eyewear,
        AccessorySlot::Neck,
        AccessorySlot::Chest,
    ];

    pub const fn name(self) -> &'static str {
        match self {
            AccessorySlot::Head => "head",
            AccessorySlot::Eyewear => "eyewear",
            AccessorySlot::Neck => "neck",
            AccessorySlot::Chest => "chest",
        }
    }
}

/// A part slot: the field name in the text form, in text order.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum PartSlot {
    /// Hairstyle.
    Top = 0,
    Eyes = 1,
    Mouth = 2,
    /// Freckles, blush, facial hair and the like.
    Face = 3,
    /// A detail on the shoulders and chest.
    Body = 4,
}

impl PartSlot {
    /// Every slot in text order.
    pub const ALL: [PartSlot; PART_SLOTS] = [
        PartSlot::Top,
        PartSlot::Eyes,
        PartSlot::Mouth,
        PartSlot::Face,
        PartSlot::Body,
    ];

    /// The order parts are layered in, back to front: body, face, mouth,
    /// eyes, then the hair over the forehead.
    pub const DRAW: [PartSlot; PART_SLOTS] = [
        PartSlot::Body,
        PartSlot::Face,
        PartSlot::Mouth,
        PartSlot::Eyes,
        PartSlot::Top,
    ];

    pub const fn index(self) -> usize {
        self as usize
    }

    /// The field name in the text form.
    pub const fn name(self) -> &'static str {
        match self {
            PartSlot::Top => "top",
            PartSlot::Eyes => "eyes",
            PartSlot::Mouth => "mouth",
            PartSlot::Face => "face",
            PartSlot::Body => "body",
        }
    }

    /// The catalogue's parts of this slot.
    pub fn parts(self) -> &'static [PartInfo] {
        let (start, end) = SLOT_PARTS[self.index()];
        &PARTS[start..end]
    }

    fn from_name(name: &[u8]) -> Option<PartSlot> {
        PartSlot::ALL
            .into_iter()
            .find(|s| s.name().as_bytes() == name)
    }
}

/// The colour a part's greyscale art is drawn in.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum PartColour {
    /// The user's hair colour.
    Hair,
    Fixed([u8; 3]),
}

/// One part of the catalogue.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct PartInfo {
    pub id: &'static str,
    pub name: &'static str,
    pub slot: PartSlot,
    pub colour: PartColour,
    /// Relative chance of being a default face's part; 0 never.
    pub weight: u8,
    /// Whether it draws anything (`none` does not).
    pub art: bool,
}

/// One hair colour of the catalogue.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct HairColour {
    pub id: &'static str,
    pub name: &'static str,
    pub colour: [u8; 3],
    /// Relative chance of being a default face's hair colour.
    pub weight: u8,
}

/// One accessory of the catalogue.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct AccessoryInfo {
    pub id: &'static str,
    pub name: &'static str,
    pub slot: AccessorySlot,
    /// The colour it is drawn in (its greyscale art times this).
    pub colour: [u8; 3],
    /// Whether it draws anything. One without art (`no-eyewear`) only takes
    /// its slot, so the default AI decoration of that slot yields to nothing.
    pub art: bool,
}

/// An accessory: its index in [`catalogue::ACCESSORIES`], which is also its
/// bit in [`AvatarSpec::accessories`].
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Accessory(pub u8);

impl Accessory {
    pub const COUNT: usize = ACCESSORIES.len();

    /// Every bit an accessory can have.
    pub const MASK: u32 = if Accessory::COUNT >= 32 {
        u32::MAX
    } else {
        (1 << Accessory::COUNT) - 1
    };

    /// Every accessory in catalogue order.
    pub fn all() -> impl Iterator<Item = Accessory> {
        (0..Accessory::COUNT as u8).map(Accessory)
    }

    /// Every accessory in canonical order: slot order, then catalogue order.
    pub fn canonical() -> impl Iterator<Item = Accessory> {
        AccessorySlot::ALL
            .into_iter()
            .flat_map(|slot| Accessory::all().filter(move |a| a.slot() == slot))
    }

    pub const fn bit(self) -> u32 {
        1 << self.0
    }

    pub const fn index(self) -> usize {
        self.0 as usize
    }

    pub const fn info(self) -> &'static AccessoryInfo {
        &ACCESSORIES[self.0 as usize]
    }

    /// The id in the text form.
    pub const fn id(self) -> &'static str {
        self.info().id
    }

    pub fn from_id(id: &str) -> Option<Accessory> {
        Accessory::all().find(|a| a.id() == id)
    }

    /// The accessory with id `id`, for code that names a catalogue id it
    /// knows (tests, samples).
    ///
    /// # Panics
    ///
    /// When the catalogue has no such accessory.
    pub fn named(id: &str) -> Accessory {
        Accessory::from_id(id).unwrap_or_else(|| panic!("no accessory {id}"))
    }

    pub const fn slot(self) -> AccessorySlot {
        self.info().slot
    }

    /// The colour the accessory is drawn in.
    pub const fn colour(self) -> [u8; 3] {
        self.info().colour
    }

    /// The bits of every accessory in `slot`.
    pub const fn slot_mask(slot: AccessorySlot) -> u32 {
        let mut mask = 0;
        let mut i = 0;
        while i < Accessory::COUNT {
            if ACCESSORIES[i].slot as u8 == slot as u8 {
                mask |= 1 << i;
            }
            i += 1;
        }
        mask
    }
}

/// A contributor's custom avatar.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct AvatarSpec {
    /// Replaces the name colour (before softening, [`display_colour`]).
    pub tint: Option<[u8; 3]>,
    /// [`Accessory::bit`] per accessory, at most one per slot.
    pub accessories: u32,
    /// Per [`PartSlot`]: 0 when the spec leaves the slot out, else 1 + the
    /// part's index among its slot's parts ([`PartSlot::parts`]).
    pub parts: [u8; PART_SLOTS],
    /// 0 when the spec names no hair colour, else 1 + its index in
    /// [`catalogue::HAIR_COLOURS`].
    pub hair: u8,
}

impl AvatarSpec {
    /// Nothing at all: the default look.
    pub fn is_empty(&self) -> bool {
        self.tint.is_none()
            && self.accessories == 0
            && self.parts == [0; PART_SLOTS]
            && self.hair == 0
    }

    pub fn has(&self, accessory: Accessory) -> bool {
        self.accessories & accessory.bit() != 0
    }

    /// The accessories in canonical order.
    pub fn accessories(&self) -> impl Iterator<Item = Accessory> + '_ {
        Accessory::canonical().filter(|a| self.has(*a))
    }

    /// The part the spec names for `slot`, as an index into
    /// [`catalogue::PARTS`].
    pub fn part(&self, slot: PartSlot) -> Option<usize> {
        let v = self.parts[slot.index()] as usize;
        (v != 0).then(|| SLOT_PARTS[slot.index()].0 + v - 1)
    }

    /// Set `slot` to the part with id `id` of that slot; false (and nothing
    /// changes) when the slot has no such part.
    pub fn set_part(&mut self, slot: PartSlot, id: &str) -> bool {
        match slot.parts().iter().position(|p| p.id == id) {
            Some(i) => {
                self.parts[slot.index()] = i as u8 + 1;
                true
            }
            None => false,
        }
    }

    /// The hair colour the spec names, as an index into
    /// [`catalogue::HAIR_COLOURS`].
    pub fn hair(&self) -> Option<usize> {
        (self.hair != 0).then(|| self.hair as usize - 1)
    }

    /// Set the hair colour to the one with id `id`; false when there is none.
    pub fn set_hair(&mut self, id: &str) -> bool {
        match HAIR_COLOURS.iter().position(|h| h.id == id) {
            Some(i) => {
                self.hair = i as u8 + 1;
                true
            }
            None => false,
        }
    }

    /// Not empty, only known accessories, at most one per slot, only known
    /// parts and hair colours: what a log may hold.
    pub fn is_valid(&self) -> bool {
        !self.is_empty()
            && self.accessories & !Accessory::MASK == 0
            && AccessorySlot::ALL
                .into_iter()
                .all(|slot| (self.accessories & Accessory::slot_mask(slot)).count_ones() <= 1)
            && PartSlot::ALL
                .into_iter()
                .all(|s| self.parts[s.index()] as usize <= s.parts().len())
            && self.hair as usize <= HAIR_COLOURS.len()
    }

    /// A spec from a tint and accessories in any order: the first accessory
    /// of each slot wins. `None` when the result is empty.
    pub fn from_parts(tint: Option<[u8; 3]>, accessories: &[Accessory]) -> Option<AvatarSpec> {
        let mut spec = AvatarSpec {
            tint,
            ..AvatarSpec::default()
        };
        for &a in accessories {
            spec.add(a);
        }
        (!spec.is_empty()).then_some(spec)
    }

    /// Add `accessory` unless its slot is taken.
    pub fn add(&mut self, accessory: Accessory) {
        if self.accessories & Accessory::slot_mask(accessory.slot()) == 0 {
            self.accessories |= accessory.bit();
        }
    }

    /// Read the text form (see the module documentation). Returns the spec
    /// (`None`: the default look) and whether the text was malformed.
    pub fn parse(text: &str) -> (Option<AvatarSpec>, bool) {
        let bytes = text.as_bytes();
        if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES || !bytes.iter().all(|&b| is_char(b))
        {
            return (None, true);
        }
        let mut seen: [&[u8]; MAX_AVATAR_FIELDS] = [&[]; MAX_AVATAR_FIELDS];
        let mut seen_count = 0;
        let mut version = None;
        let mut spec = AvatarSpec::default();
        let mut malformed = false;
        // `is_word` admits ASCII only.
        let id = |v: &[u8]| std::str::from_utf8(v).unwrap_or_default().to_owned();
        for field in bytes.split(|&b| b == b',').take(MAX_AVATAR_FIELDS) {
            let Some(colon) = field.iter().position(|&b| b == b':') else {
                return (None, true);
            };
            let (name, value) = (&field[..colon], &field[colon + 1..]);
            if !is_word(name, MAX_NAME_BYTES) {
                return (None, true);
            }
            if seen[..seen_count].contains(&name) {
                continue;
            }
            seen[seen_count] = name;
            seen_count += 1;
            match name {
                b"v" => match parse_version(value) {
                    Some(v) => version = Some(v),
                    None => return (None, true),
                },
                b"tint" => match parse_hex6(value) {
                    Some(rgb) => spec.tint = Some(rgb),
                    None => malformed = true,
                },
                b"acc" => {
                    for v in value.split(|&b| b == b'+').take(MAX_ACCESSORY_IDS) {
                        if !is_word(v, MAX_ID_BYTES) {
                            malformed = true;
                            continue;
                        }
                        if let Some(a) = Accessory::from_id(&id(v)) {
                            spec.add(a);
                        }
                    }
                }
                b"hair" => {
                    if is_word(value, MAX_ID_BYTES) {
                        spec.set_hair(&id(value));
                    } else {
                        malformed = true;
                    }
                }
                _ => {
                    // A part slot; any other name is a later writer's field
                    // (or phase 1's reserved `parts`) and is ignored.
                    if let Some(slot) = PartSlot::from_name(name) {
                        if is_word(value, MAX_ID_BYTES) {
                            spec.set_part(slot, &id(value));
                        } else {
                            malformed = true;
                        }
                    }
                }
            }
        }
        match version {
            None => (None, true),
            Some(1 | 2) => ((!spec.is_empty()).then_some(spec), malformed),
            Some(_) => (None, false),
        }
    }

    /// Append the canonical text form to `out`.
    pub fn write(&self, out: &mut String) {
        use std::fmt::Write as _;
        let _ = write!(out, "v:{AVATAR_VERSION}");
        if let Some([r, g, b]) = self.tint {
            let _ = write!(out, ",tint:{r:02x}{g:02x}{b:02x}");
        }
        let mut first = true;
        for a in self.accessories() {
            out.push_str(if first { ",acc:" } else { "+" });
            out.push_str(a.id());
            first = false;
        }
        for slot in PartSlot::ALL {
            if let Some(i) = self.part(slot) {
                let _ = write!(out, ",{}:{}", slot.name(), PARTS[i].id);
            }
        }
        if let Some(h) = self.hair() {
            let _ = write!(out, ",hair:{}", HAIR_COLOURS[h].id);
        }
    }

    /// The canonical text form.
    pub fn to_text(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }
}

/// The colour a user with tint `tint` is drawn in: `assignUserImage`'s
/// softening of a name colour (`c * 0.6 + 0.4`, then `* 0.9`).
pub fn display_colour(tint: [u8; 3]) -> Vec3 {
    let [r, g, b] = tint;
    let c = Vec3::new(r as f32, g as f32, b as f32) / 255.0;
    let c = c * 0.6 + Vec3::ONE * 0.4;
    c * 0.9
}

/// A user's default face: per [`PartSlot`] an index into
/// [`catalogue::PARTS`], and an index into [`catalogue::HAIR_COLOURS`].
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct DefaultFace {
    pub parts: [u8; PART_SLOTS],
    pub hair: u8,
}

/// Seed of the default face hash: fixed, so `hash-seed` (which reshuffles
/// name colours) does not change faces.
const FACE_SEED: u64 = stream_key(b"avatar.face.v1");

/// The default face of the user named `name`: each slot's part (and the hair
/// colour) is a weighted draw from the frozen pool [`catalogue::FACE_POOL`]
/// by a keyed hash of the name. The same name always gets the same face:
/// adding or reordering catalogue items never changes the pool.
pub fn default_face(name: &str) -> DefaultFace {
    let key = stream_key(name.as_bytes());
    let pick = |counter: u64, pool: &[(u8, u8)]| -> u8 {
        let total: u64 = pool.iter().map(|&(_, w)| w as u64).sum();
        let mut r = keyed_u64(FACE_SEED, key, counter) % total.max(1);
        for &(i, w) in pool {
            if r < w as u64 {
                return i;
            }
            r -= w as u64;
        }
        pool[0].0
    };
    let mut parts = [0; PART_SLOTS];
    for slot in PartSlot::ALL {
        parts[slot.index()] = pick(slot as u64, FACE_POOL[slot.index()]);
    }
    let hair = pick(PART_SLOTS as u64, FACE_POOL[PART_SLOTS]);
    DefaultFace { parts, hair }
}

/// What a user looks like apart from the tint: per [`PartSlot`] the drawn
/// part (an index into [`catalogue::PARTS`]; `None` draws nothing) and the
/// hair colour. `spec` is the user's shown spec (none with `hide=avatars`),
/// `face` its default face when `avatar-faces` is on.
pub fn resolve_parts(
    spec: Option<&AvatarSpec>,
    face: Option<&DefaultFace>,
) -> ([Option<u8>; PART_SLOTS], [u8; 3]) {
    let mut parts = [None; PART_SLOTS];
    for slot in PartSlot::ALL {
        let i = spec
            .and_then(|s| s.part(slot))
            .or_else(|| face.map(|f| f.parts[slot.index()] as usize));
        parts[slot.index()] = i.filter(|&i| PARTS[i].art).map(|i| i as u8);
    }
    let hair = spec
        .and_then(|s| s.hair())
        .or_else(|| face.map(|f| f.hair as usize))
        .unwrap_or(0);
    (parts, HAIR_COLOURS[hair].colour)
}

/// A byte the text form may hold.
fn is_char(b: u8) -> bool {
    (0x21..=0x7e).contains(&b) && !matches!(b, b'%' | b';' | b'|' | b'=')
}

/// `lower *( lower / DIGIT / "-" )`, 1 to `max` bytes.
fn is_word(s: &[u8], max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s[0].is_ascii_lowercase()
        && s.iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// `[1-9][0-9]{0,2}`.
fn parse_version(s: &[u8]) -> Option<u32> {
    if s.is_empty() || s.len() > 3 || s[0] == b'0' || !s.iter().all(u8::is_ascii_digit) {
        return None;
    }
    Some(s.iter().fold(0, |v, &b| v * 10 + u32::from(b - b'0')))
}

fn parse_hex6(s: &[u8]) -> Option<[u8; 3]> {
    if s.len() != 6 {
        return None;
    }
    let digit = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut rgb = [0; 3];
    for (i, out) in rgb.iter_mut().enumerate() {
        *out = (digit(s[2 * i])? << 4) | digit(s[2 * i + 1])?;
    }
    Some(rgb)
}

#[cfg(test)]
mod tests;
