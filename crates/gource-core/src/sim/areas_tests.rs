// SPDX-License-Identifier: GPL-3.0-or-later

//! `repo-areas` (viewer#232) through the simulation.

use super::*;

type Commit<'a> = (i64, &'a str, Vec<(&'a str, ChangeKind)>);

/// Three repositories of very different sizes, each in its own top-level
/// directory, with nested directories in the largest.
fn uneven_log() -> EventLog {
    let big: Vec<String> = (0..60)
        .map(|i| format!("/o:big/d{}/s{}/f{i}.rs", i % 4, i % 3))
        .collect();
    let mut commits: Vec<Commit> = Vec::new();
    for (i, chunk) in big.chunks(10).enumerate() {
        commits.push((
            1000 + i as i64 * 100,
            "o/big",
            chunk.iter().map(|p| (p.as_str(), A)).collect(),
        ));
    }
    commits.push((
        1050,
        "o/small",
        vec![("/o:small/a.c", A), ("/o:small/b.c", A)],
    ));
    commits.push((
        1150,
        "o/mid",
        (0..8)
            .map(|i| {
                (
                    [
                        "/o:mid/x/1.py",
                        "/o:mid/x/2.py",
                        "/o:mid/y/3.py",
                        "/o:mid/y/4.py",
                        "/o:mid/5.py",
                        "/o:mid/6.py",
                        "/o:mid/z/7.py",
                        "/o:mid/z/8.py",
                    ][i],
                    A,
                )
            })
            .collect(),
    ));
    commits.sort_by_key(|c| c.0);
    let specs: Vec<Spec> = commits
        .iter()
        .map(|(t, u, c)| (*t, *u, c.as_slice()))
        .collect();
    make_log(&specs)
}

fn run(log: &EventLog, areas: bool, frames: usize) -> (Simulation, SceneView) {
    let mut sim = new_sim();
    sim.set_option("disable-auto-skip", "true").unwrap();
    if areas {
        sim.set_option("repo-areas", "true").unwrap();
    }
    for _ in 0..frames {
        sim.update(log, 1.0 / 60.0);
    }
    let mut view = SceneView::default();
    sim.extract_view(log, &mut view);
    (sim, view)
}

fn contains(area: &crate::view::AreaView, p: Vec2) -> bool {
    p.x >= area.min.x && p.x <= area.max.x && p.y >= area.min.y && p.y <= area.max.y
}

#[test]
fn every_repository_keeps_to_its_own_cell() {
    let log = uneven_log();
    let (sim, view) = run(&log, true, 1500);

    let names: Vec<&str> = view.areas.iter().map(|a| view.str(a.name)).collect();
    // order of first appearance
    assert_eq!(names, ["o:big", "o:small", "o:mid"]);

    for (i, a) in view.areas.iter().enumerate() {
        for b in &view.areas[i + 1..] {
            let apart = a.max.x <= b.min.x
                || b.max.x <= a.min.x
                || a.max.y <= b.min.y
                || b.max.y <= a.min.y;
            assert!(apart, "cells overlap: {a:?} {b:?}");
        }
    }
    for area in &view.areas {
        let prefix = format!("/{}/", view.str(area.name));
        let mut seen = 0;
        for (path, &d) in &sim.tree.dir_map {
            if !path.starts_with(&prefix) {
                continue;
            }
            let node = &sim.tree.dirs[d];
            assert!(
                contains(area, node.pos),
                "{path} at {:?} is outside {area:?}",
                node.pos
            );
            for &f in &node.files {
                let p = sim.tree.file_abs_pos(f);
                assert!(
                    contains(area, p),
                    "a file of {path} at {p:?} is outside {area:?}"
                );
            }
            seen += 1;
        }
        assert!(seen > 0, "{prefix}");
    }
    // the big repository gets the bigger cell
    let size = |n: &str| {
        let a = view.areas.iter().find(|a| view.str(a.name) == n).unwrap();
        (a.max - a.min).x * (a.max - a.min).y
    };
    assert!(size("o:big") > size("o:mid"));
    // no edge to the root, and no automatic rotation
    let root_edges = view
        .dirs
        .iter()
        .filter(|d| d.parent == Some(0) && d.draw_edge)
        .count();
    assert_eq!(root_edges, 0);
    assert_eq!(sim.rotation_remaining_angle, 0.0);
}

#[test]
fn each_area_is_named_in_its_own_rectangle_not_on_the_hidden_edge() {
    let log = uneven_log();
    // while the names still show
    let (_, view) = run(&log, true, 240);
    let mut named = 0;
    for label in &view.labels {
        let Some(area) = view
            .areas
            .iter()
            .find(|a| view.str(a.name) == view.str(label.text))
        else {
            continue;
        };
        match label.anchor {
            crate::view::LabelAnchor::WorldTopLeft { pos } => assert!(contains(area, pos)),
            other => panic!("{} is anchored at {other:?}", view.str(label.text)),
        }
        named += 1;
    }
    assert_eq!(named, 3);
}

#[test]
fn off_by_default_and_without_cells() {
    let log = uneven_log();
    let (sim, view) = run(&log, false, 300);
    assert_eq!(sim.option_value("repo-areas").unwrap(), "false");
    assert!(view.areas.is_empty());
    assert!(sim.tree.areas.slots.is_empty());
}

#[test]
fn the_roots_own_files_take_the_first_cell_around_the_root() {
    let log = make_log(&[(
        1000,
        "a",
        &[
            ("/README", A),
            ("/LICENSE", A),
            ("/src/a.c", A),
            ("/src/b.c", A),
            ("/doc/x.md", A),
        ],
    )]);
    let (sim, view) = run(&log, true, 600);
    let names: Vec<&str> = view.areas.iter().map(|a| view.str(a.name)).collect();
    assert_eq!(names[0], "");
    let mut sorted = names.clone();
    sorted.sort_unstable();
    assert_eq!(sorted, ["", "doc", "src"]);
    let root = &sim.tree.dirs[sim.tree.root()];
    assert_eq!(root.pos, Vec2::ZERO);
    assert!(contains(&view.areas[0], root.pos));
    for a in &view.areas[1..] {
        assert!(!contains(a, root.pos));
    }
}

#[test]
fn turning_areas_off_hands_the_layout_back_to_gource() {
    let log = uneven_log();
    let mut sim = new_sim();
    sim.set_option("repo-areas", "true").unwrap();
    for _ in 0..300 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(!sim.tree.areas.slots.is_empty());
    sim.set_option("repo-areas", "false").unwrap();
    for _ in 0..60 {
        sim.update(&log, 1.0 / 60.0);
    }
    let mut view = SceneView::default();
    sim.extract_view(&log, &mut view);
    assert!(view.areas.is_empty());
    assert!(sim.tree.areas.slots.is_empty());
    assert!(view.dirs.iter().all(|d| d.pos.is_finite()));
}

#[test]
fn areas_survive_seek_and_restart() {
    let log = uneven_log();
    let mut sim = new_sim();
    sim.set_option("repo-areas", "true").unwrap();
    for _ in 0..120 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.restart(&log);
    for _ in 0..900 {
        sim.update(&log, 1.0 / 60.0);
    }
    let mut view = SceneView::default();
    sim.extract_view(&log, &mut view);
    let names: Vec<&str> = view.areas.iter().map(|a| view.str(a.name)).collect();
    assert_eq!(names, ["o:big", "o:small", "o:mid"]);
}

/// Two days of simulated time at the default speed, in 60 Hz frames.
const TWO_DAYS: usize = 1200;

fn area_names(view: &SceneView) -> Vec<&str> {
    view.areas.iter().map(|a| view.str(a.name)).collect()
}

/// One repository, then a second whose first file is deep, a third, and a
/// shallow file of the second.
fn staged_log() -> EventLog {
    let day = 86_400;
    make_log(&[
        (0, "a", &[("/o:a/src/core/x.c", A), ("/o:a/docs/z.md", A)]),
        (day / 10, "a", &[("/o:a/lib/q.c", A), ("/o:a/README.md", A)]),
        // a repository whose first file is deep
        (3 * day, "b", &[("/o:b/src/deep/y.c", A)]),
        (7 * day, "c", &[("/o:c/c.c", A)]),
        // ...and then a shallow one, which forks a new node `/o:b/`
        (11 * day, "b", &[("/o:b/README.md", A)]),
    ])
}

#[test]
fn areas_are_named_by_top_level_directory_whatever_the_tree_root() {
    let log = staged_log();
    let mut sim = new_sim();
    sim.set_option("disable-auto-skip", "true").unwrap();
    sim.set_option("repo-areas", "true").unwrap();
    let mut view = SceneView::default();
    let step = |sim: &mut Simulation, frames: usize, view: &mut SceneView| {
        for _ in 0..frames {
            sim.update(&log, 1.0 / 60.0);
        }
        sim.extract_view(&log, view);
    };

    // one repository so far: the tree root is `/o:a/`, and the whole tree
    // is one area, Gource's own, with the root's edges
    // (names fade after five seconds without changes)
    step(&mut sim, 200, &mut view);
    assert_eq!(sim.tree.dirs[sim.tree.root()].abspath, "/o:a/");
    assert_eq!(area_names(&view), ["o:a"]);
    assert!(
        view.dirs.iter().any(|d| d.parent == Some(0) && d.draw_edge),
        "the repository's root keeps its edges"
    );
    let label = view
        .labels
        .iter()
        .find(|l| view.str(l.text) == "o:a")
        .expect("the single area is named");
    assert!(
        matches!(label.anchor, crate::view::LabelAnchor::WorldTopLeft { pos } if contains(&view.areas[0], pos))
    );

    // a second repository whose first file is deep is still `o:b`
    step(&mut sim, 2 * TWO_DAYS - 200, &mut view);
    assert_eq!(sim.tree.dirs[sim.tree.root()].abspath, "/");
    assert_eq!(area_names(&view), ["o:a", "o:b"]);
    step(&mut sim, 2 * TWO_DAYS, &mut view);
    assert_eq!(area_names(&view), ["o:a", "o:b", "o:c"]);
    // the fork above `o:b`'s deep node keeps its place in the order
    step(&mut sim, 2 * TWO_DAYS, &mut view);
    assert!(sim.tree.dir_map.contains_key("/o:b/"));
    assert_eq!(area_names(&view), ["o:a", "o:b", "o:c"]);
}

#[test]
fn a_seek_before_the_next_layout_draws_without_stale_areas() {
    let log = staged_log();
    let mut sim = new_sim();
    sim.set_option("disable-auto-skip", "true").unwrap();
    sim.set_option("repo-areas", "true").unwrap();
    for _ in 0..8000 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert_eq!(sim.tree.areas.slots.len(), 3);
    // back to the first repository alone: the other areas' nodes are gone
    sim.seek(&log, 0.1);
    let mut view = SceneView::default();
    // no update in between (a host redraws after seeking, before a frame)
    sim.extract_view(&log, &mut view);
    for _ in 0..60 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.extract_view(&log, &mut view);
    assert_eq!(area_names(&view), ["o:a"]);
}

#[test]
fn a_paused_seek_that_changes_no_file_keeps_the_cells() {
    let day = 86_400;
    // every file is added first; the rest only modifies them
    let mut specs: Vec<Spec> = vec![(
        0,
        "a",
        &[("/o:a/x.c", A), ("/o:b/y.c", A), ("/o:c/z.c", A)][..],
    )];
    for i in 1..20 {
        specs.push((i * day / 2, "a", &[("/o:a/x.c", M), ("/o:c/z.c", M)][..]));
    }
    let log = make_log(&specs);
    let mut sim = new_sim();
    sim.set_option("disable-auto-skip", "true").unwrap();
    sim.set_option("repo-areas", "true").unwrap();
    for _ in 0..2000 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.set_paused(true);
    sim.seek(&log, 0.9);
    let mut view = SceneView::default();
    for _ in 0..30 {
        sim.update(&log, 1.0 / 60.0);
        while sim.settle() {}
        sim.extract_view(&log, &mut view);
        assert_eq!(area_names(&view), ["o:a", "o:b", "o:c"]);
    }
}

#[test]
fn the_overview_fits_every_cell_whole_in_portrait_and_landscape() {
    let three = make_log(&[(0, "a", &[("/o:a/a.c", A), ("/o:b/b.c", A), ("/o:c/c.c", A)])]);
    let uneven = uneven_log();
    for log in [&three, &uneven] {
        for (w, h) in [(390, 844), (1280, 720), (844, 390), (720, 1280), (800, 800)] {
            let mut sim = new_sim();
            sim.set_viewport(w, h, 1.0);
            sim.set_option("disable-auto-skip", "true").unwrap();
            sim.set_option("repo-areas", "true").unwrap();
            for _ in 0..900 {
                sim.update(log, 1.0 / 60.0);
            }
            let mut view = SceneView::default();
            sim.extract_view(log, &mut view);
            assert!(view.areas.len() >= 3, "{w}x{h}");
            let clip = view.camera.world_to_clip(view.viewport);
            for area in &view.areas {
                for corner in [
                    area.min,
                    area.max,
                    Vec2::new(area.min.x, area.max.y),
                    Vec2::new(area.max.x, area.min.y),
                ] {
                    let p = clip * glam::Vec4::new(corner.x, corner.y, 0.0, 1.0);
                    let ndc = p.truncate().truncate() / p.w;
                    assert!(
                        ndc.x.abs() <= 1.0 && ndc.y.abs() <= 1.0,
                        "{w}x{h}: a corner of {} is off screen at {ndc:?}",
                        view.str(area.name)
                    );
                }
            }
        }
    }
}

/// The review's sequence: `o:z`'s first file goes away before `o:z` comes
/// back, so the files left at the end alone would order the areas
/// `o:b, o:a, o:z` although playback met `o:z` first.
fn vanished_first_log() -> EventLog {
    let day = 86_400;
    make_log(&[
        (0, "u", &[("/o:z/old.c", A)]),
        (day, "u", &[("/o:b/a.c", A)]),
        (2 * day, "u", &[("/o:z/old.c", D)]),
        (3 * day, "u", &[("/o:a/x.c", A)]),
        (4 * day, "u", &[("/o:z/new.c", A)]),
        (5 * day, "u", &[("/o:b/a.c", M)]),
        (6 * day, "u", &[("/o:z/new2.c", A)]),
        (7 * day, "u", &[("/o:b/a.c", M)]),
    ])
}

fn areas_sim(log: &EventLog) -> Simulation {
    let mut sim = new_sim();
    sim.set_option("seconds-per-day", "1").unwrap();
    sim.set_option("disable-auto-skip", "true").unwrap();
    sim.set_option("repo-areas", "true").unwrap();
    sim.set_option("file-idle-time", "0").unwrap();
    let _ = log;
    sim
}

fn names_after(sim: &mut Simulation, log: &EventLog) -> Vec<String> {
    while sim.settle() {}
    let mut view = SceneView::default();
    sim.update(log, 1.0 / 60.0);
    sim.extract_view(log, &mut view);
    area_names(&view).into_iter().map(str::to_string).collect()
}

#[test]
fn warm_seek_cold_seek_and_a_recording_put_the_areas_in_one_order() {
    let log = vanished_first_log();

    let mut warm = areas_sim(&log);
    for _ in 0..(9 * 60) {
        warm.update(&log, 1.0 / 60.0);
    }
    warm.seek(&log, 0.82);
    let warm = names_after(&mut warm, &log);

    let mut cold = areas_sim(&log);
    cold.seek(&log, 0.82);
    let cold = names_after(&mut cold, &log);

    let mut sliced = areas_sim(&log);
    sliced.set_option("start-position", "0.82").unwrap();
    let mut work = RecordPreparation::new(&sliced, &log);
    while !work.step(&mut sliced, &log) {}
    let sliced = names_after(&mut sliced, &log);

    assert_eq!(warm, ["o:z", "o:b", "o:a"]);
    assert_eq!(cold, warm);
    assert_eq!(sliced, warm);
}

#[test]
fn switched_on_while_paused_the_cells_take_their_places_without_playing() {
    let day = 86_400;
    let log = make_log(&[
        (0, "a", &[("/o:a/x.c", A), ("/o:b/y.c", A)]),
        (5 * day, "a", &[("/o:c/z.c", A)]),
    ]);
    let mut sim = new_sim();
    sim.set_option("disable-auto-skip", "true").unwrap();
    for _ in 0..300 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.set_paused(true);
    let (clock, cursor) = (sim.currtime, sim.cursor);
    sim.set_option("repo-areas", "true").unwrap();
    let mut view = SceneView::default();
    for _ in 0..120 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.extract_view(&log, &mut view);
    assert_eq!(area_names(&view), ["o:a", "o:b"]);
    let (a, b) = (&view.areas[0], &view.areas[1]);
    assert!(a.max.x <= b.min.x || b.max.x <= a.min.x || a.max.y <= b.min.y || b.max.y <= a.min.y);
    assert_eq!((sim.currtime, sim.cursor), (clock, cursor));

    // and switched off again, the cells go
    sim.set_option("repo-areas", "false").unwrap();
    sim.update(&log, 1.0 / 60.0);
    sim.extract_view(&log, &mut view);
    assert!(view.areas.is_empty());
}

/// One row of [`order_log`]: a code change, or a pull-request lifecycle row
/// (number, event, initial context).
#[derive(Clone, Copy)]
enum Row {
    Code(ChangeKind),
    Pr(u64, ChangeEvent, bool),
}

const ADD: Row = Row::Code(A);

fn opened(number: u64) -> Row {
    Row::Pr(number, ChangeEvent::PrOpened, false)
}

/// A log of `(day, user, path, row)`, then ten modifications of `/o:a/a.c`
/// so a seek or a recording at 82% (by time or by bytes) lands after the
/// interesting part.
fn order_log(entries: &[(f64, &str, &str, Row)]) -> EventLog {
    use crate::events::{PrChangeRecord, PrLifecycle, PrState};
    let day = 86_400.0;
    let mut log = EventLog::new();
    let push = |log: &mut EventLog, t: i64, user: &str, path: &str, row: Row| {
        let i = log.commit_count() as u64;
        let user = log.intern(user);
        let path = log.intern(path);
        match row {
            Row::Code(kind) => {
                let change = FileChange {
                    path,
                    kind,
                    colour: None,
                    event: ChangeEvent::Commit,
                };
                log.push_commit(t, user, [change], i * 10);
            }
            Row::Pr(number, event, initial) => {
                let kind = match event {
                    ChangeEvent::PrOpened | ChangeEvent::PrReopened => A,
                    ChangeEvent::PrMerged | ChangeEvent::PrClosed => D,
                    _ => M,
                };
                let change = FileChange {
                    path,
                    kind,
                    colour: None,
                    event,
                };
                let record = PrChangeRecord {
                    change_index: 0,
                    payload: PrPayload::Lifecycle(PrLifecycle {
                        number,
                        owner: user,
                        target: None,
                        created: t - 86_400,
                        state: PrState::Open,
                        initial,
                    }),
                };
                log.push_commit_attr_pr(t, user, &[change], i * 10, AttrSetId::NONE, &[record])
                    .unwrap();
            }
        }
    };
    for &(d, user, path, row) in entries {
        push(&mut log, (d * day) as i64, user, path, row);
    }
    let last = entries.last().map_or(0.0, |e| e.0);
    for k in 1..=10 {
        push(
            &mut log,
            ((last + k as f64) * day) as i64,
            "a",
            "/o:a/a.c",
            Row::Code(M),
        );
    }
    log.set_total_bytes(log.commit_count() as u64 * 10);
    log.set_complete(true);
    log
}

/// The areas live playback shows at about 82% of `log`, then those of a
/// warm seek there, a cold seek there and a recording prepared from there.
fn orders(log: &EventLog) -> [Vec<String>; 4] {
    let span = log.commit(log.commit_count() - 1).timestamp - log.commit(0).timestamp;
    let mut live = areas_sim(log);
    let frames = ((span as f64 / 86_400.0) * 0.82 * 60.0) as usize;
    for _ in 0..frames {
        live.update(log, 1.0 / 60.0);
    }
    let mut view = SceneView::default();
    live.extract_view(log, &mut view);
    let live_names = area_names(&view).into_iter().map(str::to_string).collect();
    live.seek(log, 0.82);
    let warm = names_after(&mut live, log);

    let mut cold = areas_sim(log);
    cold.seek(log, 0.82);
    let cold = names_after(&mut cold, log);

    let mut sliced = areas_sim(log);
    sliced.set_option("start-position", "0.82").unwrap();
    let mut work = RecordPreparation::new(&sliced, log);
    while !work.step(&mut sliced, log) {}
    let sliced = names_after(&mut sliced, log);
    [live_names, warm, cold, sliced]
}

#[test]
fn a_pull_request_opened_first_takes_its_place_in_every_path() {
    let log = order_log(&[
        (0.0, "a", "/o:a/a.c", ADD),
        (1.0, "x", "/o:x/.pull-requests/#1", opened(1)),
        (2.0, "w", "/o:w/.pull-requests/#2", opened(2)),
        (3.0, "b", "/o:b/b.c", ADD),
    ]);
    for names in orders(&log) {
        assert_eq!(names, ["o:a", "o:x", "o:w", "o:b"]);
    }
}

#[test]
fn areas_are_ordered_by_commit_not_by_which_user_arrives_first() {
    // "far" works in eight areas, then adds a file in o:x; a new user "near"
    // adds one in o:y just after and may reach it first
    let mut entries: Vec<(f64, &str, &str, Row)> = vec![(0.0, "far", "/o:a/a.c", ADD)];
    let paths: Vec<String> = (0..8).map(|i| format!("/o:r{i}/f.c")).collect();
    for (i, p) in paths.iter().enumerate() {
        entries.push((0.5 + i as f64 * 0.5, "far", p.as_str(), ADD));
    }
    entries.push((4.5, "far", "/o:x/f.c", ADD));
    entries.push((4.55, "near", "/o:y/g.c", ADD));
    let log = order_log(&entries);
    let want: Vec<String> = std::iter::once("o:a".to_string())
        .chain((0..8).map(|i| format!("o:r{i}")))
        .chain(["o:x".to_string(), "o:y".to_string()])
        .collect();
    for names in orders(&log) {
        assert_eq!(names, want);
    }
}

#[test]
fn a_repository_whose_first_change_is_a_deletion_takes_its_place_then() {
    let log = order_log(&[
        (0.0, "a", "/o:a/a.c", ADD),
        (1.0, "z", "/o:z/old.c", Row::Code(D)),
        (2.0, "b", "/o:b/b.c", ADD),
        (3.0, "z", "/o:z/new.c", ADD),
    ]);
    for names in orders(&log) {
        assert_eq!(names, ["o:a", "o:z", "o:b"]);
    }
}

#[test]
fn initial_pull_request_context_takes_its_place_in_every_path() {
    let log = order_log(&[
        (
            0.0,
            "x",
            "/o:x/.pull-requests/#1",
            Row::Pr(1, ChangeEvent::PrOpened, true),
        ),
        (1.0, "a", "/o:a/a.c", ADD),
        (2.0, "b", "/o:b/b.c", ADD),
        (3.0, "x", "/o:x/x.c", ADD),
    ]);
    for names in orders(&log) {
        assert_eq!(names, ["o:x", "o:a", "o:b"]);
    }
}

#[test]
fn a_pull_request_row_playback_declines_still_counts_in_every_path() {
    // a review comment on a pull request the log never opened
    let log = order_log(&[
        (0.0, "a", "/o:a/a.c", ADD),
        (
            1.0,
            "x",
            "/o:x/.pull-requests/#9",
            Row::Pr(9, ChangeEvent::ReviewCommented, false),
        ),
        (2.0, "b", "/o:b/b.c", ADD),
        (3.0, "x", "/o:x/x.c", ADD),
    ]);
    let all = orders(&log);
    for names in &all[1..] {
        assert_eq!(names, &all[0]);
    }
}

/// `o:b` then `o:a` before the gap, `o:a` then `o:b` after it.
fn gap_log() -> EventLog {
    order_log(&[
        (0.0, "b", "/o:b/old.c", ADD),
        (1.0, "a", "/o:a/old.c", ADD),
        (10.0, "a", "/o:a/new.c", ADD),
        (11.0, "b", "/o:b/new.c", ADD),
    ])
}

fn live_names(sim: &mut Simulation, log: &EventLog, frames: usize) -> Vec<String> {
    for _ in 0..frames {
        sim.update(log, 1.0 / 60.0);
    }
    let mut view = SceneView::default();
    sim.extract_view(log, &mut view);
    area_names(&view).into_iter().map(str::to_string).collect()
}

#[test]
fn a_start_date_gives_playback_and_seeks_one_order() {
    let log = gap_log();
    let start = |sim: &mut Simulation| {
        sim.set_option("start-date", "1970-01-06 00:00:00").unwrap();
    };
    let mut live = areas_sim(&log);
    start(&mut live);
    let played = live_names(&mut live, &log, 8 * 60);
    assert_eq!(played.len(), 2, "{played:?}");
    live.seek(&log, 0.82);
    let warm = names_after(&mut live, &log);

    let mut cold = areas_sim(&log);
    start(&mut cold);
    cold.seek(&log, 0.82);
    let cold = names_after(&mut cold, &log);

    assert_eq!(warm, played);
    assert_eq!(cold, played);
}

#[test]
fn a_live_start_position_gives_the_order_of_a_seek() {
    let log = gap_log();
    let mut live = areas_sim(&log);
    live.set_option("start-position", "0.14").unwrap();
    let played = live_names(&mut live, &log, 8 * 60);
    assert_eq!(played.len(), 2, "{played:?}");

    let mut cold = areas_sim(&log);
    cold.seek(&log, 0.82);
    let cold = names_after(&mut cold, &log);
    assert_eq!(cold, played);
}

#[test]
fn switched_on_mid_play_the_areas_take_the_order_of_what_was_played() {
    // o:z's first change is a deletion: the tree alone would order o:a, o:b, o:z
    let log = order_log(&[
        (0.0, "a", "/o:a/a.c", ADD),
        (1.0, "z", "/o:z/old.c", Row::Code(D)),
        (6.0, "b", "/o:b/b.c", ADD),
        (7.0, "z", "/o:z/new.c", ADD),
    ]);
    let mut sim = areas_sim(&log);
    sim.set_option("repo-areas", "false").unwrap();
    for _ in 0..(9 * 60) {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.set_option("repo-areas", "true").unwrap();
    let names = live_names(&mut sim, &log, 120);
    assert_eq!(names, ["o:a", "o:z", "o:b"]);
}
