// SPDX-License-Identifier: GPL-3.0-or-later

//! Live mode (viewer#252): a log that keeps growing while an event runs.
//!
//! - **Clock.** While live, the page holds the clock at a floor (unix
//!   seconds) that it moves forward: during catch-up at an automatic speed,
//!   then at one second per second behind the server's time. The clock is
//!   `max(clock, floor)`: it never goes back, `days_per_second` does not move
//!   it, auto-skip is off, and a commit older than the clock plays at once
//!   without moving it (time travel never rewinds). Ending live mode leaves
//!   the clock where it is; it then runs at the playback speed.
//! - **Display cap.** Above `file_cap` files, the files unchanged for longest
//!   leave the tree, oldest first. The event log keeps every commit: this
//!   only prunes the drawing. Pull request nodes stay.

use super::*;

impl Simulation {
    /// Live mode with the clock held at least at `floor`, or `None` to end
    /// it. Kept across [`Simulation::restart`].
    pub fn set_live_floor(&mut self, floor: Option<i64>) {
        self.live_floor = floor;
    }

    pub fn live_floor(&self) -> Option<i64> {
        self.live_floor
    }

    /// The display cap (0: none). Files already in the tree count as touched
    /// now, in id order. Kept across [`Simulation::restart`].
    pub fn set_file_cap(&mut self, cap: usize) {
        self.file_cap = cap;
        self.cap_queue.clear();
        if cap == 0 {
            self.cap_touches.clear();
            return;
        }
        let files: Vec<FileId> = self.tree.file_map.values().copied().collect();
        let mut files = files;
        files.sort();
        for file in files {
            self.cap_touch(file);
        }
    }

    pub fn file_cap(&self) -> usize {
        self.file_cap
    }

    /// The clock moves up to the floor. Before the first commit there is no
    /// clock yet (`currtime` 0); the first commit sets it, as in Gource.
    pub(super) fn follow_live_floor(&mut self, floor: i64) {
        if self.currtime != 0 && floor > self.currtime {
            self.currtime = floor;
            self.subseconds = 0.0;
        }
    }

    /// `file` changed now: it is the newest for the display cap.
    pub(super) fn cap_touch(&mut self, file: FileId) {
        self.cap_seq += 1;
        let slot = file.index as usize;
        if self.cap_touches.len() <= slot {
            self.cap_touches.resize(slot + 1, 0);
        }
        self.cap_touches[slot] = self.cap_seq;
        self.cap_queue.push_back((file, self.cap_seq));
    }

    /// Removes the files unchanged for longest until at most `file_cap`
    /// remain (pull request nodes are not counted out).
    ///
    /// The files of one frame leave together: every user's actions are
    /// scanned once for all of them, not once per file, so a catch-up that
    /// replaces thousands of files a second does not stall on long action
    /// queues.
    pub(super) fn enforce_file_cap(&mut self) {
        let mut excess = self.tree.file_map.len().saturating_sub(self.file_cap);
        let mut gone: Vec<FileId> = Vec::new();
        while excess > 0 {
            let Some((file, seq)) = self.cap_queue.pop_front() else {
                break;
            };
            if !self.tree.files.contains(file)
                || self.cap_touches.get(file.index as usize) != Some(&seq)
                || self.tree.files[file].pr_key.is_some()
            {
                continue;
            }
            // Queued once per touch, and this is its newest: no repeats.
            self.cap_touches[file.index as usize] = 0;
            gone.push(file);
            excess -= 1;
        }
        if !gone.is_empty() {
            let mut marks: Vec<Option<FileId>> = Vec::new();
            for &file in &gone {
                let slot = file.index as usize;
                if marks.len() <= slot {
                    marks.resize(slot + 1, None);
                }
                marks[slot] = Some(file);
            }
            let leaving = |f: FileId| marks.get(f.index as usize) == Some(&Some(f));
            for &u in self.user_map.values() {
                self.users[u].files_removed(&leaving);
            }
            for file in gone {
                self.erase_file(file);
            }
        }
        // Stale entries (touched again, or removed) are dropped now and then,
        // so the queue stays within a few times the number of files.
        let live = self.tree.file_map.len().max(1024);
        if self.cap_queue.len() > live * 4 {
            let files = &self.tree.files;
            let touches = &self.cap_touches;
            self.cap_queue.retain(|&(file, seq)| {
                files.contains(file) && touches.get(file.index as usize) == Some(&seq)
            });
        }
    }
}
