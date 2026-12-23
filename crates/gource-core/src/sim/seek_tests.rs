// SPDX-License-Identifier: GPL-3.0-or-later

//! Seeking that keeps the scene (`sim/seek.rs`).

use std::collections::{BTreeMap, BTreeSet};

use super::*;
use crate::events::{ChangeEvent, ChangeKind, EventLog, FileChange};

const A: ChangeKind = ChangeKind::Add;
const M: ChangeKind = ChangeKind::Modify;
const D: ChangeKind = ChangeKind::Delete;
const DAY: i64 = 86_400;
const START: i64 = 1_600_000_000;

/// Commits one a day, by `(user, changes)`.
fn daily(commits: &[(&str, &[(&str, ChangeKind)])]) -> EventLog {
    let mut log = EventLog::new();
    for (i, (user, changes)) in commits.iter().enumerate() {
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
        log.push_commit(START + i as i64 * DAY, user, changes, i as u64 * 10);
    }
    log.set_total_bytes(commits.len() as u64 * 10);
    log.set_complete(true);
    log
}

/// One second a day.
fn sim_for(log: &EventLog, options: &[(&str, &str)]) -> Simulation {
    let mut sim = Simulation::new(Settings::default());
    sim.set_option("seconds-per-day", "1").unwrap();
    for (name, value) in options {
        sim.set_option(name, value).unwrap();
    }
    sim.set_viewport(1280, 720, 1.0);
    sim.restart(log);
    sim
}

fn run(sim: &mut Simulation, log: &EventLog, ticks: usize) {
    for _ in 0..ticks {
        sim.update(log, 1.0 / 60.0);
    }
}

fn files(sim: &Simulation) -> BTreeSet<String> {
    sim.tree.file_map.keys().cloned().collect()
}

/// Seek to just before commit `index` of a [`daily`] log plays.
fn seek_to_commit(sim: &mut Simulation, log: &EventLog, index: usize) {
    sim.seek(log, (index as f64 - 0.5) / (log.commit_count() - 1) as f64);
    assert_eq!(sim.cursor, index);
}

fn set<const N: usize>(paths: [&str; N]) -> BTreeSet<String> {
    paths.iter().map(|p| p.to_string()).collect()
}

fn scenario() -> EventLog {
    daily(&[
        ("ann", &[("/a.c", A), ("/src/x.c", A), ("/src/y.c", A)]),
        ("ann", &[("/src/x.c", D), ("/lib/deep/z.c", A)]),
        ("bob", &[("/src/new.c", M), ("/lib/w.c", A)]),
        ("bob", &[("/lib/", D)]),
        ("ann", &[("/src/x.c", A), ("/lib/w.c", M)]),
        ("ann", &[("/src", D), ("/a.c", D), ("/a.c", A)]),
        ("ann", &[("/end.c", A)]),
    ])
}

#[test]
fn a_seek_shows_the_files_of_that_time_from_anywhere() {
    let log = scenario();
    let at: [BTreeSet<String>; 7] = [
        set([]),
        set(["/a.c", "/src/x.c", "/src/y.c"]),
        set(["/a.c", "/src/y.c", "/lib/deep/z.c"]),
        set([
            "/a.c",
            "/src/y.c",
            "/lib/deep/z.c",
            "/src/new.c",
            "/lib/w.c",
        ]),
        set(["/a.c", "/src/y.c", "/src/new.c"]),
        set(["/a.c", "/src/x.c", "/src/y.c", "/src/new.c", "/lib/w.c"]),
        set(["/a.c", "/src/x.c", "/src/y.c", "/src/new.c", "/lib/w.c"]),
    ];
    for from in 1..7 {
        for to in 1..7 {
            let mut sim = sim_for(&log, &[]);
            run(&mut sim, &log, 5);
            seek_to_commit(&mut sim, &log, from);
            assert_eq!(files(&sim), at[from], "to {from}");
            run(&mut sim, &log, 7);
            seek_to_commit(&mut sim, &log, to);
            assert_eq!(files(&sim), at[to], "{from} to {to}");
            assert!(sim.tree.files.iter().all(|(_, f)| !f.is_hidden()));
        }
    }
    let mut sim = sim_for(&log, &[]);
    sim.seek(&log, 1.0);
    assert_eq!(sim.cursor, 6, "the last commit still plays");
    sim.seek(&log, 0.0);
    assert_eq!((sim.cursor, files(&sim)), (0, set([])));
}

#[test]
fn a_seek_shows_what_playing_up_to_there_shows() {
    let log = scenario();
    // slow enough for the beams of one commit to end before the next
    let mut played = sim_for(&log, &[("seconds-per-day", "8")]);
    let mut seen = BTreeMap::new();
    for _ in 0..60 * 60 {
        run(&mut played, &log, 1);
        // what has been beamed, and nothing on its way out
        let shown: BTreeSet<String> = played
            .tree
            .files
            .iter()
            .filter(|(_, f)| !f.is_hidden() && !f.removing)
            .map(|(_, f)| f.fullpath.clone())
            .collect();
        seen.insert(played.status(&log).commits_processed, shown);
    }
    // (commit 5 deletes and adds a file at once, which Gource leaves to chance)
    for index in 1..6 {
        let mut sim = sim_for(&log, &[]);
        seek_to_commit(&mut sim, &log, index);
        assert_eq!(&files(&sim), &seen[&index], "{index}");
    }
}

#[test]
fn what_stays_on_screen_stays_in_place() {
    let log = scenario();
    let mut sim = sim_for(&log, &[]);
    run(&mut sim, &log, 150);
    let src = sim.tree.dir_map["/src/"];
    let y = sim.tree.find_file("/src/y.c").unwrap();
    let (dir_pos, file_pos) = (sim.tree.dirs[src].pos, sim.tree.files[y].pawn.pos);
    let camera = sim.camera.pos;
    sim.set_paused(true);

    seek_to_commit(&mut sim, &log, 5);
    assert!(sim.paused());
    assert_eq!(sim.tree.dir_map["/src/"], src);
    assert_eq!(sim.tree.find_file("/src/y.c"), Some(y));
    assert_eq!(sim.tree.dirs[src].pos, dir_pos);
    assert_eq!(sim.tree.files[y].pawn.pos, file_pos);
    assert_eq!(sim.camera.pos, camera);

    // people too, with nothing left to do
    assert!(sim.user_map.contains_key("ann"));
    assert!(sim.users.iter().all(|(_, u)| u.is_idle()));
    // the date is that of the target
    assert_eq!(sim.status(&log).current_time, START + 4 * DAY + DAY / 2);
    run(&mut sim, &log, 60);
    assert_eq!(sim.cursor, 5);

    sim.set_paused(false);
    run(&mut sim, &log, 40);
    assert_eq!(sim.status(&log).commits_processed, 6, "half a day on");
}

#[test]
fn people_who_were_not_busy_then_leave() {
    let commits: Vec<(&str, Vec<(&str, ChangeKind)>)> = (0..60)
        .map(|i| (if i < 30 { "ann" } else { "bob" }, vec![("/a.c", M)]))
        .collect();
    let commits: Vec<_> = commits.iter().map(|(u, c)| (*u, c.as_slice())).collect();
    let log = daily(&commits);
    let mut sim = sim_for(&log, &[]);
    run(&mut sim, &log, 60 * 3);
    let ann = sim.user_map["ann"];
    let there = |sim: &Simulation| sim.user_map.keys().cloned().collect::<Vec<_>>();
    seek_to_commit(&mut sim, &log, 25);
    assert_eq!(sim.user_map.get("ann"), Some(&ann));
    seek_to_commit(&mut sim, &log, 32);
    assert_eq!(there(&sim), ["ann"], "busy just before");
    seek_to_commit(&mut sim, &log, 50);
    assert_eq!(there(&sim), [""; 0]);
    run(&mut sim, &log, 60);
    assert_eq!(there(&sim), ["bob"]);
}

#[test]
fn new_files_are_in_their_place_at_once_and_a_paused_scene_settles() {
    let mut changes = Vec::new();
    let paths: Vec<String> = (0..200).map(|i| format!("/d{}/f{i}.c", i % 20)).collect();
    for path in &paths {
        changes.push((path.as_str(), A));
    }
    let log = daily(&[("ann", &changes), ("ann", &[("/d0/f0.c", M)])]);
    let mut sim = sim_for(&log, &[]);
    sim.set_paused(true);
    seek_to_commit(&mut sim, &log, 1);
    assert_eq!(sim.tree.file_count(), 200);
    for (_, f) in sim.tree.files.iter() {
        assert_eq!(f.pawn.pos, f.dest * f.distance);
        assert_eq!(f.alpha(), 1.0);
        assert_eq!(f.label_alpha(), None, "no burst of labels");
    }
    let mut ticks = 0;
    while sim.settle() {
        ticks += 1;
    }
    assert!((15..=90).contains(&ticks), "{ticks}");
    assert!(!sim.settle());
    for (i, a) in sim.tree.dirs.iter() {
        for (j, b) in sim.tree.dirs.iter() {
            assert!(i == j || a.pos.distance(b.pos) > 1.0, "apart");
        }
    }
    // nothing to do for a seek that changes nothing
    sim.seek(&log, 0.6);
    assert!(!sim.settle());
}

#[test]
fn a_bulk_change_leaves_the_tree_as_single_ones_would() {
    let log = scenario();
    for index in 1..7 {
        let mut sim = sim_for(&log, &[]);
        seek_to_commit(&mut sim, &log, 3);
        seek_to_commit(&mut sim, &log, index);
        let dirs: Vec<DirId> = sim.tree.dir_map.values().copied().collect();
        let before: Vec<_> = dirs
            .iter()
            .map(|&d| (sim.tree.dirs[d].dir_radius, sim.tree.dirs[d].visible_count))
            .collect();
        let places: Vec<_> = sim.tree.files.iter().map(|(_, f)| f.dest).collect();
        assert!(!sim.tree.bulk);
        for &d in &dirs {
            let hidden = |f: &&FileId| sim.tree.files[**f].is_hidden();
            let node = &sim.tree.dirs[d];
            let shown = node.files.len() - node.files.iter().filter(hidden).count();
            assert_eq!(node.visible_count as usize, shown);
            sim.tree.file_updated(d, false);
        }
        let after: Vec<_> = dirs
            .iter()
            .map(|&d| (sim.tree.dirs[d].dir_radius, sim.tree.dirs[d].visible_count))
            .collect();
        assert_eq!(before, after);
        let now: Vec<_> = sim.tree.files.iter().map(|(_, f)| f.dest).collect();
        assert_eq!(places, now);
    }
}

#[test]
fn a_file_on_its_way_out_or_in_is_there() {
    let log = scenario();
    let mut sim = sim_for(&log, &[]);
    run(&mut sim, &log, 60 * 6);
    let id = sim.tree.find_file("/src/y.c").unwrap();
    sim.tree.remove_file_at(id, i64::MAX);
    sim.tree.files[id].expired = true;
    sim.tree.removed_files.push(id);
    let hidden = sim.tree.find_file("/lib/w.c");
    seek_to_commit(&mut sim, &log, 5);
    run(&mut sim, &log, 1);
    assert_eq!(sim.tree.find_file("/src/y.c"), Some(id));
    assert_eq!(sim.tree.files[id].alpha(), 1.0);
    if let Some(id) = hidden.filter(|&id| sim.tree.files.contains(id)) {
        assert!(!sim.tree.files[id].is_hidden());
    }
}

#[test]
fn options_that_limit_the_files_apply() {
    let log = daily(&[
        ("ann", &[("/a.c", A)]),
        ("ann", &[("/b.c", A)]),
        ("ann", &[("/c.c", A)]),
        ("ann", &[("/a.c", M)]),
        ("ann", &[("/b.c", D)]),
        ("ann", &[("/c.c", M)]),
        ("ann", &[("/e.c", A)]),
    ]);
    let at = |options: &[(&str, &str)], index: usize| {
        let mut sim = sim_for(&log, options);
        run(&mut sim, &log, 2);
        sim.seek(&log, (index as f64 - 0.5) / 6.0);
        files(&sim)
    };
    assert_eq!(at(&[], 4), set(["/a.c", "/b.c", "/c.c"]));
    // c.c did not fit until b.c was gone
    assert_eq!(at(&[("max-files", "2")], 4), set(["/a.c", "/b.c"]));
    assert_eq!(at(&[("max-files", "2")], 6), set(["/a.c", "/c.c"]));
    // faded out after two days untouched
    assert_eq!(at(&[("file-idle-time", "2")], 4), set(["/a.c", "/c.c"]));
    assert_eq!(at(&[("file-filter", "b\\.c")], 4), set(["/a.c", "/c.c"]));
}

#[test]
fn only_the_dates_played_count() {
    let log = daily(&[
        ("ann", &[("/a.c", A)]),
        ("ann", &[("/b.c", A)]),
        ("ann", &[("/c.c", A)]),
        ("ann", &[("/d.c", A)]),
        ("ann", &[("/e.c", A)]),
    ]);
    let mut sim = sim_for(&log, &[]);
    sim.settings.start_timestamp = START + DAY;
    sim.settings.stop_timestamp = START + 3 * DAY;
    run(&mut sim, &log, 1);
    sim.seek(&log, 0.9);
    assert_eq!(files(&sim), set(["/b.c", "/c.c"]));
    assert_eq!(sim.status(&log).length, 2.0);
    sim.seek(&log, 0.0);
    assert_eq!(sim.cursor, 1);
}

#[test]
fn a_file_that_became_a_directory_gives_way() {
    let log = daily(&[
        ("ann", &[("/lib", A)]),
        ("ann", &[("/lib", D), ("/lib/x.c", A)]),
        ("ann", &[("/lib/x.c", D), ("/lib", A)]),
        ("ann", &[("/end.c", A)]),
    ]);
    let mut sim = sim_for(&log, &[]);
    for (index, want) in [
        (1, "/lib"),
        (2, "/lib/x.c"),
        (3, "/lib"),
        (2, "/lib/x.c"),
        (1, "/lib"),
    ] {
        seek_to_commit(&mut sim, &log, index);
        assert_eq!(files(&sim), set([want]), "{index}");
        run(&mut sim, &log, 3);
        assert_eq!(files(&sim), set([want]), "{index}");
    }
}

#[test]
fn the_position_is_in_playback_time() {
    // two commits in a day, then one after two years
    let mut log = EventLog::new();
    let user = log.intern("ann");
    for (i, time) in [0, DAY, 731 * DAY].into_iter().enumerate() {
        let change = FileChange {
            path: log.intern(&format!("/f{i}.c")),
            kind: A,
            event: ChangeEvent::Commit,
            colour: None,
        };
        log.push_commit(START + time, user, [change], [0, 900, 950][i]);
    }
    log.set_total_bytes(1000);
    let mut sim = sim_for(&log, &[]);
    run(&mut sim, &log, 10);
    let s = sim.status(&log);
    assert_eq!(
        (s.fraction, s.position, s.length),
        (0.0, 0.0, 0.0),
        "streaming"
    );

    log.set_complete(true);
    run(&mut sim, &log, 20);
    let s = sim.status(&log);
    assert_eq!(s.length, 5.5, "a day, then auto-skip");
    assert!((s.position - 0.5).abs() < 0.1, "{}", s.position);
    assert!((f64::from(s.fraction) - s.position / s.length).abs() < 1e-6);
    assert_eq!(s.log_fraction, 0.9, "Gource's own scale");
    sim.set_option("time-scale", "2").unwrap();
    let s2 = sim.status(&log);
    assert_eq!((s2.position, s2.length), (s.position / 2.0, 2.75));
    assert_eq!(s2.fraction, s.fraction);

    // it stays where a seek puts it, and reaches the end
    for fraction in [0.0, 0.1, 0.5, 0.9] {
        sim.seek(&log, fraction);
        let s = sim.status(&log);
        assert!(
            (f64::from(s.fraction) - fraction).abs() < 1e-3,
            "{fraction}: {s:?}"
        );
    }
    let mut last = 0.0;
    for _ in 0..60 * 20 {
        run(&mut sim, &log, 1);
        let now = sim.status(&log).fraction;
        assert!(now >= last - 1e-6);
        last = now;
    }
    assert_eq!(last, 1.0);
}

#[test]
fn a_log_with_nothing_to_play_is_left_alone() {
    let log = daily(&[("ann", &[("/a.c", A)]), ("ann", &[("/b.c", A)])]);
    let mut sim = sim_for(&log, &[("user-filter", "ann")]);
    run(&mut sim, &log, 3);
    sim.seek(&log, 0.5);
    run(&mut sim, &log, 3);
    assert_eq!(sim.date_at(&log, 0.5), None);
    let s = sim.status(&log);
    assert!(s.finished && s.files == 0 && s.length == 0.0);
}

#[test]
fn recording_start_reconstructs_the_same_filtered_prefix_without_replay() {
    let log = scenario();
    for options in [
        &[][..],
        &[("file-filter", "y\\.c$")],
        &[("max-files", "2")],
        &[("file-idle-time", "2")],
    ] {
        for index in 1..log.commit_count() {
            let mut expected = sim_for(&log, options);
            expected.seek(&log, index as f64 / (log.commit_count() - 1) as f64);
            let mut recorded = sim_for(&log, options);
            // A byte position within the previous row selects exactly index.
            let fraction = (index as f64 - 0.05) / log.commit_count() as f64;
            recorded
                .set_option("start-position", &fraction.to_string())
                .unwrap();
            recorded.reconstruct_start_position(&log);
            assert_eq!(recorded.commit_cursor(), index, "{options:?}");
            assert_eq!(files(&recorded), files(&expected), "{index} {options:?}");
            assert_eq!(recorded.runtime, 0.0);
            assert!(
                recorded.user_map.is_empty(),
                "historical actions are not replayed"
            );
            while recorded.settle() {}
            assert_eq!(
                recorded.runtime, 0.0,
                "layout preparation is not video time"
            );
        }
    }
    let mut filtered = sim_for(&log, &[("user-filter", "ann"), ("start-position", "0.55")]);
    filtered.reconstruct_start_position(&log);
    assert_eq!(filtered.commit_cursor(), 4);
    assert_eq!(files(&filtered), set(["/src/new.c"]));
}

#[test]
fn sliced_recording_preparation_matches_seek_layout_and_first_tick() {
    use crate::view::SceneView;
    use crate::view_hash::hash_view;
    let log = scenario();
    for opts in [
        &[][..],
        &[("max-files", "2")],
        &[("file-idle-time", "2")],
        &[("user-filter", "ann")],
        &[("repo-areas", "true")],
    ] {
        for position in ["0.15", "0.4", "0.55", "0.8"] {
            let mut reference = sim_for(&log, opts);
            reference.set_option("start-position", position).unwrap();
            let mut sliced = sim_for(&log, opts);
            sliced.set_option("start-position", position).unwrap();
            reference.reconstruct_start_position(&log);
            while reference.settle() {}
            let mut work = RecordPreparation::new(&sliced, &log);
            let mut units = 0;
            while !work.step(&mut sliced, &log) {
                units += 1;
                assert!(units < 100_000);
            }
            assert_eq!(sliced.runtime, 0.0);
            assert_eq!(files(&sliced), files(&reference));
            let mut a = SceneView::default();
            let mut b = SceneView::default();
            for _ in 0..5 {
                reference.update(&log, 1.0 / 60.0);
                reference.extract_view(&log, &mut a);
                sliced.update(&log, 1.0 / 60.0);
                sliced.extract_view(&log, &mut b);
                assert_eq!(hash_view(&a), hash_view(&b), "{opts:?} {position}");
            }
        }
    }
}
