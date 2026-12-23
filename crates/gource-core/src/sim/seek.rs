// SPDX-License-Identifier: GPL-3.0-or-later

//! Seeking that keeps the scene. Not from Gource, whose `seekTo`
//! ([`Simulation::seek_to`], still what a start position and a loop do)
//! empties the scene and plays on from the new position, so that a seek to
//! the middle of a history shows none of the files it has by then.
//!
//! [`Simulation::seek`] works out from the log which files a run played up to
//! the target would have, then adds and removes only those that differ from
//! the ones on screen. Everything else stays where it is: directories keep
//! their place, the people busy at the time their position, the camera its view,
//! and a paused run stays paused. What is new appears at once, in its place in the directory,
//! and [`Simulation::settle`] lets the directories find room.
//!
//! A position is a share of the run's playback time ([`crate::pace::Timeline`]),
//! not of the log's bytes: a first commit of ten thousand files is most of
//! some logs and an instant of their run.

use std::collections::BTreeSet;

use super::{PlaybackPass, Simulation};
use crate::events::{ChangeKind, EventLog, FileChange, PrPayload, StrId};
use crate::pace::Timeline;
use crate::tree::FileId;
use crate::user::UserId;

#[path = "record_prepare.rs"]
mod record_prepare;
pub use record_prepare::RecordPreparation;

/// Seconds a layout tick after a seek advances the directories: the longest
/// tick Gource simulates (1/60 s at `time-scale` 4).
const SETTLE_DT: f32 = 1.0 / 15.0;
/// Layout ticks after a seek that moved files, and how many more when every
/// directory is new.
const SETTLE_TICKS: f32 = 15.0;
const SETTLE_TICKS_NEW: f32 = 75.0;

/// What [`Timeline`] depends on.
#[derive(Copy, Clone, Debug, PartialEq)]
pub(super) struct TimelineKey {
    commits: usize,
    days_per_second: f32,
    auto_skip_seconds: f32,
    start: i64,
    stop: i64,
    hide_pull_requests: bool,
}

/// A path's last state in the part of the log before a seek's target.
#[derive(Copy, Clone, Default)]
struct PathState {
    seen: bool,
    alive: bool,
    /// The play that last touched it.
    touched: u32,
    /// The change that gave it its colour.
    play: u32,
    change: u32,
}

/// A file that exists at the target.
struct Wanted {
    change: FileChange,
    /// Seconds of playback since it was last touched.
    idle: f32,
}

impl Simulation {
    /// Initialise a fresh run's `start-position` with the files that exist
    /// there. Opt-in for recording: ordinary Gource start/loop semantics
    /// stay unchanged. The position still maps to log bytes, not playback
    /// time, and the next commit starts the output clock as usual.
    ///
    /// Uses the same filtered prefix reconstruction as [`Self::seek`],
    /// without replaying actions or advancing runtime. Call [`Self::settle`]
    /// before the first output tick to lay out the reconstructed tree.
    pub fn reconstruct_start_position(&mut self, log: &EventLog) {
        if self.initialised || self.settings.start_position <= 0.0 || !log.is_complete() {
            return;
        }
        if !self.try_init(log) {
            return;
        }
        let cursor = self.cursor;
        let timeline = self.timeline(log);
        let next = timeline
            .plays()
            .partition_point(|p| (p.commit as usize) < cursor);
        let seconds = timeline
            .plays()
            .get(next)
            .map_or(timeline.length(), |p| p.at);
        let wanted = self.files_at(log, next, seconds);
        self.show_files(log, &wanted);
        // repo-areas: drop the cells of areas whose nodes are gone; the
        // rest stay until the next layout (a paused seek that changes no
        // file runs none)
        let dirs = &self.tree.dirs;
        self.tree.areas.slots.retain(|slot| dirs.contains(slot.dir));
    }

    /// The commits a run plays and when. Kept until something it depends on
    /// changes; filters only change with a restart, which starts over.
    pub(super) fn timeline(&mut self, log: &EventLog) -> &Timeline {
        let key = TimelineKey {
            commits: log.commit_count(),
            days_per_second: self.settings.days_per_second,
            auto_skip_seconds: self.settings.auto_skip_seconds,
            start: self.settings.start_timestamp,
            stop: self.settings.stop_timestamp,
            hide_pull_requests: self.settings.hide_pull_requests,
        };
        if self.timeline_key != Some(key) {
            let commits = self.played_commits(log);
            // Gource stops at the first visible commit past stop-date. The
            // log may be out of order, so check the suffix once per timeline
            // before treating its last play as the end of the selection.
            self.timeline_clipped = key.stop != 0
                && commits.last().is_some_and(|&(last, _)| {
                    (last + 1..key.commits).any(|i| {
                        let time = log.commit(i).timestamp;
                        (key.start == 0 || time >= key.start)
                            && time <= key.stop
                            && self.visible_commit(log, i)
                    })
                });
            self.timeline = Timeline::new(
                commits,
                1.0 / f64::from(key.days_per_second).max(1e-9),
                f64::from(key.auto_skip_seconds),
            );
            self.timeline_key = Some(key);
        }
        &self.timeline
    }

    /// The commits this simulation plays of what has arrived, and their times.
    pub(super) fn played_commits(&mut self, log: &EventLog) -> Vec<(usize, i64)> {
        let (start, stop) = (self.settings.start_timestamp, self.settings.stop_timestamp);
        let mut commits = Vec::with_capacity(log.commit_count());
        for index in 0..log.commit_count() {
            let time = log.commit(index).timestamp;
            if start != 0 && commits.is_empty() && time < start {
                continue;
            }
            if !self.visible_commit(log, index) {
                continue;
            }
            if stop != 0 && time > stop {
                break;
            }
            commits.push((index, time));
        }
        commits
    }

    /// Show the run at `fraction` of its playback time, as if it had been
    /// played up to there, and go on from there. Only a complete log can be
    /// seeked.
    pub fn seek(&mut self, log: &EventLog, fraction: f64) {
        if !log.is_complete() || (!self.initialised && !self.try_init(log)) {
            return;
        }
        let timeline = self.timeline(log);
        if timeline.plays().is_empty() {
            return;
        }
        let seconds = timeline.length() * fraction.clamp(0.0, 1.0);
        let next = timeline.find(seconds);
        let clock = timeline.clock(next, seconds);
        let cursor = timeline.plays()[next].commit as usize;
        let last = timeline.plays()[next.saturating_sub(1)].time;

        self.playback_pass = if fraction <= 0.0 {
            PlaybackPass::Waiting
        } else {
            PlaybackPass::Skipped
        };
        self.pending_start_position = false;
        self.stop_position_reached = false;
        self.app_finished = false;
        if let Some(t) = self.base_file_idle_time.take() {
            self.settings.file_idle_time = t;
        }
        self.commit_queue.clear();
        self.cursor = cursor;
        self.last_percent = 0.0;
        self.currtime = clock;
        self.lasttime = last;
        self.subseconds = 0.0;
        self.idle_time = 0.0;
        self.keep_users(log, next, seconds);

        let wanted = self.files_at(log, next, seconds);
        self.show_files(log, &wanted);
        // repo-areas: drop the cells of areas whose nodes are gone; the
        // rest stay until the next layout (a paused seek that changes no
        // file runs none)
        let dirs = &self.tree.dirs;
        self.tree.areas.slots.retain(|slot| dirs.contains(slot.dir));

        self.reset_played();
        self.count_prefix(log);
        self.update_time(clock);
    }

    /// Keep the people who were busy shortly before the target, with nothing
    /// left to do. The others come when their next commit plays, as ever.
    fn keep_users(&mut self, log: &EventLog, next: usize, seconds: f64) {
        let since = seconds - f64::from(self.settings.user_idle_time + self.settings.max_file_lag);
        let busy: BTreeSet<&str> = self.timeline.plays()[..next]
            .iter()
            .rev()
            .take_while(|play| play.at >= since)
            .map(|play| log.str(log.commit(play.commit as usize).user))
            .collect();
        let gone: Vec<UserId> = self
            .user_map
            .iter()
            .filter(|(name, _)| !busy.contains(name.as_str()))
            .map(|(_, &id)| id)
            .collect();
        for id in gone {
            self.delete_user(id);
        }
        for (_, user) in self.users.iter_mut() {
            user.clear_actions();
        }
    }

    /// The files a run has when play `next` is the next one, oldest first.
    fn files_at(&mut self, log: &EventLog, next: usize, seconds: f64) -> Vec<Wanted> {
        let timeline = std::mem::take(&mut self.timeline);
        let plays = &timeline.plays()[..next];
        let max_files = self.settings.max_files.max(0) as usize;
        let mut paths = vec![PathState::default(); log.string_count()];
        let mut order: Vec<StrId> = Vec::new();
        let mut alive = 0;
        // repo-areas: the areas in the order playback gives them
        let areas = self
            .settings
            .repo_areas
            .then(|| self.area_order_prefix(log, self.cursor));

        for (p, play) in plays.iter().enumerate() {
            let index = play.commit as usize;
            let first = log.records()[index].first_change as usize;
            for (c, change) in log.commit(index).changes.iter().enumerate() {
                if matches!(log.pr_change(first + c), Some(PrPayload::Lifecycle(_)))
                    || !self.filters.file_passes(log, change.path)
                {
                    continue;
                }
                let path = log.str(change.path);
                if path.ends_with('/') {
                    // deleting a directory deletes every file beneath it
                    if change.kind == ChangeKind::Delete {
                        for &id in &order {
                            let state = &mut paths[id.0 as usize];
                            if state.alive && log.str(id).starts_with(path) {
                                state.alive = false;
                                alive -= 1;
                            }
                        }
                    }
                    continue;
                }
                let state = &mut paths[change.path.0 as usize];
                if change.kind == ChangeKind::Delete {
                    if state.alive {
                        state.alive = false;
                        alive -= 1;
                    }
                    continue;
                }
                state.touched = p as u32;
                if state.alive && change.kind == ChangeKind::Add {
                    continue;
                }
                if !state.alive {
                    if max_files > 0 && alive >= max_files {
                        continue;
                    }
                    state.alive = true;
                    alive += 1;
                    if !state.seen {
                        state.seen = true;
                        order.push(change.path);
                    }
                }
                (state.play, state.change) = (p as u32, c as u32);
            }
        }

        let idle_limit = self.settings.file_idle_time;
        let wanted = order
            .into_iter()
            .filter_map(|id| {
                let state = paths[id.0 as usize];
                let idle = (seconds - plays[state.touched as usize].at) as f32;
                (state.alive && !(idle_limit > 0.0 && idle > idle_limit)).then(|| Wanted {
                    change: log
                        .commit(plays[state.play as usize].commit as usize)
                        .changes[state.change as usize],
                    idle,
                })
            })
            .collect();
        self.timeline = timeline;
        if let Some(areas) = areas {
            self.tree.areas.replace_order(areas);
        }
        wanted
    }

    /// Make `wanted` (and the pull requests open at the cursor) the files on
    /// screen.
    fn show_files(&mut self, log: &EventLog, wanted: &[Wanted]) {
        let dirs_before = self.tree.dir_count();
        self.tree.begin_bulk();
        // The queue of files that faded out: those wanted again stay.
        self.tree.removed_files.clear();

        let mut shown = Vec::new();
        let mut blocked = Vec::new();
        for file in wanted {
            match self.tree.find_file(log.str(file.change.path)) {
                Some(id) => {
                    if self.keep_file(log, id, file) {
                        shown.push(id);
                    }
                }
                None => match self.show_file(log, file) {
                    Some(id) => shown.push(id),
                    None => blocked.push(file),
                },
            }
        }

        self.pr.clear();
        self.pr_receipts.clear();
        let pull_requests_before = self.pr_files.len();
        if log.has_pr() {
            self.fold_pr_prefix(log, self.cursor);
        }

        // After the files that are new, so that a directory losing all of its
        // own and getting others keeps its place.
        let gone: Vec<FileId> = self
            .tree
            .file_map
            .values()
            .copied()
            .filter(|&id| {
                let file = &mut self.tree.files[id];
                let keep = match file.pr_key {
                    Some(key) => self.pr.node(key).is_some_and(|node| node.is_open()),
                    None => file.keep,
                };
                file.keep = false;
                !keep
            })
            .collect();
        for &id in &gone {
            self.erase_file(id);
        }
        // What the files now gone left no room for: a directory of the same
        // name, or the file limit.
        for file in blocked {
            if let Some(id) = self.show_file(log, file) {
                self.tree.files[id].keep = false;
                shown.push(id);
            }
        }

        let dirs_new = self.tree.end_bulk(&shown);
        let changed = !shown.is_empty()
            || !gone.is_empty()
            || dirs_new > 0
            || self.pr_files.len() != pull_requests_before;
        if changed {
            let dirs = self.tree.dir_count().max(1);
            let dirs_gone = (dirs_before + dirs_new).saturating_sub(dirs);
            let share = ((dirs_new + dirs_gone) as f32 / dirs as f32).min(1.0);
            self.settle_ticks = (SETTLE_TICKS + SETTLE_TICKS_NEW * share) as u32;
        }
        if self.file_cap > 0 {
            self.reseed_file_cap(log, wanted);
        }
    }

    /// The display cap's order after a seek (`sim/live.rs`): the files now
    /// shown, least recently changed first, so the next frames trim the
    /// oldest down to the cap and new files keep their place.
    fn reseed_file_cap(&mut self, log: &EventLog, wanted: &[Wanted]) {
        let mut order: Vec<(f32, FileId)> = wanted
            .iter()
            .filter_map(|w| {
                self.tree
                    .find_file(log.str(w.change.path))
                    .map(|id| (w.idle, id))
            })
            .collect();
        // Most idle first; a stable sort keeps the history's order on ties.
        order.sort_by(|a, b| b.0.total_cmp(&a.0));
        self.cap_queue.clear();
        self.cap_touches.clear();
        for (_, id) in order {
            self.cap_touch(id);
        }
    }

    /// Add a file to the tree, there already.
    fn show_file(&mut self, log: &EventLog, file: &Wanted) -> Option<FileId> {
        let id = self.add_file(log, &file.change)?;
        self.tree.files[id].keep = true;
        self.tree.set_file_hidden(id, false);
        self.tree.files[id].settle(file.idle);
        Some(id)
    }

    /// Keep a file on screen, and tell whether it only appears now: it was
    /// still waiting for its beam.
    fn keep_file(&mut self, log: &EventLog, id: FileId, wanted: &Wanted) -> bool {
        if self.tree.files[id].pr_key.is_some() {
            return false;
        }
        let colour = self.change_colour(log, &wanted.change);
        let hidden = self.tree.files[id].is_hidden();
        self.tree.set_file_hidden(id, false);
        let file = &mut self.tree.files[id];
        file.set_file_colour(colour);
        file.keep = true;
        file.settle(wanted.idle);
        hidden
    }

    /// Run one layout tick of those owed since the last seek, at most one a
    /// call so that the host can spread them over frames. False when none is.
    pub fn settle(&mut self) -> bool {
        if self.settle_ticks == 0 {
            return false;
        }
        self.settle_ticks -= 1;
        self.update_bounds();
        self.tree.interact_dirs();
        self.tree.settle(SETTLE_DT, &self.settings);
        if self.settle_ticks == 0 {
            self.update_bounds();
        }
        true
    }
}
