// SPDX-License-Identifier: GPL-3.0-or-later

//! Resumable preparation of a fresh recorder. No simulation ticks or output
//! frames are advanced here. The owner checks its wall clock between units
//! and can cancel by dropping this state and the unfinished simulation.

use super::*;
use crate::areas::AreaOrder;
use crate::tree::DirId;

#[derive(Default, Copy, Clone, Debug, PartialEq)]
enum Phase {
    Start,
    Strings,
    Timeline,
    Fold,
    AreaOrder,
    PrFold,
    PrFiles,
    Files,
    Walk,
    Refresh,
    Snap,
    Bounds,
    Index,
    Forces,
    Move,
    #[default]
    Done,
}

/// Recording-only counterpart of `reconstruct_start_position` + `settle`.
/// One unit is a log change, file, or directory operation, never an entire
/// layout tick. Force summation and RNG order match the ordinary seek path.
#[derive(Default)]
pub struct RecordPreparation {
    phase: Phase,
    commit: usize,
    change: usize,
    header: bool,
    valid: bool,
    visible: bool,
    line_started: bool,
    line_stopped: bool,
    counts_stopped: bool,
    paths: Vec<PathState>,
    order: Vec<StrId>,
    alive: usize,
    deleting: Option<(StrId, usize)>,
    next: usize,
    seconds: f64,
    item: usize,
    shown: Vec<FileId>,
    pr_keys: Vec<crate::pull_request::PrKey>,
    stack: Vec<(DirId, usize)>,
    pre: Vec<DirId>,
    post: Vec<DirId>,
    map: Vec<DirId>,
    new_dirs: usize,
    /// repo-areas: the areas in the order playback gives them, noted from
    /// every commit before the cursor, and whether the commit being noted
    /// is one playback shows.
    areas: AreaOrder,
    area_visible: bool,
}

impl RecordPreparation {
    /// Constant-work creation. All prefix and layout work is deferred.
    pub fn new(sim: &Simulation, log: &EventLog) -> Self {
        Self {
            phase: if !sim.initialised
                && sim.settings.start_position > 0.0
                && log.is_complete()
                && !log.is_empty()
            {
                Phase::Start
            } else {
                Phase::Done
            },
            ..Self::default()
        }
    }

    pub fn done(&self) -> bool {
        self.phase == Phase::Done
    }

    /// Do one preparation unit. Return true once ready for the first tick.
    /// The host must not update/extract the unfinished simulation.
    pub fn step(&mut self, sim: &mut Simulation, log: &EventLog) -> bool {
        match self.phase {
            Phase::Done => return true,
            Phase::Start => {
                sim.initialised = true;
                sim.cursor = log.index_at_fraction(sim.settings.start_position);
                sim.seen_strings = log.string_count();
                sim.timeline = Timeline::new(
                    Vec::new(),
                    1.0 / f64::from(sim.settings.days_per_second).max(1e-9),
                    f64::from(sim.settings.auto_skip_seconds),
                );
                self.phase = Phase::Strings;
            }
            Phase::Strings => {
                self.paths.resize(
                    (self.paths.len() + 256).min(log.string_count()),
                    PathState::default(),
                );
                if self.paths.len() == log.string_count() {
                    self.phase = Phase::Timeline;
                }
            }
            Phase::Timeline => self.timeline_step(sim, log),
            Phase::Fold => self.fold_step(sim, log),
            Phase::Files => {
                if let Some(&id) = self.order.get(self.item) {
                    self.item += 1;
                    let state = self.paths[id.0 as usize];
                    let plays = sim.timeline.plays();
                    let idle = (self.seconds - plays[state.touched as usize].at) as f32;
                    if state.alive
                        && !(sim.settings.file_idle_time > 0.0
                            && idle > sim.settings.file_idle_time)
                    {
                        let wanted = Wanted {
                            change: log
                                .commit(plays[state.play as usize].commit as usize)
                                .changes[state.change as usize],
                            idle,
                        };
                        if let Some(f) = sim.show_file(log, &wanted) {
                            sim.tree.files[f].keep = false;
                            self.shown.push(f);
                        }
                    }
                } else {
                    self.stack.push((sim.tree.root, 0));
                    self.pre.push(sim.tree.root);
                    self.phase = Phase::Walk;
                }
            }
            Phase::AreaOrder => {
                if !sim.settings.repo_areas || self.commit >= sim.cursor.min(log.commit_count()) {
                    if sim.settings.repo_areas {
                        sim.tree
                            .areas
                            .replace_order(std::mem::take(&mut self.areas));
                        // the first tick need not scan the prefix again
                        sim.areas_order_live = true;
                    }
                    // Like seek_to during fresh reconstruction, admit
                    // historical PR context before code nodes consume the
                    // shared max-files budget. Both PR folding and
                    // materialization remain sliced.
                    self.commit = 0;
                    self.change = 0;
                    self.phase = Phase::PrFold;
                } else if self.change < log.commit(self.commit).changes.len() {
                    if self.change == 0 {
                        self.area_visible = sim.visible_commit(log, self.commit);
                    }
                    if let Some(path) =
                        sim.area_change(log, self.commit, self.change, self.area_visible)
                    {
                        self.areas.note(path);
                    }
                    self.change += 1;
                } else {
                    self.commit += 1;
                    self.change = 0;
                }
            }
            Phase::PrFold => {
                if !log.has_pr() || sim.settings.hide_pull_requests || self.commit >= sim.cursor {
                    self.pr_keys.extend(
                        sim.pr
                            .nodes()
                            .filter(|n| n.is_open())
                            .map(|n| (n.path, n.number)),
                    );
                    self.item = 0;
                    self.phase = Phase::PrFiles;
                } else {
                    let c = log.commit(self.commit);
                    if let Some(change) = c.changes.get(self.change) {
                        let first = log.records()[self.commit].first_change as usize;
                        if let Some(PrPayload::Lifecycle(payload)) =
                            log.pr_change(first + self.change)
                        {
                            sim.pr.consume(
                                log,
                                change.path,
                                change.event,
                                *payload,
                                c.user,
                                c.timestamp,
                                None,
                            );
                        }
                        self.change += 1;
                    } else {
                        self.commit += 1;
                        self.change = 0;
                    }
                }
            }
            Phase::PrFiles => {
                if let Some(&key) = self.pr_keys.get(self.item) {
                    self.item += 1;
                    sim.materialize_pr(log, key);
                } else {
                    self.item = 0;
                    self.phase = Phase::Files;
                }
            }
            Phase::Walk => {
                if let Some((d, child)) = self.stack.last_mut() {
                    if let Some(&c) = sim.tree.dirs[*d].children.get(*child) {
                        *child += 1;
                        self.pre.push(c);
                        self.stack.push((c, 0));
                    } else {
                        self.post.push(*d);
                        self.stack.pop();
                    }
                } else {
                    self.map.extend(sim.tree.dir_map.values().copied());
                    sim.tree.bulk = false;
                    self.item = 0;
                    self.phase = Phase::Refresh;
                }
            }
            Phase::Refresh => {
                if let Some(&d) = self.post.get(self.item) {
                    self.item += 1;
                    self.new_dirs += usize::from(sim.tree.refresh_dir_node(d));
                } else {
                    self.item = 0;
                    self.phase = Phase::Snap;
                }
            }
            Phase::Snap => {
                if let Some(&f) = self.shown.get(self.item) {
                    self.item += 1;
                    // moves the file: wake it first (a no-op on a fresh run)
                    sim.tree.wake_file(f);
                    let file = &mut sim.tree.files[f];
                    file.pawn.pos = file.dest * file.distance;
                } else {
                    let changed =
                        !self.shown.is_empty() || self.new_dirs > 0 || !sim.pr_files.is_empty();
                    let share =
                        (self.new_dirs as f32 / sim.tree.dir_count().max(1) as f32).min(1.0);
                    sim.settle_ticks = if changed {
                        (SETTLE_TICKS + SETTLE_TICKS_NEW * share) as u32
                    } else {
                        0
                    };
                    sim.tree.areas_on = sim.settings.repo_areas;
                    sim.tree.number_tree();
                    self.item = 0;
                    self.phase = Phase::Bounds;
                }
            }
            Phase::Bounds => {
                if self.item == 0 {
                    sim.tree.dir_bounds.reset();
                }
                if let Some(&d) = self.map.get(self.item) {
                    self.item += 1;
                    if sim.tree.is_visible(d) {
                        sim.tree.update_quad_item_bounds(d);
                        sim.tree
                            .dir_bounds
                            .update_bounds(&sim.tree.dirs[d].quad_item_bounds);
                    }
                } else if sim.settle_ticks == 0 {
                    sim.tree.tour_valid = false;
                    self.phase = Phase::Done;
                } else {
                    let mut bounds = sim.tree.dir_bounds;
                    bounds.min -= glam::Vec2::ONE;
                    bounds.max += glam::Vec2::ONE;
                    let depth = if sim.tree.dir_bounds.area() > 10000.0 {
                        sim.tree.config.max_quadtree_depth
                    } else {
                        1
                    };
                    sim.tree.dir_quadtree.reset(bounds, depth, 1);
                    self.item = 0;
                    self.phase = Phase::Index;
                }
            }
            Phase::Index => {
                if let Some(&d) = self.map.get(self.item) {
                    self.item += 1;
                    let node = &sim.tree.dirs[d];
                    if !node.is_empty() {
                        sim.tree.dir_quadtree.add_item(d, node.quad_item_bounds);
                    }
                } else {
                    self.item = 0;
                    // the last tick moved the nodes under the same numbering
                    sim.tree.refresh_force_records();
                    self.phase = Phase::Forces;
                }
            }
            Phase::Forces => {
                if let Some(&d) = self.post.get(self.item) {
                    self.item += 1;
                    let quad = std::mem::take(&mut sim.tree.dir_quadtree);
                    sim.tree.apply_forces_node(d, &quad);
                    sim.tree.dir_quadtree = quad;
                } else {
                    // `DirTree::settle`: the areas take their cells between
                    // the forces and the move
                    sim.tree.layout_areas(SETTLE_DT);
                    self.item = 0;
                    self.phase = Phase::Move;
                }
            }
            Phase::Move => {
                if let Some(&d) = self.pre.get(self.item) {
                    self.item += 1;
                    sim.tree.place_dir(d, SETTLE_DT, sim.settings.elasticity);
                } else {
                    sim.settle_ticks -= 1;
                    self.item = 0;
                    self.phase = Phase::Bounds;
                }
            }
        }
        let done = self.done();
        if done {
            *self = Self::default();
        }
        done
    }

    fn timeline_step(&mut self, sim: &mut Simulation, log: &EventLog) {
        if self.commit >= log.commit_count() {
            sim.timeline_key = Some(TimelineKey {
                commits: log.commit_count(),
                days_per_second: sim.settings.days_per_second,
                auto_skip_seconds: sim.settings.auto_skip_seconds,
                start: sim.settings.start_timestamp,
                stop: sim.settings.stop_timestamp,
                hide_pull_requests: sim.settings.hide_pull_requests,
            });
            sim.pr.finish_prepared_code_paths(log);
            self.next = sim
                .timeline
                .plays()
                .partition_point(|p| (p.commit as usize) < sim.cursor);
            self.seconds = sim
                .timeline
                .plays()
                .get(self.next)
                .map_or(sim.timeline.length(), |p| p.at);
            sim.tree.begin_bulk();
            self.commit = 0;
            self.change = 0;
            self.phase = Phase::Fold;
            return;
        }
        let c = log.commit(self.commit);
        if self.change == 0 {
            self.header = sim.filters.commit_header_passes(log, self.commit);
            self.valid = false;
            self.visible = false;
        }
        if let Some(change) = c.changes.get(self.change) {
            let first = log.records()[self.commit].first_change as usize;
            let pr = log.pr_change(first + self.change);
            if log.has_pr() {
                sim.pr
                    .prepare_code_path(log, first + self.change, change.path);
            }
            if self.header && sim.filters.file_passes(log, change.path) {
                self.valid = true;
                self.visible |= match pr {
                    Some(PrPayload::Lifecycle(p)) => !sim.settings.hide_pull_requests && !p.initial,
                    _ => true,
                };
            }
            self.change += 1;
            return;
        }
        if self.valid && self.commit < sim.cursor {
            if !log.has_pr()
                && sim.settings.stop_timestamp != 0
                && c.timestamp > sim.settings.stop_timestamp
            {
                self.counts_stopped = true;
            }
            if (log.has_pr() && self.visible) || (!log.has_pr() && !self.counts_stopped) {
                sim.note_set(log, c.attrs);
                sim.count_played(c.attrs);
            }
        }
        if self.visible
            && !self.line_stopped
            && (self.line_started
                || sim.settings.start_timestamp == 0
                || c.timestamp >= sim.settings.start_timestamp)
        {
            if sim.settings.stop_timestamp != 0 && c.timestamp > sim.settings.stop_timestamp {
                self.line_stopped = true;
            } else {
                self.line_started = true;
                sim.timeline.push(
                    self.commit,
                    c.timestamp,
                    f64::from(sim.settings.auto_skip_seconds),
                );
            }
        }
        self.commit += 1;
        self.change = 0;
    }

    fn fold_step(&mut self, sim: &mut Simulation, log: &EventLog) {
        if let Some((path, at)) = &mut self.deleting {
            if let Some(&id) = self.order.get(*at) {
                *at += 1;
                let state = &mut self.paths[id.0 as usize];
                if state.alive && log.str(id).starts_with(log.str(*path)) {
                    state.alive = false;
                    self.alive -= 1;
                }
            } else {
                self.deleting = None;
            }
            return;
        }
        if self.commit >= self.next {
            self.commit = 0;
            self.change = 0;
            self.phase = Phase::AreaOrder;
            return;
        }
        let index = sim.timeline.plays()[self.commit].commit as usize;
        let c = log.commit(index);
        let Some(change) = c.changes.get(self.change) else {
            self.commit += 1;
            self.change = 0;
            return;
        };
        let offset = self.change;
        self.change += 1;
        let first = log.records()[index].first_change as usize;
        if matches!(log.pr_change(first + offset), Some(PrPayload::Lifecycle(_)))
            || !sim.filters.file_passes(log, change.path)
        {
            return;
        }
        let path = log.str(change.path);
        if path.ends_with('/') {
            if change.kind == ChangeKind::Delete {
                self.deleting = Some((change.path, 0));
            }
            return;
        }
        let state = &mut self.paths[change.path.0 as usize];
        if change.kind == ChangeKind::Delete {
            if state.alive {
                state.alive = false;
                self.alive -= 1;
            }
            return;
        }
        state.touched = self.commit as u32;
        if state.alive && change.kind == ChangeKind::Add {
            return;
        }
        if !state.alive {
            let max = sim.settings.max_files.max(0) as usize;
            if max > 0 && self.alive >= max {
                return;
            }
            state.alive = true;
            self.alive += 1;
            if !state.seen {
                state.seen = true;
                self.order.push(change.path);
            }
        }
        (state.play, state.change) = (self.commit as u32, offset as u32);
    }
}
