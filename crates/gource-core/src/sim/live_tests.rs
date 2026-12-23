// SPDX-License-Identifier: GPL-3.0-or-later

//! Live mode: the clock floor and the display cap (`sim/live.rs`).

use std::collections::BTreeSet;

use super::*;
use crate::events::{ChangeEvent, ChangeKind, EventLog, FileChange};

const T: i64 = 1_700_000_000;
const DT: f32 = 1.0 / 60.0;

fn push(log: &mut EventLog, time: i64, user: &str, changes: &[(&str, ChangeKind)]) {
    let user = log.intern(user);
    let changes: Vec<FileChange> = changes
        .iter()
        .map(|&(path, kind)| FileChange {
            path: log.intern(path),
            kind,
            event: ChangeEvent::Commit,
            colour: None,
        })
        .collect();
    let offset = log.commit_count() as u64 * 10;
    log.push_commit(time, user, changes, offset);
}

fn live_sim() -> Simulation {
    let mut sim = Simulation::new(Settings::default());
    sim.set_viewport(1280, 720, 1.0);
    sim
}

fn run(sim: &mut Simulation, log: &EventLog, ticks: usize) {
    for _ in 0..ticks {
        sim.update(log, DT);
    }
}

fn files(sim: &Simulation) -> BTreeSet<String> {
    sim.tree.file_map.keys().cloned().collect()
}

#[test]
fn the_clock_follows_the_floor_and_never_goes_back() {
    let mut log = EventLog::new();
    push(&mut log, T, "ann", &[("/a", ChangeKind::Add)]);
    push(&mut log, T + 10, "bob", &[("/b", ChangeKind::Add)]);
    push(&mut log, T + 20, "ann", &[("/c", ChangeKind::Add)]);
    let mut sim = live_sim();
    sim.set_live_floor(Some(T));
    run(&mut sim, &log, 120);
    // 2 s at Gource's default speed would be days of history: the floor holds it.
    assert_eq!(sim.currtime, T);
    assert_eq!(sim.status(&log).commits_processed, 1);

    sim.set_live_floor(Some(T + 15));
    run(&mut sim, &log, 2);
    assert_eq!(sim.currtime, T + 15);
    assert_eq!(sim.status(&log).commits_processed, 2);

    // A lower floor (a longer delay, a server-time estimate that moved) changes nothing.
    sim.set_live_floor(Some(T + 2));
    run(&mut sim, &log, 2);
    assert_eq!(sim.currtime, T + 15);

    sim.set_live_floor(Some(T + 30));
    run(&mut sim, &log, 2);
    assert_eq!(sim.currtime, T + 30);
    assert_eq!(sim.status(&log).commits_processed, 3);

    // An item older than the clock plays at once without moving it.
    push(&mut log, T + 25, "cy", &[("/d", ChangeKind::Add)]);
    run(&mut sim, &log, 2);
    assert_eq!(sim.currtime, T + 30);
    assert_eq!(sim.status(&log).commits_processed, 4);
    assert!(files(&sim).contains("/d"));
}

#[test]
fn auto_skip_is_off_while_live() {
    let mut log = EventLog::new();
    push(&mut log, T, "ann", &[("/a", ChangeKind::Add)]);
    push(&mut log, T + 3600, "bob", &[("/b", ChangeKind::Add)]);
    let mut live = live_sim();
    live.set_live_floor(Some(T));
    // Ten seconds of idle frames: Gource would skip to the next commit after three.
    run(&mut live, &log, 600);
    assert_eq!(live.status(&log).commits_processed, 1);
    assert_eq!(live.currtime, T);

    // The same frames without live mode, at one second a day: auto-skip plays it.
    let mut replay = live_sim();
    replay.set_option("seconds-per-day", "1").unwrap();
    run(&mut replay, &log, 600);
    assert_eq!(replay.status(&log).commits_processed, 2);
}

#[test]
fn ending_live_mode_leaves_the_clock_and_runs_on_at_the_playback_speed() {
    let mut log = EventLog::new();
    push(&mut log, T, "ann", &[("/a", ChangeKind::Add)]);
    let mut sim = live_sim();
    sim.set_live_floor(Some(T + 100));
    run(&mut sim, &log, 2);
    assert_eq!(sim.currtime, T + 100);
    sim.set_live_floor(None);
    sim.set_option("seconds-per-day", "1").unwrap();
    run(&mut sim, &log, 60);
    assert!(sim.currtime > T + 100);
}

#[test]
fn the_display_cap_removes_the_files_unchanged_for_longest() {
    let mut log = EventLog::new();
    push(&mut log, T, "ann", &[("/r/a", ChangeKind::Add)]);
    push(&mut log, T + 1, "ann", &[("/r/b", ChangeKind::Add)]);
    push(&mut log, T + 2, "ann", &[("/r/c", ChangeKind::Add)]);
    let mut sim = live_sim();
    sim.set_file_cap(3);
    sim.set_live_floor(Some(T + 2));
    run(&mut sim, &log, 2);
    assert_eq!(
        files(&sim),
        ["/r/a", "/r/b", "/r/c"].map(String::from).into()
    );

    // `a` changes again, then `d` arrives: `b` is now the one unchanged for longest.
    push(&mut log, T + 3, "bob", &[("/r/a", ChangeKind::Modify)]);
    push(&mut log, T + 4, "bob", &[("/r/d", ChangeKind::Add)]);
    sim.set_live_floor(Some(T + 4));
    run(&mut sim, &log, 2);
    assert_eq!(
        files(&sim),
        ["/r/a", "/r/c", "/r/d"].map(String::from).into()
    );

    // Two at once: `c` and `a` go, in that order.
    push(
        &mut log,
        T + 5,
        "cy",
        &[("/s/e", ChangeKind::Add), ("/s/f", ChangeKind::Add)],
    );
    sim.set_live_floor(Some(T + 5));
    run(&mut sim, &log, 2);
    assert_eq!(
        files(&sim),
        ["/r/d", "/s/e", "/s/f"].map(String::from).into()
    );
    // The log keeps every commit.
    assert_eq!(log.commit_count(), 6);
    assert!(sim.cap_queue.len() <= 4 * 1024);
}

#[test]
fn the_cap_counts_files_already_shown_and_survives_a_restart() {
    let mut log = EventLog::new();
    for i in 0..5 {
        push(
            &mut log,
            T + i,
            "ann",
            &[(&format!("/f{i}"), ChangeKind::Add)],
        );
    }
    let mut sim = live_sim();
    sim.set_live_floor(Some(T + 4));
    run(&mut sim, &log, 2);
    assert_eq!(files(&sim).len(), 5);
    sim.set_file_cap(2);
    run(&mut sim, &log, 1);
    assert_eq!(files(&sim), ["/f3", "/f4"].map(String::from).into());

    sim.restart(&log);
    assert_eq!(sim.file_cap(), 2);
    assert_eq!(sim.live_floor(), Some(T + 4));
    run(&mut sim, &log, 2);
    assert_eq!(files(&sim), ["/f3", "/f4"].map(String::from).into());
}

#[test]
fn many_files_stay_at_the_cap_with_a_bounded_queue() {
    let mut log = EventLog::new();
    for i in 0..3000 {
        push(
            &mut log,
            T + i / 10,
            "ann",
            &[
                (&format!("/d{}/f{i}", i % 37), ChangeKind::Add),
                ("/hot", ChangeKind::Modify),
            ],
        );
    }
    let mut sim = live_sim();
    sim.set_file_cap(500);
    sim.set_live_floor(Some(T + 400));
    // The queue takes at most 100 commits a frame.
    run(&mut sim, &log, 40);
    assert_eq!(sim.status(&log).commits_processed, 3000);
    assert_eq!(files(&sim).len(), 500);
    // The file changed in every commit is never the oldest.
    assert!(files(&sim).contains("/hot"));
    assert!(sim.cap_queue.len() <= 4 * 1024 + 2);
}

#[test]
fn files_leaving_with_the_cap_take_their_pending_actions_along() {
    // One commit of 300 new files: the user's queue still holds actions for
    // most of them when the cap removes all but 100.
    let mut log = EventLog::new();
    let paths: Vec<String> = (0..300).map(|i| format!("/d{}/f{i}", i % 7)).collect();
    let changes: Vec<(&str, ChangeKind)> = paths
        .iter()
        .map(|p| (p.as_str(), ChangeKind::Add))
        .collect();
    push(&mut log, T, "ann", &changes);
    let mut sim = live_sim();
    sim.set_file_cap(100);
    sim.set_live_floor(Some(T));
    run(&mut sim, &log, 3);
    assert_eq!(files(&sim).len(), 100);
    // No action is left against a file that has gone.
    for &u in sim.user_map.values() {
        let user = &sim.users[u];
        for action in user.actions.iter().chain(user.active_actions.iter()) {
            assert!(sim.tree.files.contains(action.target));
        }
    }
    run(&mut sim, &log, 600);
    assert_eq!(files(&sim).len(), 100);
}

#[test]
fn a_seek_in_the_replay_keeps_the_cap_and_new_files_still_appear() {
    // 40 files, one a commit a minute apart, then the event ends and the
    // replay is seeked to its middle.
    let mut log = EventLog::new();
    for i in 0..40 {
        push(
            &mut log,
            T + i * 60,
            "ann",
            &[(&format!("/f{i:02}"), ChangeKind::Add)],
        );
    }
    log.set_complete(true);
    let mut sim = live_sim();
    sim.set_file_cap(5);
    sim.set_live_floor(Some(T + 40 * 60));
    run(&mut sim, &log, 10);
    sim.set_live_floor(None);
    sim.seek(&log, 0.5);
    run(&mut sim, &log, 2);
    // The seek shows the files of the middle, trimmed to the cap: the most
    // recently changed ones.
    let shown = files(&sim);
    assert_eq!(shown.len(), 5, "{shown:?}");
    let newest = shown.iter().max().cloned().unwrap();
    // Played on, the newer files arrive and the oldest leave.
    for _ in 0..200 {
        run(&mut sim, &log, 60);
        if files(&sim).contains("/f39") {
            break;
        }
    }
    let later = files(&sim);
    assert_eq!(later.len(), 5, "{later:?}");
    assert!(later.contains("/f39"), "{later:?}");
    assert!(!later.contains(&newest), "{later:?}");
}
