// SPDX-License-Identifier: GPL-3.0-or-later

//! File sleeping (viewer#234).
//!
//! Most files settle: they reach their slot in the directory, their colour
//! and alpha stop changing, their label is gone. From then on
//! `RFile::logic` changes only `pawn.elapsed` (`+= dt`), and the directory's
//! colour sum over those files repeats the same floats. A sleeping file
//! could skip its logic if
//!
//! - its `elapsed` were kept by a *cohort clock*: one `f32` per distinct
//!   `elapsed` value, advanced by the same `+= dt` each frame, so every
//!   member stays bit-identical to what its own clock would have been;
//! - everything that changes a file's inputs woke it first (touch, remove,
//!   hide, new slot, colour, selection, pull-request pin, settle, label
//!   time), and a frame `dt` larger than the one it fell asleep at, or an
//!   idle deadline coming close, woke it too;
//! - a directory whose visible files all slept through the frame, at the
//!   same brightness, kept last frame's colour.
//!
//! Two modes share the bookkeeping:
//!
//! - **Shadow** skips nothing. The reference path still runs every file's
//!   logic; the shadow predicts, for every file it considers asleep, the
//!   state that logic must leave behind, and counts each prediction that
//!   fails. Zero failures over the test logs and tiers is the evidence that
//!   skipping is bit-identical; the counts say how much it saves.
//! - **Skip** does it: a sleeping file's logic does not run and its
//!   `elapsed` is left behind, kept by the cohort clock instead. Its record
//!   (a [`Sleeper`]) sits in its directory, in the same order as the
//!   directory's files, with the colour it adds to the directory's colour
//!   sum: the colour pass reads 36 bytes per sleeping file, in order, and
//!   never loads the file. Every wake writes the clock back before anything
//!   reads `elapsed`, so the file continues exactly where its own logic
//!   would have taken it. While it
//!   sleeps, its colour, alpha and label read `elapsed` only through
//!   `elapsed - last_action >= 1` and `elapsed / fadetime >= 1`, which held
//!   when it fell asleep and stay true for the stale value.

use std::collections::HashMap;

use glam::{Vec2, Vec3};

use crate::dirnode::DirId;
use crate::file::{FileId, RFile, file_dims};
use crate::pawn::Pawn;
use crate::settings::Settings;

/// What the shadow counted since it was enabled.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SleepStats {
    /// File logic calls seen.
    pub file_calls: u64,
    /// Calls on a file the shadow held asleep through the whole call: the
    /// calls a sleeping engine would skip.
    pub asleep_calls: u64,
    /// Files put to sleep.
    pub sleeps: u64,
    /// Wakes by an explicit hook (touch, remove, hide, new slot, …).
    pub wakes_hook: u64,
    /// Wakes because `dt` grew past the one the file fell asleep at.
    pub wakes_dt: u64,
    /// Wakes because the idle-fade deadline came within a second.
    pub wakes_deadline: u64,
    /// Directory colour sums that a sleeping engine would reuse whole.
    pub dir_cached: u64,
    /// Directory colour sums computed.
    pub dir_calls: u64,
    /// Terms (visible files) added into directory colour sums.
    pub dir_terms: u64,
    /// Of those, the terms in a reusable prefix: sleeping files, in the same
    /// order as last frame, at the same brightness, so the partial sum up to
    /// them must repeat last frame's bits.
    pub dir_prefix_terms: u64,
    /// A sleeping file whose inputs changed without a wake hook.
    pub missed_wakes: u64,
    /// A sleeping file whose logic changed more than `elapsed`, expired, or
    /// whose `elapsed` left its cohort clock.
    pub model_errors: u64,
    /// A reusable partial or whole directory colour sum that differed from
    /// the computed one.
    pub dir_errors: u64,
    /// Largest number of live cohort clocks at once.
    pub max_cohorts: u64,
}

impl SleepStats {
    /// The counts since `earlier` (the largest cohort count is kept).
    pub fn since(&self, earlier: &SleepStats) -> SleepStats {
        SleepStats {
            file_calls: self.file_calls - earlier.file_calls,
            asleep_calls: self.asleep_calls - earlier.asleep_calls,
            sleeps: self.sleeps - earlier.sleeps,
            wakes_hook: self.wakes_hook - earlier.wakes_hook,
            wakes_dt: self.wakes_dt - earlier.wakes_dt,
            wakes_deadline: self.wakes_deadline - earlier.wakes_deadline,
            dir_cached: self.dir_cached - earlier.dir_cached,
            dir_calls: self.dir_calls - earlier.dir_calls,
            dir_terms: self.dir_terms - earlier.dir_terms,
            dir_prefix_terms: self.dir_prefix_terms - earlier.dir_prefix_terms,
            missed_wakes: self.missed_wakes - earlier.missed_wakes,
            model_errors: self.model_errors - earlier.model_errors,
            dir_errors: self.dir_errors - earlier.dir_errors,
            max_cohorts: self.max_cohorts,
        }
    }

    /// No prediction failed.
    pub fn exact(&self) -> bool {
        self.missed_wakes == 0 && self.model_errors == 0 && self.dir_errors == 0
    }
}

/// The bits of every field a sleeping file's logic, colour, alpha, label
/// and draw read, except `pawn.elapsed`.
pub(crate) type Fingerprint = [u32; 26];

pub(crate) fn fingerprint(file: &RFile) -> Fingerprint {
    // Destructured without `..`: a new field must be sorted in here or
    // marked as one the check may ignore, or this does not compile.
    let RFile {
        pawn,
        file_colour,
        touch_colour,
        dir,
        removed_timestamp: _,
        forced_removal,
        expired,
        removing,
        pr_key: _,
        pr_generation: _,
        pr_pinned,
        keep: _,
        fade_start,
        last_action,
        radius: _,
        dest,
        distance,
        path: _,
        fullpath: _,
        ext: _,
    } = file;
    let Pawn {
        pos,
        shadow_offset: _,
        name: _,
        namewidth: _,
        accel,
        speed,
        elapsed: _,
        fadetime,
        nametime,
        name_interval,
        namecol: _,
        shadow: _,
        hidden,
        tagid: _,
        mouseover: _,
        selected,
        size,
        graphic_ratio,
        dims,
        quad_item_bounds: _,
    } = pawn;
    [
        pos.x.to_bits(),
        pos.y.to_bits(),
        accel.x.to_bits(),
        accel.y.to_bits(),
        speed.to_bits(),
        fadetime.to_bits(),
        nametime.to_bits(),
        name_interval.to_bits(),
        size.to_bits(),
        graphic_ratio.to_bits(),
        dims.x.to_bits(),
        dims.y.to_bits(),
        u32::from(*hidden) | u32::from(*selected) << 1,
        dest.x.to_bits(),
        dest.y.to_bits(),
        distance.to_bits(),
        fade_start.to_bits(),
        last_action.to_bits(),
        u32::from(*expired)
            | u32::from(*removing) << 1
            | u32::from(*forced_removal) << 2
            | u32::from(*pr_pinned) << 3,
        file_colour.x.to_bits(),
        file_colour.y.to_bits(),
        file_colour.z.to_bits(),
        touch_colour.x.to_bits(),
        touch_colour.y.to_bits(),
        touch_colour.z.to_bits(),
        dir.map_or(u32::MAX, |d| d.index),
    ]
}

/// [`FileRec::cohort`] of a file that is awake.
const AWAKE: u32 = u32::MAX;

/// Per file slot, 16 bytes.
#[derive(Clone, Copy, Debug)]
struct FileRec {
    generation: u32,
    /// The cohort clock it sleeps on, or [`AWAKE`].
    cohort: u32,
    /// The `dt` of the frame it fell asleep in: a step of at most this size
    /// moves nothing.
    sleep_dt: f32,
    /// Wake once the cohort clock reaches this (idle fade a second ahead).
    deadline: f32,
}

impl Default for FileRec {
    fn default() -> Self {
        FileRec {
            generation: 0,
            cohort: AWAKE,
            sleep_dt: 0.0,
            deadline: 0.0,
        }
    }
}

/// Skip mode: one file's sleep record, kept by its directory in
/// `DirNode::sleepers`, parallel to `DirNode::files`. 36 bytes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Sleeper {
    /// The cohort clock it sleeps on, or [`AWAKE`].
    cohort: u32,
    /// The `dt` of the frame it fell asleep in.
    sleep_dt: f32,
    /// Wake once the cohort clock reaches this.
    deadline: f32,
    /// `RFile::colour()` when it fell asleep: what it adds to its
    /// directory's colour sum (times the brightness, with alpha 1) for as
    /// long as it sleeps.
    colour: [f32; 3],
    /// `pawn.pos` when it fell asleep; it does not move while it sleeps.
    pos: [f32; 2],
    /// Its view while it sleeps is one plain disc: no proposal (`pr_key`),
    /// no file label (selected, or `label_alpha()` is `None`) and the
    /// file dims. Its inputs wake the file when they change.
    plain_view: bool,
}

const _: () = assert!(std::mem::size_of::<Sleeper>() == 36);

impl Sleeper {
    pub(crate) const AWAKE: Sleeper = Sleeper {
        cohort: AWAKE,
        sleep_dt: 0.0,
        deadline: 0.0,
        colour: [0.0; 3],
        pos: [0.0; 2],
        plain_view: false,
    };

    pub(crate) fn is_asleep(&self) -> bool {
        self.cohort != AWAKE
    }

    /// A sleeping file's disc, when it is a plain one: its position in its
    /// directory and its colour. Its alpha is 1 and its size the file dims.
    pub(crate) fn plain_view(&self) -> Option<(Vec2, Vec3)> {
        (self.cohort != AWAKE && self.plain_view)
            .then(|| (Vec2::from_array(self.pos), Vec3::from_array(self.colour)))
    }

    #[cfg(test)]
    pub(crate) fn cohort_id(&self) -> Option<u32> {
        (self.cohort != AWAKE).then_some(self.cohort)
    }
}

/// What [`FileSleep::check`] found for a file before its logic.
pub(crate) enum Check {
    /// It sleeps through this frame: skip its logic, add this colour.
    Asleep(Vec3),
    /// It just woke: give it this `elapsed`, then run its logic.
    Woke(f32),
    /// It was awake.
    Awake,
}

/// After `RFile::logic` ran: the idle deadline the file sleeps until, if it
/// settled. `pos`: its position before the call.
fn settled(file: &RFile, pos: [u32; 2], expired: bool, settings: &Settings) -> Option<f32> {
    let p = &file.pawn;
    let settled = !p.hidden
        && !expired
        && !file.expired
        && file.fade_start < 0.0
        && p.name_interval <= 0.0
        && p.base_alpha() == 1.0
        && p.elapsed - file.last_action >= 1.0
        && pos == [p.pos.x.to_bits(), p.pos.y.to_bits()];
    if !settled {
        return None;
    }
    if settings.file_idle_time > 0.0 && !file.pr_pinned {
        let d = file.last_action + settings.file_idle_time - 1.0;
        (p.elapsed < d).then_some(d)
    } else {
        Some(f32::INFINITY)
    }
}

/// One visible file's term in a directory colour sum: the file, whether it
/// slept through the frame, and the partial sum after adding it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Term {
    pub(crate) file: u32,
    pub(crate) asleep: bool,
    pub(crate) partial: [u32; 4],
}

#[derive(Clone, Debug, Default)]
struct DirRec {
    generation: u32,
    brightness: u32,
    terms: Vec<Term>,
    col: [u32; 4],
}

/// Per-call scratch between [`FileSleep::before`] and
/// [`FileSleep::after`].
#[derive(Clone, Copy, Debug)]
pub(crate) struct Before {
    asleep: bool,
    pos: [u32; 2],
}

#[derive(Clone, Debug, Default)]
pub(crate) struct FileSleep {
    /// Skip sleeping files' logic, rather than only watching it.
    skip: bool,
    /// Shadow mode: per file slot.
    files: Vec<FileRec>,
    /// Skip mode: per file slot, its index in its directory's files (and
    /// sleepers), while that directory keeps sleepers.
    slots: Vec<u32>,
    /// Shadow mode: each sleeping file's fingerprint when it fell asleep.
    fps: Vec<Fingerprint>,
    dirs: Vec<DirRec>,
    clocks: Vec<f32>,
    /// Each clock before this frame's `+= dt`.
    prev: Vec<f32>,
    members: Vec<u32>,
    free: Vec<u32>,
    in_free: Vec<bool>,
    by_bits: HashMap<u32, u32>,
    idle_time: Option<f32>,
    /// Between [`FileSleep::begin_frame`] and [`FileSleep::end_frame`]: the
    /// clocks are a step ahead of the files not yet walked, so a hook wake
    /// there would write a clock the file's own logic then advances again.
    /// Checked in debug builds.
    in_frame: bool,
    /// Scratch for [`crate::dirnode`]'s colour terms.
    pub(crate) terms: Vec<Term>,
    pub(crate) stats: SleepStats,
}

impl FileSleep {
    /// Shadow mode: watch, skip nothing.
    pub(crate) fn shadow() -> Self {
        Self::with_mode(false)
    }

    /// Skip mode: sleeping files' logic does not run. Their records are
    /// in their directories (`DirNode::sleepers`).
    pub(crate) fn skipping() -> Self {
        Self::with_mode(true)
    }

    /// Room for the cohorts a small scene has. A larger one grows the
    /// cohort storage until its count peaks (under 3000 on the 100k and 1M
    /// tiers); after that a frame does not allocate.
    fn with_mode(skip: bool) -> Self {
        const COHORTS: usize = 64;
        FileSleep {
            skip,
            clocks: Vec::with_capacity(COHORTS),
            prev: Vec::with_capacity(COHORTS),
            members: Vec::with_capacity(COHORTS),
            free: Vec::with_capacity(COHORTS),
            in_free: Vec::with_capacity(COHORTS),
            by_bits: HashMap::with_capacity(COHORTS),
            ..FileSleep::default()
        }
    }

    pub(crate) fn skips(&self) -> bool {
        self.skip
    }

    /// Forget every file and directory (tree reset), keeping the mode, the
    /// counts and the room.
    pub(crate) fn clear(&mut self) {
        self.files.clear();
        self.slots.clear();
        self.fps.clear();
        self.dirs.clear();
        self.clocks.clear();
        self.prev.clear();
        self.members.clear();
        self.free.clear();
        self.in_free.clear();
        self.by_bits.clear();
        self.idle_time = None;
        self.in_frame = false;
        self.terms.clear();
    }

    /// Records for every file slot the tree has room for, so that a file
    /// added later in the frame does not allocate here unless the tree's
    /// own arena did.
    pub(crate) fn reserve_files(&mut self, slots: usize) {
        if self.skip {
            if self.slots.len() < slots {
                self.slots.resize(slots, 0);
            }
        } else if self.files.len() < slots {
            self.files.resize(slots, FileRec::default());
        }
    }

    /// Skip mode: `f`'s index in its directory's files.
    pub(crate) fn slot(&self, f: FileId) -> usize {
        self.slots
            .get(f.index as usize)
            .map_or(usize::MAX, |&i| i as usize)
    }

    pub(crate) fn set_slot(&mut self, f: FileId, i: usize) {
        let k = f.index as usize;
        if self.slots.len() <= k {
            self.slots.resize(k + 1, 0);
        }
        self.slots[k] = i as u32;
    }

    fn rec(&mut self, f: FileId) -> &mut FileRec {
        let i = f.index as usize;
        if self.files.len() <= i {
            self.files.resize_with(i + 1, FileRec::default);
        }
        let rec = &mut self.files[i];
        if rec.generation != f.generation {
            if rec.cohort != AWAKE {
                self.members[rec.cohort as usize] -= 1;
                rec.cohort = AWAKE;
            }
            rec.generation = f.generation;
        }
        rec
    }

    /// The cohort clock `f` sleeps on: its `elapsed`, as its own logic
    /// would have left it.
    #[cfg(test)]
    pub(crate) fn clock_of(&self, f: FileId) -> Option<f32> {
        let rec = self.files.get(f.index as usize)?;
        (rec.generation == f.generation && rec.cohort != AWAKE)
            .then(|| self.clocks[rec.cohort as usize])
    }

    /// Wake `f`, if asleep, and give it back its `elapsed` from the cohort
    /// clock: the clock before this frame's step when `advanced` (the file's
    /// own logic is about to run), the current one otherwise. Skip mode
    /// writes it into `elapsed`; shadow mode checks that `elapsed` holds it,
    /// bit for bit, when `check`, and counts a model error if not. Returns
    /// whether it slept.
    fn put_awake(&mut self, f: FileId, elapsed: &mut f32, advanced: bool, check: bool) -> bool {
        debug_assert!(!self.skip, "skip mode keeps its records in the directories");
        let Some(rec) = self.files.get_mut(f.index as usize) else {
            return false;
        };
        if rec.generation != f.generation || rec.cohort == AWAKE {
            return false;
        }
        let c = rec.cohort as usize;
        rec.cohort = AWAKE;
        self.members[c] -= 1;
        let clock = if advanced {
            self.prev[c]
        } else {
            self.clocks[c]
        };
        if check && clock.to_bits() != elapsed.to_bits() {
            self.stats.model_errors += 1;
        }
        true
    }

    /// A hook: something is about to change this file's inputs (or just
    /// did, without reading `elapsed`). Hooks run between frames, or in a
    /// frame after the file's own logic, so its clock matches `elapsed`.
    /// Shadow mode only: skip mode wakes through the directory's record
    /// ([`FileSleep::wake_sleeper`], via `DirTree::wake_file`).
    pub(crate) fn wake(&mut self, f: FileId, elapsed: &mut f32) {
        debug_assert!(!self.skip, "skip mode wakes through DirTree::wake_file");
        debug_assert!(!self.in_frame, "a wake hook ran inside the file walk");
        if self.put_awake(f, elapsed, false, true) {
            self.stats.wakes_hook += 1;
        }
    }

    /// Whether `file_idle_time` differs from the last frame's (every
    /// sleeping file's deadline moves: the caller wakes them all).
    pub(crate) fn idle_time_changed(&mut self, settings: &Settings) -> bool {
        let changed = self.idle_time.is_some_and(|t| t != settings.file_idle_time);
        self.idle_time = Some(settings.file_idle_time);
        changed
    }

    /// Advance every cohort clock by `dt`, as each member's own
    /// `elapsed += dt` would.
    pub(crate) fn begin_frame(&mut self, dt: f32) {
        self.in_frame = true;
        self.by_bits.clear();
        self.prev.clone_from(&self.clocks);
        let mut live = 0;
        for c in 0..self.clocks.len() {
            if self.members[c] == 0 {
                if !self.in_free[c] {
                    self.in_free[c] = true;
                    self.free.push(c as u32);
                }
                continue;
            }
            live += 1;
            self.clocks[c] += dt;
            self.by_bits.insert(self.clocks[c].to_bits(), c as u32);
        }
        self.stats.max_cohorts = self.stats.max_cohorts.max(live);
    }

    /// The file walk is over: hooks may wake files again.
    pub(crate) fn end_frame(&mut self) {
        self.in_frame = false;
    }

    fn cohort_for(&mut self, elapsed: f32) -> u32 {
        if let Some(&c) = self.by_bits.get(&elapsed.to_bits()) {
            self.members[c as usize] += 1;
            return c;
        }
        let c = match self.free.pop() {
            Some(c) => {
                self.clocks[c as usize] = elapsed;
                self.members[c as usize] = 1;
                self.in_free[c as usize] = false;
                c
            }
            None => {
                self.clocks.push(elapsed);
                self.prev.push(elapsed);
                self.members.push(1);
                self.in_free.push(false);
                (self.clocks.len() - 1) as u32
            }
        };
        self.by_bits.insert(elapsed.to_bits(), c);
        c
    }

    /// Before `RFile::logic`: wake on a grown `dt` or a near deadline, and
    /// check that nothing changed a sleeping file behind the hooks' back.
    pub(crate) fn before(&mut self, f: FileId, file: &mut RFile, dt: f32) -> Before {
        debug_assert!(!self.skip);
        self.stats.file_calls += 1;
        let pos = [file.pawn.pos.x.to_bits(), file.pawn.pos.y.to_bits()];
        let rec = *self.rec(f);
        if rec.cohort == AWAKE {
            return Before { asleep: false, pos };
        }
        let same = self.fps[f.index as usize] == fingerprint(file);
        let clock = self.clocks[rec.cohort as usize];
        let elapsed = &mut file.pawn.elapsed;
        if !same {
            self.stats.missed_wakes += 1;
            self.put_awake(f, elapsed, true, false);
        } else if dt > rec.sleep_dt {
            self.stats.wakes_dt += 1;
            self.put_awake(f, elapsed, true, true);
        } else if clock >= rec.deadline {
            self.stats.wakes_deadline += 1;
            self.put_awake(f, elapsed, true, true);
        } else {
            return Before { asleep: true, pos };
        }
        Before { asleep: false, pos }
    }

    /// Skip mode, before `RFile::logic`: whether the file of `sl` sleeps
    /// through this frame. A grown `dt` or a near deadline wakes it, with
    /// the `elapsed` its logic would have left it last frame.
    #[inline]
    pub(crate) fn check(&mut self, sl: &mut Sleeper, dt: f32) -> Check {
        debug_assert!(self.skip);
        self.stats.file_calls += 1;
        if sl.cohort == AWAKE {
            return Check::Awake;
        }
        let c = sl.cohort as usize;
        if dt > sl.sleep_dt {
            self.stats.wakes_dt += 1;
        } else if self.clocks[c] >= sl.deadline {
            self.stats.wakes_deadline += 1;
        } else {
            self.stats.asleep_calls += 1;
            return Check::Asleep(Vec3::from_array(sl.colour));
        }
        sl.cohort = AWAKE;
        self.members[c] -= 1;
        Check::Woke(self.prev[c])
    }

    /// Skip mode, a hook: wake the file of `sl`, if asleep, and write its
    /// clock back into `elapsed`.
    pub(crate) fn wake_sleeper(&mut self, sl: &mut Sleeper, elapsed: &mut f32) {
        debug_assert!(!self.in_frame, "a wake hook ran inside the file walk");
        if sl.cohort == AWAKE {
            return;
        }
        let c = sl.cohort as usize;
        sl.cohort = AWAKE;
        self.members[c] -= 1;
        *elapsed = self.clocks[c];
        self.stats.wakes_hook += 1;
    }

    /// Every cohort's member count equals the files sleeping on it:
    /// `dir_counts` for skip mode (counted from the directories' records),
    /// the per-file records for shadow mode.
    #[cfg(test)]
    pub(crate) fn assert_members(&self, dir_counts: Option<&HashMap<u32, u32>>, ctx: &str) {
        let counts = match dir_counts {
            Some(counts) => {
                assert!(
                    self.files.is_empty(),
                    "{ctx}: skip mode keeps no per-file records"
                );
                counts.clone()
            }
            None => {
                let mut counts = HashMap::new();
                for rec in &self.files {
                    if rec.cohort != AWAKE {
                        *counts.entry(rec.cohort).or_insert(0) += 1;
                    }
                }
                counts
            }
        };
        assert!(
            counts.keys().all(|&c| (c as usize) < self.members.len()),
            "{ctx}"
        );
        for (c, &m) in self.members.iter().enumerate() {
            let want = counts.get(&(c as u32)).copied().unwrap_or(0);
            assert_eq!(m, want, "{ctx}: members of cohort {c}");
        }
    }

    /// Skip mode: the `elapsed` the file of `sl` would have, if asleep.
    #[cfg(test)]
    pub(crate) fn clock_of_sleeper(&self, sl: &Sleeper) -> Option<f32> {
        sl.is_asleep().then(|| self.clocks[sl.cohort as usize])
    }

    /// Skip mode, after `RFile::logic` ran: put the file to sleep in `sl`
    /// if it settled. `pos`: its position before the call.
    pub(crate) fn sleep_in(
        &mut self,
        sl: &mut Sleeper,
        file: &RFile,
        pos: [u32; 2],
        expired: bool,
        dt: f32,
        settings: &Settings,
    ) {
        let Some(deadline) = settled(file, pos, expired, settings) else {
            return;
        };
        *sl = Sleeper {
            cohort: self.cohort_for(file.pawn.elapsed),
            sleep_dt: dt,
            deadline,
            colour: file.colour().to_array(),
            pos: file.pawn.pos.to_array(),
            plain_view: file.pr_key.is_none()
                && (file.pawn.selected || file.label_alpha().is_none())
                && file.pawn.dims == file_dims(),
        };
        self.stats.sleeps += 1;
    }

    /// After `RFile::logic`: check a sleeping file's prediction, or put an
    /// awake one to sleep. Returns whether the file slept through the call.
    pub(crate) fn after(
        &mut self,
        f: FileId,
        file: &RFile,
        before: Before,
        expired: bool,
        dt: f32,
        settings: &Settings,
    ) -> bool {
        if before.asleep {
            let i = f.index as usize;
            let clock = self.clocks[self.files[i].cohort as usize];
            if expired
                || self.fps[i] != fingerprint(file)
                || clock.to_bits() != file.pawn.elapsed.to_bits()
            {
                self.stats.model_errors += 1;
                let mut elapsed = file.pawn.elapsed;
                self.put_awake(f, &mut elapsed, false, false);
                return false;
            }
            self.stats.asleep_calls += 1;
            return true;
        }
        self.fall_asleep(f, file, before.pos, expired, dt, settings);
        false
    }

    /// Shadow mode, after `RFile::logic` ran: put the file to sleep if it
    /// settled. `pos`: its position before the call.
    fn fall_asleep(
        &mut self,
        f: FileId,
        file: &RFile,
        pos: [u32; 2],
        expired: bool,
        dt: f32,
        settings: &Settings,
    ) {
        debug_assert!(!self.skip);
        let Some(deadline) = settled(file, pos, expired, settings) else {
            return;
        };
        let cohort = self.cohort_for(file.pawn.elapsed);
        let i = f.index as usize;
        if self.fps.len() <= i {
            self.fps.resize(i + 1, [0; 26]);
        }
        self.fps[i] = fingerprint(file);
        let rec = self.rec(f);
        rec.cohort = cohort;
        rec.sleep_dt = dt;
        rec.deadline = deadline;
        self.stats.sleeps += 1;
    }

    /// After a directory's colour sum. The sum runs in file order, so the
    /// partial sum after the first k terms repeats last frame's bits when
    /// those k files are the same, all slept through the frame, and the
    /// brightness the sum starts from is the same. Check that, and count
    /// the terms such a prefix would save.
    pub(crate) fn dir_colour(&mut self, d: DirId, brightness: f32, terms: &[Term], col: [f32; 4]) {
        self.stats.dir_calls += 1;
        self.stats.dir_terms += terms.len() as u64;
        let i = d.index as usize;
        if self.dirs.len() <= i {
            self.dirs.resize_with(i + 1, DirRec::default);
        }
        let rec = &mut self.dirs[i];
        let col = col.map(f32::to_bits);
        if rec.generation == d.generation && rec.brightness == brightness.to_bits() {
            let mut prefix = 0;
            for (now, then) in terms.iter().zip(&rec.terms) {
                if !(now.asleep && then.asleep && now.file == then.file) {
                    break;
                }
                if now.partial != then.partial {
                    self.stats.dir_errors += 1;
                    break;
                }
                prefix += 1;
            }
            self.stats.dir_prefix_terms += prefix as u64;
            if !terms.is_empty() && prefix == terms.len() && prefix == rec.terms.len() {
                if rec.col == col {
                    self.stats.dir_cached += 1;
                } else {
                    self.stats.dir_errors += 1;
                }
            }
        }
        rec.generation = d.generation;
        rec.brightness = brightness.to_bits();
        rec.terms.clear();
        rec.terms.extend_from_slice(terms);
        rec.col = col;
    }
}
