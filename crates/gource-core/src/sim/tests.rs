// SPDX-License-Identifier: GPL-3.0-or-later

//! Simulation internals: the C++ golden comparison and unit tests of the
//! `Gource::logic` rules.

use glam::{Vec2, Vec3};

use super::*;
use crate::events::{ChangeEvent, ChangeKind, EventLog, FileChange};
use crate::input::{InputEvent, Key, PointerButton};
use crate::view::{FontRole, SceneView};

const GOLDEN: &str = include_str!("../../tests/golden/sim_golden.tsv");
const GOLDEN_GLIBC: &str = include_str!("../../tests/golden/sim_golden_glibc.tsv");
const SCENARIO: &str = include_str!("../../tests/golden/sim/scenario.log");

/// The scenario as the C++ harness reads it: `ts|user|action|path[|RRGGBB]`,
/// consecutive lines with the same timestamp and user form a commit.
fn scenario_log(text: &str) -> EventLog {
    let mut log = EventLog::new();
    let mut offset = 0u64;
    let mut current: Option<(i64, String, Vec<FileChange>, u64)> = None;
    for line in text.lines() {
        let line_offset = offset;
        offset += line.len() as u64 + 1;
        let f: Vec<&str> = line.split('|').collect();
        let ts: i64 = f[0].parse().unwrap();
        if current
            .as_ref()
            .is_some_and(|(t, u, _, _)| *t != ts || u != f[1])
        {
            let (t, u, changes, off) = current.take().unwrap();
            let uid = log.intern(&u);
            log.push_commit(t, uid, changes, off);
        }
        if current.is_none() {
            current = Some((ts, f[1].to_string(), Vec::new(), line_offset));
        }
        let path = format!("/{}", f[3]);
        let colour = f.get(4).filter(|c| c.len() == 6).map(|c| {
            let v = |i: usize| u8::from_str_radix(&c[i..i + 2], 16).unwrap();
            [v(0), v(2), v(4)]
        });
        let change = FileChange {
            path: log.intern(&path),
            kind: ChangeKind::from_action(f[2]),
            colour,
            event: ChangeEvent::Commit,
        };
        current.as_mut().unwrap().2.push(change);
    }
    if let Some((t, u, changes, off)) = current {
        let uid = log.intern(&u);
        log.push_commit(t, uid, changes, off);
    }
    log.set_total_bytes(offset);
    log.set_complete(true);
    log
}

fn hex(f: f32) -> String {
    format!("{:08x}", f.to_bits())
}

/// The rows `sim_golden.cpp`'s `snapshot` prints.
fn snapshot(sim: &Simulation, frame: usize, out: &mut Vec<String>) {
    let cp = sim.camera.pos;
    out.push(format!(
        "{frame}\tclock\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
        sim.currtime,
        sim.lasttime,
        hex(sim.subseconds),
        hex(sim.idle_time),
        hex(cp.x),
        hex(cp.y),
        hex(cp.z),
        hex(sim.rotation_remaining_angle),
        sim.commit_queue.len(),
        sim.cursor
    ));
    for (name, &u) in &sim.user_map {
        let user = &sim.users[u];
        out.push(format!(
            "{frame}\tuser\t{name}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            hex(user.pawn.pos.x),
            hex(user.pawn.pos.y),
            hex(user.pawn.accel.x),
            hex(user.pawn.accel.y),
            hex(user.alpha(&sim.settings)),
            hex(user.display_colour(&sim.settings).x),
            hex(user.action_interval),
            user.actions.len(),
            user.active_actions.len(),
            user.action_count,
            user.active_count
        ));
    }
    if !frame.is_multiple_of(100) {
        return;
    }
    for (path, &d) in &sim.tree.dir_map {
        let n = &sim.tree.dirs[d];
        out.push(format!(
            "{frame}\tdir\t{path}\t{}\t{}\t{}\t{}\t{}",
            hex(n.pos.x),
            hex(n.pos.y),
            hex(n.spos.x),
            hex(n.dir_radius),
            hex(n.col.x)
        ));
    }
    for (path, &f) in &sim.tree.file_map {
        let file = &sim.tree.files[f];
        let p = sim.tree.file_abs_pos(f);
        let c = file.colour();
        out.push(format!(
            "{frame}\tfile\t{path}\t{}\t{}\t{}\t{}\t{}\t{}",
            hex(p.x),
            hex(p.y),
            hex(file.alpha()),
            hex(c.x),
            hex(c.z),
            file.is_hidden() as i32
        ));
    }
}

fn new_sim() -> Simulation {
    let mut sim = Simulation::new(Settings::default());
    sim.set_viewport(1280, 720, 1.0);
    sim
}

/// Replays the golden scenario for 2400 frames and compares every
/// snapshot row with `golden`.
fn assert_matches_golden(mut sim: Simulation, golden: &str) {
    let log = scenario_log(SCENARIO);
    let mut rows = Vec::new();
    for frame in 1..=2400 {
        sim.update(&log, 1.0 / 60.0);
        if frame % 20 == 0 {
            snapshot(&sim, frame, &mut rows);
        }
    }

    let golden: Vec<&str> = golden.lines().filter(|l| !l.starts_with('#')).collect();
    assert!(golden.len() > 2000, "golden table too small");
    for (i, (got, want)) in rows.iter().zip(golden.iter()).enumerate() {
        assert_eq!(got, want, "row {i} differs");
    }
    assert_eq!(rows.len(), golden.len());
    // The scenario reaches an auto-rotation.
    assert!(golden.iter().any(|r| {
        let c: Vec<&str> = r.split('\t').collect();
        c[1] == "clock" && c[9] != "00000000"
    }));
}

/// Users, actions, the camera (incl. auto-rotation), the clock, auto-skip,
/// time travel, directory deletes and the tree, frame by frame against
/// Gource's own user.cpp / action.cpp / zoomcamera.cpp / dirnode.cpp driven
/// by a transcription of gource.cpp's logic (tests/golden/sim).
#[test]
fn simulation_matches_cpp_golden() {
    assert_matches_golden(new_sim(), GOLDEN);
}

/// The same scenario with `rand-mode glibc` against the harness built with
/// glibc's own `rand()`: every former `rand()` site draws from one global
/// generator in the C++ call order.
#[test]
fn simulation_matches_cpp_golden_with_glibc_rand() {
    let mut settings = Settings::default();
    settings.apply_option("rand-mode", "glibc").unwrap();
    let mut sim = Simulation::new(settings);
    sim.set_viewport(1280, 720, 1.0);
    assert_matches_golden(sim, GOLDEN_GLIBC);
}

/// `rand-mode` takes effect on restart, and switching back gives the keyed
/// run again.
#[test]
fn rand_mode_applies_on_restart() {
    let log = scenario_log(SCENARIO);
    let run = |sim: &mut Simulation| {
        for _ in 0..600 {
            sim.update(&log, 1.0 / 60.0);
        }
        sim.users
            .iter()
            .map(|(_, u)| (u.pawn.pos.x.to_bits(), u.pawn.pos.y.to_bits()))
            .collect::<Vec<_>>()
    };
    let mut sim = new_sim();
    let keyed = run(&mut sim);
    assert_eq!(
        sim.set_option("rand-mode", "glibc").unwrap(),
        OptionEffect::Restart
    );
    sim.restart(&log);
    let glibc = run(&mut sim);
    assert_ne!(keyed, glibc);
    sim.set_option("rand-mode", "keyed").unwrap();
    sim.restart(&log);
    assert_eq!(run(&mut sim), keyed);
}

fn change(log: &mut EventLog, path: &str, kind: ChangeKind) -> FileChange {
    FileChange {
        path: log.intern(path),
        kind,
        colour: None,
        event: ChangeEvent::Commit,
    }
}

type Spec<'a> = (i64, &'a str, &'a [(&'a str, ChangeKind)]);

/// One commit per entry: (timestamp, user, [(path, kind)]).
fn make_log(commits: &[Spec]) -> EventLog {
    let mut log = EventLog::new();
    for (i, (ts, user, changes)) in commits.iter().enumerate() {
        let u = log.intern(user);
        let cs: Vec<FileChange> = changes
            .iter()
            .map(|(p, k)| change(&mut log, p, *k))
            .collect();
        log.push_commit(*ts, u, cs, i as u64 * 10);
    }
    log.set_total_bytes(commits.len() as u64 * 10);
    log.set_complete(true);
    log
}

const A: ChangeKind = ChangeKind::Add;
const M: ChangeKind = ChangeKind::Modify;
const D: ChangeKind = ChangeKind::Delete;

fn key(c: char) -> InputEvent {
    InputEvent::Key {
        key: Key::Char(c),
        pressed: true,
        shift: false,
        ctrl: false,
    }
}

fn special(k: Key) -> InputEvent {
    InputEvent::Key {
        key: k,
        pressed: true,
        shift: false,
        ctrl: false,
    }
}

#[test]
fn commit_queue_holds_at_most_100_commits_ahead() {
    let mut log = EventLog::new();
    let u = log.intern("u");
    for i in 0..300 {
        let c = change(&mut log, &format!("/f{i}.c"), A);
        // all at the same second: everything is "due"
        log.push_commit(1000, u, [c], i as u64);
    }
    log.set_total_bytes(300);
    log.set_complete(true);

    let mut sim = new_sim();
    // The first readLog runs before currtime is set (0), so it stops after
    // one commit.
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(sim.cursor, 1);
    assert_eq!(sim.tree.file_count(), 1);
    // Then 100 are queued and all processed in the same frame (all due).
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(sim.cursor, 101);
    assert!(sim.commit_queue.is_empty());
    assert_eq!(sim.tree.file_count(), 101);
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(sim.cursor, 201);
}

#[test]
fn auto_skip_jumps_to_the_next_commit_after_three_idle_seconds() {
    let log = make_log(&[
        (1_000_000, "a", &[("/x.c", A)]),
        // 100 days later: at 10 s per day, 1000 s away without auto-skip
        (1_000_000 + 86400 * 100, "a", &[("/y.c", A)]),
    ]);
    let mut sim = new_sim();
    let mut frames = 0;
    while sim.tree.file_count() < 2 {
        sim.update(&log, 1.0 / 60.0);
        frames += 1;
        assert!(frames < 60 * 30, "auto-skip did not happen");
    }
    assert_eq!(sim.lasttime, 1_000_000 + 86400 * 100);

    // With auto-skip disabled the second commit is still far away.
    let mut sim = Simulation::new(Settings {
        auto_skip_seconds: -1.0,
        ..Settings::default()
    });
    for _ in 0..60 * 30 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert_eq!(sim.tree.file_count(), 1);
}

#[test]
fn time_travel_rewinds_unless_disabled() {
    let log = make_log(&[
        (2_000_000, "a", &[("/x.c", A)]),
        (1_000_000, "a", &[("/y.c", A)]),
    ]);
    let mut sim = new_sim();
    sim.update(&log, 1.0 / 60.0);
    sim.update(&log, 1.0 / 60.0);
    // the older commit is due immediately and rewinds the clock
    assert_eq!(sim.tree.file_count(), 2);
    assert!(sim.currtime < 2_000_000);
    assert_eq!(sim.lasttime, 1_000_000);

    let mut sim = Simulation::new(Settings {
        no_time_travel: true,
        ..Settings::default()
    });
    sim.update(&log, 1.0 / 60.0);
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(sim.tree.file_count(), 2);
    assert!(sim.currtime >= 2_000_000);
    assert_eq!(sim.lasttime, 2_000_000);
}

#[test]
fn users_are_deleted_ten_seconds_after_their_last_action() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    let mut sim = new_sim();
    let mut gone_at = None;
    for frame in 0..60 * 20 {
        sim.update(&log, 1.0 / 60.0);
        if sim.user_map.is_empty() && gone_at.is_none() && frame > 0 {
            gone_at = Some(frame);
        }
    }
    let gone_at = gone_at.expect("user deleted") as f32 / 60.0;
    // ~2 s of work, then 10 s idle
    assert!((11.0..14.0).contains(&gone_at), "{gone_at}");
    assert_eq!(sim.tree.file_count(), 1);
}

#[test]
fn file_key_counts_extensions_and_follows_deletes() {
    let log = make_log(&[
        (
            1000,
            "a",
            &[("/x.c", A), ("/y.c", A), ("/z.h", A), ("/README", A)],
        ),
        (1001, "a", &[("/y.c", D)]),
    ]);
    let mut sim = new_sim();
    for _ in 0..60 * 10 {
        sim.update(&log, 1.0 / 60.0);
    }
    let counts: Vec<(&str, i32)> = sim
        .file_key
        .iter()
        .map(|(e, k)| (e.as_str(), k.count))
        .collect();
    assert_eq!(counts, vec![("", 1), ("c", 1), ("h", 1)]);
    assert_eq!(sim.file_key["c"].colour, colour_hash(b"c", 31));

    let mut view = SceneView::default();
    sim.extract_view(&log, &mut view);
    let exts: Vec<(&str, u32)> = view
        .hud
        .extensions
        .iter()
        .map(|e| (view.str(e.ext), e.count))
        .collect();
    assert_eq!(exts, vec![("", 1), ("c", 1), ("h", 1)]);
}

#[test]
fn faded_key_entries_are_dropped_and_recreated_with_the_new_colour() {
    let mut log = EventLog::new();
    let u = log.intern("a");
    let path = log.intern("/x.c");
    let red = FileChange {
        path,
        kind: A,
        colour: Some([255, 0, 0]),
        event: ChangeEvent::Commit,
    };
    let blue = FileChange {
        path,
        kind: A,
        colour: Some([0, 0, 255]),
        event: ChangeEvent::Commit,
    };
    let del = FileChange {
        path,
        kind: D,
        colour: None,
        event: ChangeEvent::Commit,
    };
    log.push_commit(1000, u, [red], 0);
    log.push_commit(1000 + 86400, u, [del], 10);
    log.push_commit(1000 + 86400 * 3, u, [blue], 20);
    log.set_total_bytes(30);
    log.set_complete(true);

    let mut sim = Simulation::new(Settings {
        show_key: true,
        // no auto-skip: the entry has time to fade out before "blue"
        auto_skip_seconds: 100.0,
        ..Settings::default()
    });
    sim.set_viewport(1280, 720, 1.0);
    let mut view = SceneView::default();
    let mut saw_red = false;
    let mut dropped = false;
    for _ in 0..60 * 60 {
        sim.update(&log, 1.0 / 60.0);
        match sim.file_key.get("c") {
            Some(e) if e.colour == Vec3::X => saw_red = true,
            Some(_) => break,
            None => dropped = true,
        }
        // a zero count is not listed
        sim.extract_view(&log, &mut view);
        assert!(view.hud.extensions.iter().all(|e| e.count > 0));
        view.clear();
    }
    assert!(saw_red && dropped);
    assert_eq!(sim.file_key["c"].colour, Vec3::Z);
    assert_eq!(sim.file_key["c"].count, 1);
}

#[test]
fn recolour_key_reseeds_files_users_and_key() {
    let log = make_log(&[(1000, "alice", &[("/x.c", A)])]);
    let mut sim = new_sim();
    for _ in 0..30 {
        sim.update(&log, 1.0 / 60.0);
    }
    let f = sim.tree.find_file("/x.c").unwrap();
    assert_eq!(sim.tree.files[f].file_colour(), colour_hash(b"c", 31));
    sim.handle_input(key('s'));
    sim.update(&log, 1.0 / 60.0);
    let seed = sim.settings.hash_seed as i32;
    assert_ne!(seed, 31);
    assert!((1..=10000).contains(&seed));
    assert_eq!(sim.tree.files[f].file_colour(), colour_hash(b"c", seed));
    let u = sim.user_map["alice"];
    assert_eq!(sim.users[u].usercol, colour_hash(b"alice", seed));
    assert_eq!(sim.file_key["c"].colour, colour_hash(b"c", seed));
    assert_eq!(sim.option_value("hash-seed").unwrap(), seed.to_string());

    // set_option("hash-seed") recolours the same way
    sim.set_option("hash-seed", "77").unwrap();
    assert_eq!(sim.tree.files[f].file_colour(), colour_hash(b"c", 77));
}

#[test]
fn follow_user_and_highlight_options() {
    let log = make_log(&[
        (1000, "alice", &[("/x.c", A)]),
        (1000, "bob", &[("/y.c", A)]),
    ]);
    let mut sim = Simulation::new(Settings {
        follow_users: vec!["bob".into()],
        highlight_users: vec!["alice".into()],
        ..Settings::default()
    });
    sim.update(&log, 1.0 / 60.0);
    sim.update(&log, 1.0 / 60.0);
    let bob = sim.user_map["bob"];
    let alice = sim.user_map["alice"];
    assert_eq!(sim.selected_user, Some(bob));
    assert!(sim.users[alice].highlighted);
    assert!(!sim.users[bob].highlighted);

    sim.set_option("highlight-users", "true").unwrap();
    assert!(sim.users[bob].highlighted);
    sim.set_option("highlight-users", "false").unwrap();
    sim.set_option("highlight-user", "").unwrap();
    assert!(!sim.users[alice].highlighted);

    let mut view = SceneView::default();
    sim.extract_view(&log, &mut view);
    // the selected user's name is the last label, in the selected font
    let last = view.labels.last().unwrap();
    assert_eq!(last.font, FontRole::UserSelected);
    assert_eq!(view.str(last.text), "bob");
}

#[test]
fn camera_focus_frames_one_top_level_dir_and_survives_restart() {
    let log = make_log(&[
        (
            1000,
            "o/a",
            &[("/o:a/x.c", A), ("/o:a/y.c", A), ("/o:a/z.c", A)],
        ),
        (
            1000,
            "o/b",
            &[("/o:b/x.c", A), ("/o:b/y.c", A), ("/o:b/z.c", A)],
        ),
    ]);
    let run = |focus: &str| {
        let mut sim = new_sim();
        sim.set_camera_focus(focus);
        for _ in 0..600 {
            sim.update(&log, 1.0 / 60.0);
        }
        sim
    };
    let (whole, a, b) = (run(""), run("/o:a/"), run("/o:b/"));
    let centre = |sim: &Simulation, dir: &str| sim.tree.dir_bounds_under(dir).centre();
    let xy = |sim: &Simulation| Vec2::new(sim.camera.pos.x, sim.camera.pos.y);
    // Each focus moves the camera towards its own dir, not the whole tree.
    assert!(xy(&a).distance(centre(&a, "/o:a/")) < xy(&whole).distance(centre(&whole, "/o:a/")));
    assert!(xy(&b).distance(centre(&b, "/o:b/")) < xy(&whole).distance(centre(&whole, "/o:b/")));
    // A dir with nothing visible frames the whole tree.
    let missing = run("/o:missing/");
    assert_eq!(missing.camera.pos, whole.camera.pos);
    // Several dirs, one per line (the legacy /owner/repo/ layout is listed too).
    assert_eq!(run("/o/b/\n/o:b/").camera.pos, b.camera.pos);

    let mut sim = run("/o:a/");
    sim.restart(&log);
    assert_eq!(sim.camera_focus(), "/o:a/");
    sim.set_camera_focus("");
    assert_eq!(sim.camera_focus(), "");
}

#[test]
fn camera_mode_option_and_key() {
    let mut sim = new_sim();
    assert!(!sim.track_users);
    sim.set_option("camera-mode", "track").unwrap();
    assert!(sim.track_users);
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    sim.update(&log, 1.0 / 60.0);
    sim.handle_input(key('v'));
    assert!(!sim.track_users);
    assert_eq!(sim.option_value("camera-mode").unwrap(), "overview");
    sim.handle_input(InputEvent::PointerDown {
        x: 1.0,
        y: 1.0,
        button: PointerButton::Middle,
    });
    assert!(sim.track_users);
}

#[test]
fn keys_change_speed_time_scale_and_gravity() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    let mut sim = new_sim();
    sim.update(&log, 1.0 / 60.0);
    sim.handle_input(key('+'));
    assert_eq!(sim.settings.days_per_second, 0.2);
    // doubling up to 1, then whole days: 0.4, 0.8, 1.0
    for _ in 0..3 {
        sim.handle_input(key('='));
    }
    assert_eq!(sim.settings.days_per_second, 1.0);
    sim.handle_input(key('='));
    assert_eq!(sim.settings.days_per_second, 2.0);
    sim.handle_input(key('-'));
    assert_eq!(sim.settings.days_per_second, 1.0);
    sim.handle_input(key('-'));
    assert_eq!(sim.settings.days_per_second, 0.5);
    // a speed above Gource's 30 days a second stays
    for (now, after) in [(29.5, 30.0), (30.0, 30.0), (45.0, 45.0)] {
        sim.settings.days_per_second = now;
        sim.handle_input(key('+'));
        assert_eq!(sim.settings.days_per_second, after);
    }

    sim.handle_input(key('.'));
    assert_eq!(sim.settings.time_scale, 2.0);
    sim.handle_input(key(','));
    assert_eq!(sim.settings.time_scale, 1.0);
    sim.handle_input(key(','));
    assert_eq!(sim.settings.time_scale, 0.5);
    sim.handle_input(key('/'));
    assert_eq!(sim.settings.time_scale, 1.0);

    let g = sim.tree.config.force_gravity;
    sim.handle_input(key(']'));
    assert_eq!(sim.tree.config.force_gravity, (g as f64 * 1.1) as f32);
    sim.handle_input(key('T'));
    assert!(sim.settings.hide_tree);

    // u cycles: names -> hidden -> highlighted -> names
    sim.handle_input(key('u'));
    assert!(sim.settings.hide_usernames && !sim.settings.highlight_all_users);
    sim.handle_input(key('u'));
    assert!(!sim.settings.hide_usernames && sim.settings.highlight_all_users);
    sim.handle_input(key('u'));
    assert!(!sim.settings.hide_usernames && !sim.settings.highlight_all_users);

    // disable-input ignores keys
    sim.set_option("disable-input", "true").unwrap();
    sim.handle_input(key('t'));
    assert!(sim.settings.hide_tree);
}

#[test]
fn space_pauses_and_paused_frames_only_move_the_camera() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)]), (5000, "a", &[("/y.c", A)])]);
    let mut sim = new_sim();
    sim.update(&log, 1.0 / 60.0);
    sim.handle_input(special(Key::Space));
    assert!(sim.paused());
    let (t, cursor, runtime) = (sim.currtime, sim.cursor, sim.runtime);
    for _ in 0..120 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert_eq!(
        (sim.currtime, sim.cursor, sim.runtime),
        (t, cursor, runtime)
    );
    sim.handle_input(special(Key::Space));
    assert!(!sim.paused());
    sim.update(&log, 1.0 / 60.0);
    assert!(sim.currtime > t);
}

#[test]
fn wheel_zooms_within_limits() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    let mut sim = new_sim();
    sim.update(&log, 1.0 / 60.0);
    let before = -sim.camera.dest.z;
    sim.handle_input(InputEvent::Wheel { delta: 1.0 });
    assert!(sim.manual_zoom);
    assert_eq!(-sim.camera.dest.z, before * 1.1);
    for _ in 0..200 {
        sim.handle_input(InputEvent::Wheel { delta: -1.0 });
    }
    assert_eq!(-sim.camera.dest.z, sim.settings.camera_zoom_min);
    for _ in 0..200 {
        sim.handle_input(InputEvent::Wheel { delta: 1.0 });
    }
    assert_eq!(-sim.camera.dest.z, sim.settings.camera_zoom_max);
}

#[test]
fn default_font_scale_follows_the_viewport_until_set_explicitly() {
    let mut sim = Simulation::new(Settings::default());
    sim.set_viewport(1280, 720, 1.0);
    assert_eq!(sim.settings.font_scale, 1.0);
    sim.set_viewport(2560, 1599, 1.0);
    assert_eq!(sim.settings.font_scale, 1.0);
    sim.set_viewport(2560, 1600, 1.0);
    assert_eq!(sim.settings.font_scale, 2.0);
    sim.set_viewport(3840, 3200, 1.0);
    assert_eq!(sim.settings.font_scale, 3.0);
    // HiDPI: the DPI ratio is the scale, applied through ui_scale
    sim.set_viewport(3840, 2160, 2.0);
    assert_eq!(sim.settings.font_scale, 1.0);

    sim.set_option("font-scale", "1.5").unwrap();
    assert!(!sim.settings.default_font_scale);
    sim.set_viewport(3840, 3200, 1.0);
    assert_eq!(sim.settings.font_scale, 1.5);
    // an empty value restores the automatic scale at once
    sim.set_option("font-scale", "").unwrap();
    assert!(sim.settings.default_font_scale);
    assert_eq!(sim.settings.font_scale, 3.0);
    assert_eq!(sim.settings.scaled_font_size(), 48);

    // an explicit scale survives restart
    sim.set_option("font-scale", "2.5").unwrap();
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    sim.restart(&log);
    sim.set_viewport(1280, 720, 1.0);
    assert_eq!(sim.settings.font_scale, 2.5);
}

#[test]
fn dates_use_the_offset_in_force_at_each_timestamp() {
    // 1262304000 = 2010-01-01 00:00 UTC; 1277787455 = 2010-06-29 04:57:35 UTC
    let log = make_log(&[
        (1262304000, "a", &[("/x.c", A)]),
        (1277787455, "a", &[("/y.c", A)]),
    ]);
    let mut sim = Simulation::new(Settings {
        // CET in winter, CEST from 2010-03-28 01:00 UTC
        utc_offset_minutes: 60,
        utc_offset_changes: vec![(1269738000, 120)],
        ..Settings::default()
    });
    sim.set_viewport(1280, 720, 1.0);
    assert_eq!(sim.date_at(&log, 0.0).unwrap(), "Friday, 01 January, 2010");
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(
        sim.status(&log).display_date,
        "Friday, 01 January, 2010 01:00:00"
    );
    // a summer date given without a zone is read with the summer offset
    sim.set_option("start-date", "2010-06-29 06:57:35").unwrap();
    assert_eq!(sim.settings.start_timestamp, 1277787455);
    sim.restart(&log);
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(
        sim.status(&log).display_date,
        "Tuesday, 29 June, 2010 06:57:35"
    );
}

/// The host can supply the zone's offset table after the options were set:
/// dates and the stop date follow it, without a restart.
#[test]
fn utc_offsets_can_be_replaced_later() {
    let log = make_log(&[(1_230_000_720, "a", &[("/x.c", A)])]);
    let mut sim = new_sim();
    sim.set_option("stop-date", "2009-06-01 12:00:00").unwrap();
    // UTC-4 (summer time) everywhere: what a constant offset gives
    sim.set_utc_offsets(-240, Vec::new());
    assert_eq!(sim.settings().stop_timestamp, 1_243_872_000);
    for _ in 0..10 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(sim.status(&log).display_date.contains("22:52:00"));
    // UTC-5 until the change to summer time on 2009-03-08 07:00 UTC
    sim.set_utc_offsets(-300, vec![(1_236_495_600, -240)]);
    assert_eq!(sim.settings().stop_timestamp, 1_243_872_000);
    sim.update(&log, 1.0 / 60.0);
    assert!(sim.status(&log).display_date.contains("21:52:00"));
    assert_eq!(sim.date_at(&log, 0.0).unwrap(), "Monday, 22 December, 2008");
    // a stop date in winter moves with the table
    sim.set_option("stop-date", "2009-01-01 00:00:00").unwrap();
    assert_eq!(sim.settings().stop_timestamp, 1_230_786_000);
    sim.set_utc_offsets(-240, Vec::new());
    assert_eq!(sim.settings().stop_timestamp, 1_230_782_400);
}

#[test]
fn keypad_keys_zoom_and_shift_does_not_change_the_command() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    let mut sim = new_sim();
    sim.update(&log, 1.0 / 60.0);
    let dps = sim.settings.days_per_second;
    let before = -sim.camera.dest.z;
    sim.handle_input(special(Key::KeypadPlus));
    assert!(sim.manual_zoom);
    assert_eq!(-sim.camera.dest.z, before * 1.1);
    sim.handle_input(special(Key::KeypadMinus));
    assert_eq!(-sim.camera.dest.z, before * 1.1 / 1.1);
    assert_eq!(sim.settings.days_per_second, dps, "keypad keys only zoom");

    // Shift+'.', Shift+',', Shift+'/' run the time-scale commands
    sim.handle_input(key('>'));
    assert_eq!(sim.settings.time_scale, 2.0);
    sim.handle_input(key('<'));
    assert_eq!(sim.settings.time_scale, 1.0);
    sim.handle_input(key('<'));
    assert_eq!(sim.settings.time_scale, 0.5);
    sim.handle_input(key('?'));
    assert_eq!(sim.settings.time_scale, 1.0);
    // Shift+'[' / Shift+']' change gravity, Shift+'-' slows down
    let g = sim.tree.config.force_gravity;
    sim.handle_input(key('}'));
    assert_eq!(sim.tree.config.force_gravity, (g as f64 * 1.1) as f32);
    sim.handle_input(key('{'));
    assert_eq!(
        sim.tree.config.force_gravity,
        ((g as f64 * 1.1) as f32 as f64 / 1.1) as f32
    );
    sim.handle_input(key('_'));
    assert_eq!(sim.settings.days_per_second, dps * 0.5);
}

/// Screen position of world point `p` with Gource's mousetrace formula
/// inverted.
fn screen_of(sim: &Simulation, p: Vec2) -> Vec2 {
    let cam = sim.camera.pos;
    let (w, h) = (sim.viewport.x, sim.viewport.y);
    let q = (p - cam.truncate()) / cam.z;
    Vec2::new((w - q.x * h) / 2.0, (1.0 - q.y) * h / 2.0)
}

#[test]
fn clicking_a_file_selects_it_and_clicking_space_deselects() {
    let log = make_log(&[(1000, "a", &[("/src/x.c", A)])]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    // let the user arrive and finish, the file appear
    for _ in 0..300 {
        sim.update(&log, 1.0 / 60.0);
        sim.extract_view(&log, &mut view);
    }
    let f = sim.tree.find_file("/src/x.c").unwrap();
    let target = screen_of(&sim, sim.tree.file_abs_pos(f));
    sim.handle_input(InputEvent::PointerMove {
        x: target.x,
        y: target.y,
        buttons: 0,
    });
    sim.update(&log, 1.0 / 60.0);
    sim.extract_view(&log, &mut view);
    assert_eq!(sim.hover_file, Some(f));
    // hover text box: name, then the path without its leading '/'
    let tb = view.hud.textbox.as_ref().expect("text box");
    let lines: Vec<&str> = tb.lines.iter().map(|&l| view.str(l)).collect();
    assert_eq!(lines, vec!["x.c", "src/"]);

    sim.handle_input(InputEvent::PointerDown {
        x: target.x,
        y: target.y,
        button: PointerButton::Left,
    });
    sim.update(&log, 1.0 / 60.0);
    sim.extract_view(&log, &mut view);
    sim.handle_input(InputEvent::PointerUp {
        x: target.x,
        y: target.y,
        button: PointerButton::Left,
    });
    assert_eq!(sim.selected_file, Some(f));
    assert!(sim.tree.files[f].pawn.selected);
    let last = view.labels.last().unwrap();
    assert_eq!(last.font, FontRole::FileSelected);
    assert_eq!(view.str(last.text), "x.c");
    // a selected file shows no text box
    assert!(view.hud.textbox.is_none());

    // click on empty space: deselect and start a background drag
    sim.handle_input(InputEvent::PointerMove {
        x: 5.0,
        y: 5.0,
        buttons: 0,
    });
    sim.handle_input(InputEvent::PointerDown {
        x: 5.0,
        y: 5.0,
        button: PointerButton::Left,
    });
    sim.update(&log, 1.0 / 60.0);
    sim.extract_view(&log, &mut view);
    assert_eq!(sim.selected_file, None);
    assert!(sim.mousedragged && sim.manual_camera && sim.grab_mouse);
    // dragging pans the camera by the relative motion
    let before = sim.camera.pos;
    sim.handle_input(InputEvent::PointerMove {
        x: 25.0,
        y: 5.0,
        buttons: buttons::LEFT,
    });
    sim.update(&log, 1.0 / 60.0);
    assert!(sim.camera.pos.x > before.x);
    sim.handle_input(InputEvent::PointerUp {
        x: 25.0,
        y: 5.0,
        button: PointerButton::Left,
    });
    assert!(!sim.mousedragged && !sim.grab_mouse);
}

#[test]
fn right_drag_rotates_about_the_camera() {
    let log = make_log(&[(1000, "a", &[("/src/x.c", A), ("/doc/y.md", A)])]);
    let mut sim = new_sim();
    for _ in 0..120 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.handle_input(InputEvent::PointerMove {
        x: 100.0,
        y: 100.0,
        buttons: 0,
    });
    sim.handle_input(InputEvent::PointerDown {
        x: 100.0,
        y: 100.0,
        button: PointerButton::Right,
    });
    assert!(sim.grab_mouse);
    sim.handle_input(InputEvent::PointerMove {
        x: 120.0,
        y: 101.0,
        buttons: buttons::RIGHT,
    });
    assert!(sim.manual_rotate);
    let expected = (5.0f32 as f64 * crate::frustum::DEGREES_TO_RADIANS) as f32;
    assert_eq!(sim.rotate_angle, expected);
    let d = sim.tree.dir_map["/src/"];
    let before = sim.tree.dirs[d].pos;
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(sim.rotate_angle, 0.0);
    assert_ne!(sim.tree.dirs[d].pos, before);
}

#[test]
fn tab_selects_users_in_tag_order() {
    let log = make_log(&[(1000, "b", &[("/x.c", A)]), (1000, "a", &[("/y.c", A)])]);
    let mut sim = new_sim();
    for _ in 0..90 {
        sim.update(&log, 1.0 / 60.0);
    }
    // tags: x.c 1, b 2, y.c 3, a 4
    sim.handle_input(special(Key::Tab));
    assert_eq!(sim.selected_user, Some(sim.user_map["b"]));
    sim.handle_input(special(Key::Tab));
    assert_eq!(sim.selected_user, Some(sim.user_map["a"]));
    sim.handle_input(special(Key::Tab));
    assert_eq!(sim.selected_user, Some(sim.user_map["b"]));
}

#[test]
fn seek_continues_from_the_fraction() {
    let mut log = hundred_commit_log(true);
    let mut sim = new_sim();
    for _ in 0..10 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.seek(&log, 0.5);
    assert!(!sim.paused());
    assert_eq!(sim.cursor, 50);
    assert_eq!(sim.tree.file_count(), 50);
    assert!(sim.status(&log).seekable);

    // an incomplete log cannot be seeked
    log.set_complete(false);
    let cursor = sim.cursor;
    sim.seek(&log, 0.1);
    assert_eq!(sim.cursor, cursor);
    assert!(!sim.status(&log).seekable);

    // date_at peeks at the date under a slider position
    log.set_complete(true);
    let date = sim.date_at(&log, 0.0).unwrap();
    assert_eq!(date, "Thursday, 01 January, 1970");
    assert_eq!(sim.date_at(&log, 1.0), None);
}

/// 100 commits, one new file each, 100000 s apart (10 bytes per commit).
fn hundred_commit_log(complete: bool) -> EventLog {
    let mut log = EventLog::new();
    let u = log.intern("u");
    for i in 0..100 {
        let c = change(&mut log, &format!("/f{i}.c"), A);
        log.push_commit(1000 + i * 100_000, u, [c], i as u64 * 10);
    }
    log.set_total_bytes(1000);
    log.set_complete(complete);
    log
}

#[test]
fn restart_ends_a_pause_so_the_scene_refills() {
    let log = hundred_commit_log(true);
    let mut sim = new_sim();
    for _ in 0..120 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.set_paused(true);
    sim.restart(&log);
    assert!(!sim.paused(), "a restart is a reset: the pause ends");
    for _ in 0..120 {
        sim.update(&log, 1.0 / 60.0);
    }
    let s = sim.status(&log);
    assert!(s.files > 0 && s.commits_processed > 0, "{s:?}");
}

#[test]
fn start_position_waits_for_a_streamed_log_to_complete() {
    let settings = Settings {
        start_position: 0.5,
        ..Settings::default()
    };

    // complete from the start: seek once at init
    let complete = hundred_commit_log(true);
    let mut sim = Simulation::new(settings.clone());
    sim.set_viewport(1280, 720, 1.0);
    sim.update(&complete, 1.0 / 60.0);
    assert_eq!(sim.status(&complete).commits_processed, 51);
    assert!(sim.tree.find_file("/f50.c").is_some());

    // streamed: plays from the start until the log completes, then seeks
    let mut log = hundred_commit_log(false);
    let mut sim = Simulation::new(settings);
    sim.set_viewport(1280, 720, 1.0);
    for _ in 0..30 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(sim.tree.find_file("/f0.c").is_some());
    assert!(sim.pending_start_position);
    log.set_complete(true);
    sim.update(&log, 1.0 / 60.0);
    assert!(!sim.pending_start_position);
    let s = sim.status(&log);
    assert_eq!(s.commits_processed, 51);
    assert!((s.log_fraction - 0.51).abs() < 1e-6, "{s:?}");
    assert!(sim.tree.find_file("/f0.c").is_none());
    assert!(sim.tree.find_file("/f50.c").is_some());

    // applied once only
    for _ in 0..30 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(sim.status(&log).commits_processed >= 51);
}

#[test]
fn streaming_log_waits_then_continues() {
    let mut log = EventLog::new();
    let u = log.intern("u");
    let push = |log: &mut EventLog, i: u64| {
        let p = log.intern(&format!("/d{}/f{i}.c", i % 3));
        log.push_commit(
            1000 + i as i64 * 3600,
            u,
            [FileChange {
                path: p,
                kind: A,
                colour: None,
                event: ChangeEvent::Commit,
            }],
            i * 20,
        );
    };

    let mut sim = new_sim();
    // empty, incomplete: loading
    for _ in 0..10 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(!sim.initialised);
    assert!(!sim.status(&log).finished);

    for i in 0..5 {
        push(&mut log, i);
    }
    for _ in 0..600 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert_eq!(sim.tree.file_count(), 5);
    let s = sim.status(&log);
    assert!(!s.finished, "an incomplete log waits");
    assert!(!s.seekable);
    // no position until the log is complete (the byte total still grows)
    assert_eq!(s.fraction, 0.0);

    for i in 5..10 {
        push(&mut log, i);
    }
    log.set_complete(true);
    log.set_total_bytes(200);
    for _ in 0..600 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert_eq!(sim.tree.file_count(), 10);
    let s = sim.status(&log);
    assert!(s.finished);
    assert_eq!(s.fraction, 1.0);
}

/// A stop condition ends one pass, not the session: seeking (or looping)
/// starts a new pass that plays until the condition is reached again.
#[test]
fn seeking_after_a_stop_condition_plays_again() {
    let log = hundred_commit_log(true);
    let fast = Settings {
        days_per_second: 10.0,
        ..Settings::default()
    };
    let stop_date = |extra: Settings| {
        Simulation::new(Settings {
            stop_timestamp: 1000 + 30 * 100_000,
            ..extra
        })
    };
    let run = |sim: &mut Simulation, frames: usize| {
        for _ in 0..frames {
            sim.update(&log, 1.0 / 60.0);
        }
    };
    let cases = [
        stop_date(fast.clone()),
        Simulation::new(Settings {
            stop_position: 0.3,
            ..fast.clone()
        }),
        Simulation::new(Settings {
            stop_at_end: true,
            ..fast.clone()
        }),
    ];
    for mut sim in cases {
        sim.set_viewport(1280, 720, 1.0);
        run(&mut sim, 60 * 60);
        assert!(sim.stop_position_reached, "{:?}", sim.status(&log));
        assert!(sim.status(&log).finished);
        sim.seek(&log, 0.1);
        assert!(!sim.status(&log).finished);
        run(&mut sim, 60);
        let s = sim.status(&log);
        assert!(s.files > 0 && s.commits_processed > 10, "{s:?}");
    }

    // loop + stop date: every pass replays the start
    let mut sim = stop_date(Settings {
        loop_playback: true,
        ..fast.clone()
    });
    sim.set_viewport(1280, 720, 1.0);
    let (mut passes, mut last_cursor) = (0, 0);
    for _ in 0..60 * 120 {
        sim.update(&log, 1.0 / 60.0);
        if sim.cursor < last_cursor {
            passes += 1;
            assert!(sim.tree.find_file("/f0.c").is_some());
        }
        last_cursor = sim.cursor;
        assert!(sim.cursor <= 32, "never plays past the stop date");
    }
    assert!(passes >= 2, "{passes} loops");
}

/// Timestamps at the ends of i64 (a saturated `atoll` in the log reader)
/// neither overflow the clock nor break date formatting.
#[test]
fn extreme_timestamps_do_not_overflow_the_clock() {
    let log = make_log(&[
        (i64::MAX - 5, "a", &[("/x.c", A)]),
        (i64::MAX, "a", &[("/y.c", A)]),
        (i64::MIN, "b", &[("/z.c", A)]),
        (1_000_000, "b", &[("/w.c", A)]),
    ]);
    let mut sim = Simulation::new(Settings {
        utc_offset_minutes: 14 * 60,
        ..Settings::default()
    });
    sim.set_viewport(1280, 720, 1.0);
    let mut view = SceneView::default();
    for _ in 0..60 * 20 {
        sim.update(&log, 1.0 / 60.0);
        sim.extract_view(&log, &mut view);
        let _ = sim.date_at(&log, 0.3);
        assert!(sim.currtime >= i64::MAX - 5 || sim.currtime <= 1_000_000 + 86400 * 1000);
    }
    assert_eq!(sim.status(&log).commits_processed, 4);
}

#[test]
fn stop_conditions_and_loop() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)]), (2000, "a", &[("/y.c", A)])]);
    let mut sim = Simulation::new(Settings {
        stop_at_time: 0.5,
        ..Settings::default()
    });
    for _ in 0..60 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(sim.stop_position_reached);

    // loop: after the log ends and everything is idle, start again
    let mut sim = Simulation::new(Settings {
        loop_playback: true,
        ..Settings::default()
    });
    let mut restarted = false;
    let mut seen_two = false;
    for _ in 0..60 * 40 {
        sim.update(&log, 1.0 / 60.0);
        if sim.tree.file_count() == 2 {
            seen_two = true;
        }
        if seen_two && sim.tree.file_count() < 2 {
            restarted = true;
            break;
        }
    }
    assert!(restarted, "loop playback restarts from the beginning");
}

#[test]
fn deleting_a_selected_hovered_file_clears_both() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)]), (1001, "a", &[("/x.c", D)])]);
    let mut sim = new_sim();
    sim.update(&log, 1.0 / 60.0);
    let f = sim.tree.find_file("/x.c").unwrap();
    sim.select_file(Some(f));
    sim.hover_file = Some(f);
    for _ in 0..600 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(sim.tree.find_file("/x.c").is_none());
    assert_eq!(sim.selected_file, None);
    assert_eq!(sim.hover_file, None);
}

#[test]
fn directory_delete_removes_every_file_below() {
    let log = make_log(&[
        (
            1000,
            "a",
            &[("/a/b/x.c", A), ("/a/b/c/y.c", A), ("/a/z.c", A)],
        ),
        (1001, "a", &[("/a/b/", D)]),
        // adding or modifying a directory path is ignored
        (1002, "a", &[("/a/", M)]),
    ]);
    let mut sim = new_sim();
    for _ in 0..60 * 8 {
        sim.update(&log, 1.0 / 60.0);
    }
    let files: Vec<&str> = sim.tree.file_map.keys().map(String::as_str).collect();
    assert_eq!(files, vec!["/a/z.c"]);
}

#[test]
fn extract_view_before_the_first_commit_is_the_loading_screen() {
    let log = EventLog::new();
    let mut sim = new_sim();
    let mut view = SceneView::default();
    sim.update(&log, 1.0 / 60.0);
    sim.extract_view(&log, &mut view);
    assert!(view.dirs.is_empty());
    assert_eq!(view.background, sim.settings.background_colour);
    assert_eq!(view.viewport, Vec2::new(1280.0, 720.0));
}

#[test]
fn message_and_splash_timers() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    let mut sim = new_sim();
    sim.set_message("hello");
    sim.show_splash();
    let mut view = SceneView::default();
    sim.update(&log, 1.0 / 60.0);
    sim.extract_view(&log, &mut view);
    let (text, remaining) = view.hud.message.unwrap();
    assert_eq!(view.str(text), "hello");
    assert!(remaining < 5.0 && remaining > 4.9);
    assert!(view.hud.splash > 14.9);
    for _ in 0..60 * 6 {
        sim.update(&log, 1.0 / 60.0);
    }
    sim.extract_view(&log, &mut view);
    assert!(view.hud.message.is_none());
}

#[test]
fn file_idle_time_at_end_replaces_the_idle_time_and_restart_restores_it() {
    let log = make_log(&[(1000, "a", &[("/x.c", A)])]);
    let mut sim = Simulation::new(Settings {
        file_idle_time_at_end: 2.0,
        ..Settings::default()
    });
    sim.update(&log, 1.0 / 60.0);
    sim.update(&log, 1.0 / 60.0);
    assert_eq!(sim.settings.file_idle_time, 2.0);
    for _ in 0..60 * 8 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert_eq!(sim.tree.file_count(), 0, "the file idled out");
    sim.restart(&log);
    assert_eq!(sim.settings.file_idle_time, 0.0);
}

#[test]
fn pull_request_merges_and_closes_have_their_own_beams() {
    use crate::action::{CREATE_COLOUR, PR_CLOSED_COLOUR, PR_MERGED_COLOUR, REMOVE_COLOUR};

    let mut log = EventLog::new();
    let pr = |log: &mut EventLog, path: &str, kind: ChangeKind, event: ChangeEvent| FileChange {
        path: log.intern(path),
        kind,
        colour: None,
        event,
    };
    let alice = log.intern("alice");
    let bob = log.intern("bob");
    let commits = [
        (
            1000,
            alice,
            pr(&mut log, "/src/a.c", A, ChangeEvent::Commit),
        ),
        (
            1001,
            alice,
            pr(&mut log, "/pull requests/#1 One", A, ChangeEvent::PrOpened),
        ),
        (
            1001,
            bob,
            pr(&mut log, "/pull requests/#2 Two", A, ChangeEvent::PrOpened),
        ),
        (
            1002,
            alice,
            pr(&mut log, "/pull requests/#1 One", D, ChangeEvent::PrMerged),
        ),
        (
            1003,
            bob,
            pr(&mut log, "/pull requests/#2 Two", D, ChangeEvent::PrClosed),
        ),
        (1004, bob, pr(&mut log, "/src/a.c", D, ChangeEvent::Commit)),
    ];
    for (i, (ts, user, change)) in commits.into_iter().enumerate() {
        log.push_commit(ts, user, [change], i as u64 * 10);
    }
    log.set_total_bytes(60);
    log.set_complete(true);

    let mut sim = new_sim();
    let mut colours = Vec::new();
    for _ in 0..30 {
        sim.update(&log, 1.0 / 60.0);
        for (_, user) in sim.users.iter() {
            for a in user.actions.iter().chain(&user.active_actions) {
                if !colours.contains(&a.colour) {
                    colours.push(a.colour);
                }
            }
        }
    }
    for c in [
        CREATE_COLOUR,
        PR_MERGED_COLOUR,
        PR_CLOSED_COLOUR,
        REMOVE_COLOUR,
    ] {
        assert!(colours.contains(&c), "{c:?} in {colours:?}");
    }
    assert_eq!(colours.len(), 4, "{colours:?}");
}

#[path = "areas_tests.rs"]
mod areas;

/// `scene_dump` (viewer#234's GPU budget page) walks the tree in the scene
/// view's order: its files are the view's file discs, one for one, and each
/// file's directory index points at a dumped directory.
#[test]
fn scene_dump_matches_the_scene_views_files() {
    let log = scenario_log(SCENARIO);
    let mut sim = new_sim();
    for _ in 0..60 * 20 {
        sim.update(&log, 1.0 / 60.0);
    }
    let mut view = SceneView::default();
    sim.extract_view(&log, &mut view);
    let dump = sim.scene_dump(&view);

    let u32_at = |o: usize| u32::from_le_bytes(dump[o..o + 4].try_into().unwrap());
    let f32_at = |o: usize| f32::from_le_bytes(dump[o..o + 4].try_into().unwrap());
    assert_eq!(&dump[..4], b"GSCN");
    assert_eq!(u32_at(4), 1);
    let (ndirs, nfiles) = (u32_at(8) as usize, u32_at(12) as usize);
    assert!(nfiles > 0);
    assert_eq!(nfiles, view.files.len());
    assert_eq!(dump.len(), 16 + ndirs * 28 + nfiles * 36 + 12);

    let files = 16 + ndirs * 28;
    for (i, file) in view.files.iter().enumerate() {
        let o = files + i * 36;
        assert!((u32_at(o) as usize) < ndirs);
        assert_eq!(f32_at(o + 4), file.pos.x);
        assert_eq!(f32_at(o + 8), file.pos.y);
        assert_eq!(f32_at(o + 12), file.size.x);
        assert_eq!(f32_at(o + 16), file.size.y);
        assert_eq!(f32_at(o + 20), file.colour.x);
        assert_eq!(f32_at(o + 24), file.colour.y);
        assert_eq!(f32_at(o + 28), file.colour.z);
        assert_eq!(f32_at(o + 32), file.alpha);
    }
    // Every dumped directory is one of the view's, in the view's order.
    let mut next = 0;
    for d in 0..ndirs {
        let (x, y, radius) = (
            f32_at(16 + d * 28),
            f32_at(20 + d * 28),
            f32_at(24 + d * 28),
        );
        let found = view.dirs[next..]
            .iter()
            .position(|v| v.in_frustum && v.pos.x == x && v.pos.y == y && v.radius == radius)
            .expect("dumped directory not in the scene view");
        next += found + 1;
    }
    let camera = files + nfiles * 36;
    assert_eq!(f32_at(camera), view.camera.target.x);
    assert_eq!(f32_at(camera + 4), view.camera.target.y);
    assert_eq!(
        f32_at(camera + 8),
        (view.camera.target.z - view.camera.pos.z).abs()
    );
}

/// File sleeping in shadow mode (viewer#234): over the golden scenario,
/// with frame times of 1/144 and 1/60 s (`update` caps a step at 1/60) and
/// a 10 s idle time, a recolour, a label-time
/// change, a selection and a pull through the selection's deselect, every
/// sleeping file and every reusable colour sum is predicted bit for bit,
/// and the shadow leaves the run unchanged. Skip mode, through the same,
/// leaves every file as the reference path does, and skips.
#[test]
fn sleep_shadow_predicts_every_sleeping_file_exactly() {
    let log = scenario_log(SCENARIO);
    let fixed: &[f32] = &[1.0 / 60.0];
    let varied: &[f32] = &[1.0 / 60.0, 1.0 / 30.0, 1.0 / 144.0, 0.05, 1.0 / 60.0];
    for (idle, dts) in [(None, fixed), (Some("10"), varied)] {
        let mut plain = new_sim();
        let mut shadow = new_sim();
        let mut skip = new_sim();
        for sim in [&mut plain, &mut shadow, &mut skip] {
            if let Some(idle) = idle {
                sim.set_option("file-idle-time", idle).unwrap();
            }
        }
        shadow.enable_sleep_shadow();
        skip.enable_file_sleep();
        let (mut a, mut b) = (SceneView::default(), SceneView::default());
        let mut stale = 0;
        for frame in 0..2400 {
            let dt = dts[frame % dts.len()];
            for sim in [&mut plain, &mut shadow, &mut skip] {
                match frame {
                    900 => {
                        let f = sim
                            .tree
                            .files
                            .iter()
                            .find(|(_, file)| !file.is_hidden())
                            .map(|(id, _)| id);
                        sim.select_file(f);
                    }
                    1000 => sim.select_file(None),
                    1200 => sim.handle_input(key('s')),
                    1500 => {
                        sim.set_option("filename-time", "2").unwrap();
                    }
                    _ => {}
                }
                sim.update(&log, dt);
            }
            plain.extract_view(&log, &mut a);
            shadow.extract_view(&log, &mut b);
            assert_eq!(
                crate::view_hash::hash_view(&a),
                crate::view_hash::hash_view(&b),
                "frame {frame}"
            );
            skip.extract_view(&log, &mut b);
            assert_eq!(
                crate::view_hash::hash_view(&a),
                crate::view_hash::hash_view(&b),
                "frame {frame}"
            );
            stale += assert_same_state(&plain, &skip, &format!("frame {frame}"));
        }
        // (with `force-file-sleep` the reference path is left behind too)
        assert!(
            stale > 0 || cfg!(feature = "force-file-sleep"),
            "skip mode never left a file behind"
        );
        let skipped = skip.sleep_stats().unwrap();
        assert!(skipped.asleep_calls > skipped.file_calls / 4, "{skipped:?}");
        let stats = shadow.sleep_stats().unwrap();
        assert!(stats.exact(), "{stats:?}");
        assert!(stats.asleep_calls > stats.file_calls / 4, "{stats:?}");
        assert!(
            stats.dir_prefix_terms > 0 && stats.dir_cached > 0,
            "{stats:?}"
        );
        assert!(stats.wakes_hook > 0, "{stats:?}");
        if idle.is_some() {
            assert!(stats.wakes_dt > 0 && stats.wakes_deadline > 0, "{stats:?}");
        }
    }
}

/// The shadow's check is not vacuous: changing a sleeping file's colour
/// behind the wake hooks is caught as a missed wake.
#[test]
fn sleep_shadow_catches_a_change_without_a_wake() {
    let log = scenario_log(SCENARIO);
    let mut sim = new_sim();
    sim.enable_sleep_shadow();
    for _ in 0..900 {
        sim.update(&log, 1.0 / 60.0);
    }
    assert!(sim.sleep_stats().unwrap().asleep_calls > 0);
    let (f, _) = sim
        .tree
        .files
        .iter()
        .find(|(_, file)| !file.is_hidden())
        .unwrap();
    sim.tree.files[f].file_colour = Vec3::new(0.25, 0.5, 0.75);
    sim.update(&log, 1.0 / 60.0);
    let stats = sim.sleep_stats().unwrap();
    assert_eq!(stats.missed_wakes, 1, "{stats:?}");
    assert!(!stats.exact());

    // Moving a sleeping file's clock (elapsed is not in the fingerprint)
    // is caught as a model error.
    for _ in 0..300 {
        sim.update(&log, 1.0 / 60.0);
    }
    let before = sim.sleep_stats().unwrap();
    let (f, _) = sim
        .tree
        .files
        .iter()
        .find(|(_, file)| !file.is_hidden())
        .unwrap();
    sim.tree.files[f].pawn.elapsed += 1.0;
    sim.update(&log, 1.0 / 60.0);
    let stats = sim.sleep_stats().unwrap().since(&before);
    assert_eq!(stats.model_errors, 1, "{stats:?}");
}

/// The shadow through what changes a file from outside a frame or changes
/// the step: time-scale up and down (steps up to 4/60 s), a seek with its
/// settle ticks, idle times switched on and off mid-run, and a restart;
/// and skip mode through the same, equal to the reference path.
#[test]
fn sleep_shadow_holds_through_seeks_time_scale_and_idle_changes() {
    let log = scenario_log(SCENARIO);
    let mut plain = new_sim();
    let mut shadow = new_sim();
    let mut skip = new_sim();
    shadow.enable_sleep_shadow();
    skip.enable_file_sleep();
    let (mut a, mut b) = (SceneView::default(), SceneView::default());
    let mut total = SleepStats::default();
    for frame in 0..3000 {
        for sim in [&mut plain, &mut shadow, &mut skip] {
            match frame {
                400 => {
                    sim.set_option("time-scale", "4").unwrap();
                }
                700 => {
                    sim.set_option("time-scale", "0.5").unwrap();
                }
                900 => {
                    sim.set_option("time-scale", "1").unwrap();
                }
                1200 => {
                    sim.seek(&log, 0.4);
                    while sim.settle() {}
                }
                1500 => {
                    sim.set_option("file-idle-time", "12").unwrap();
                }
                2100 => {
                    sim.set_option("file-idle-time", "0").unwrap();
                }
                2400 => sim.restart(&log),
                _ => {}
            }
            sim.update(&log, 1.0 / 60.0);
        }
        if frame == 2399 {
            total = shadow.sleep_stats().unwrap();
        }
        plain.extract_view(&log, &mut a);
        shadow.extract_view(&log, &mut b);
        assert_eq!(
            crate::view_hash::hash_view(&a),
            crate::view_hash::hash_view(&b),
            "frame {frame}"
        );
        skip.extract_view(&log, &mut b);
        assert_eq!(
            crate::view_hash::hash_view(&a),
            crate::view_hash::hash_view(&b),
            "frame {frame}"
        );
        assert_same_state(&plain, &skip, &format!("frame {frame}"));
    }
    let skipped = skip.sleep_stats().unwrap();
    assert!(
        skipped.wakes_dt > 0 && skipped.wakes_deadline > 0,
        "{skipped:?}"
    );
    let stats = shadow.sleep_stats().unwrap();
    assert!(stats.exact(), "{stats:?}");
    assert!(total.wakes_dt > 0 && total.wakes_deadline > 0, "{total:?}");
    // still counting after the restart
    assert!(stats.asleep_calls > total.asleep_calls, "{stats:?}");
}

/// File sleeping's bookkeeping is consistent: in skip mode every
/// directory's records are empty or parallel to its files, each file's slot
/// is its index, each file names its directory, no sleeping file is hidden,
/// and every cohort's member count is the number of files sleeping on it;
/// in shadow mode no directory keeps records.
fn assert_sleep_invariants(sim: &Simulation, ctx: &str) {
    let tree = &sim.tree;
    let Some(s) = tree.sleep.as_deref() else {
        assert!(
            tree.dirs.iter().all(|(_, n)| n.sleepers.is_empty()),
            "{ctx}"
        );
        return;
    };
    let mut counts = std::collections::HashMap::new();
    for (d, node) in tree.dirs.iter() {
        if !s.skips() {
            assert!(node.sleepers.is_empty(), "{ctx}: shadow mode, dir records");
            continue;
        }
        assert!(
            node.sleepers.is_empty() || node.sleepers.len() == node.files.len(),
            "{ctx}: records not parallel"
        );
        for (i, &f) in node.files.iter().enumerate() {
            assert_eq!(tree.files[f].dir, Some(d), "{ctx}: file's dir");
            let Some(sl) = node.sleepers.get(i) else {
                continue;
            };
            assert_eq!(s.slot(f), i, "{ctx}: slot");
            if let Some(c) = sl.cohort_id() {
                assert!(!tree.files[f].is_hidden(), "{ctx}: hidden sleeper");
                *counts.entry(c).or_insert(0u32) += 1;
            }
        }
    }
    s.assert_members(s.skips().then_some(&counts), ctx);
}

fn eff_elapsed(sim: &Simulation, f: crate::file::FileId) -> f32 {
    sim.tree
        .sleeping_clock(f)
        .unwrap_or(sim.tree.files[f].pawn.elapsed)
}

/// File sleeping in skip mode leaves the simulation as the reference path
/// does. Read only: a sleeping file's `elapsed` is compared as its cohort
/// clock, and its stale state is left in place, so a reader of the stale
/// value is not hidden. Checks every file whole, what its colour, alpha and
/// label read, every directory's colour and position, the removed-files
/// queue and the users. Returns how many files were left behind (stale
/// `elapsed`): the evidence that it skipped.
fn assert_same_state(plain: &Simulation, skip: &Simulation, ctx: &str) -> usize {
    assert_sleep_invariants(plain, ctx);
    assert_sleep_invariants(skip, ctx);
    assert_eq!(plain.tree.files.len(), skip.tree.files.len(), "{ctx}");
    let mut stale = 0;
    for (f, file) in plain.tree.files.iter() {
        let other = skip
            .tree
            .files
            .get(f)
            .unwrap_or_else(|| panic!("{ctx}: missing file"));
        let mut a = file.clone();
        let mut b = other.clone();
        a.pawn.elapsed = eff_elapsed(plain, f);
        b.pawn.elapsed = eff_elapsed(skip, f);
        if b.pawn.elapsed.to_bits() != other.pawn.elapsed.to_bits() {
            stale += 1;
        }
        assert_eq!(
            crate::sleep::fingerprint(&a),
            crate::sleep::fingerprint(&b),
            "{ctx}: {}",
            a.fullpath
        );
        assert_eq!(
            a.pawn.elapsed.to_bits(),
            b.pawn.elapsed.to_bits(),
            "{ctx}: elapsed of {}",
            a.fullpath
        );
        assert_eq!(a, b, "{ctx}: {}", a.fullpath);
        // what a reader of the stale file sees
        assert_eq!(
            file.colour().to_array().map(f32::to_bits),
            other.colour().to_array().map(f32::to_bits),
            "{ctx}"
        );
        assert_eq!(file.alpha().to_bits(), other.alpha().to_bits(), "{ctx}");
        assert_eq!(
            file.label_alpha().map(f32::to_bits),
            other.label_alpha().map(f32::to_bits),
            "{ctx}"
        );
    }
    let da: Vec<_> = plain.tree.dirs.iter().collect();
    let db: Vec<_> = skip.tree.dirs.iter().collect();
    assert_eq!(da.len(), db.len(), "{ctx}");
    for ((ia, a), (ib, b)) in da.iter().zip(&db) {
        assert_eq!(ia, ib, "{ctx}");
        assert_eq!(
            a.col.to_array().map(f32::to_bits),
            b.col.to_array().map(f32::to_bits),
            "{ctx}: dir col {}",
            a.abspath
        );
        assert_eq!(
            a.pos.to_array().map(f32::to_bits),
            b.pos.to_array().map(f32::to_bits),
            "{ctx}: dir pos"
        );
    }
    assert_eq!(plain.tree.removed_files, skip.tree.removed_files, "{ctx}");
    let ua: Vec<_> = plain.users.iter().collect();
    let ub: Vec<_> = skip.users.iter().collect();
    assert_eq!(ua, ub, "{ctx}: users");
    stale
}

/// The fuzz compares a plain run with skip and shadow; with
/// `force-file-sleep` there is no plain run.
#[cfg(not(feature = "force-file-sleep"))]
mod sleep_fuzz {
    use super::*;

    /// xorshift64: the fuzz's own generator, stable across platforms.
    struct FuzzRng(u64);
    impl FuzzRng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
        fn chance(&mut self, one_in: u64) -> bool {
            self.below(one_in) == 0
        }
        fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
            &xs[self.below(xs.len() as u64) as usize]
        }
    }

    fn fuzz_log(rng: &mut FuzzRng) -> String {
        let dirs = [
            "src",
            "src/core",
            "src/ui",
            "src/ui/widgets",
            "docs",
            "tests/unit",
            "a/b/c/d",
            "x",
            "",
        ];
        let exts = ["c", "rs", "md", "txt", "png", ""];
        let users = ["alice", "bob", "carol", "dave"];
        let npaths = 20 + rng.below(120);
        let mut paths: Vec<String> = (0..npaths)
            .map(|i| {
                let d = *rng.pick(&dirs);
                let e = *rng.pick(&exts);
                let name = if e.is_empty() {
                    format!("f{i}")
                } else {
                    format!("f{i}.{e}")
                };
                if d.is_empty() {
                    name
                } else {
                    format!("{d}/{name}")
                }
            })
            .collect();
        // file-then-directory conflicts (forced removal)
        paths.push("src/core/conf".into());
        paths.push("src/core/conf/inner.c".into());
        paths.push("x".into());
        let mut ts = 1_600_000_000i64;
        let mut out = String::new();
        let commits = 30 + rng.below(200);
        let gaps: [i64; 6] = [0, 600, 3000, 9000, 40000, 200000];
        for _ in 0..commits {
            ts += *rng.pick(&gaps) + rng.below(500) as i64;
            let user = *rng.pick(&users);
            let big = rng.chance(8);
            let n = 1 + rng.below(if big { 60 } else { 6 });
            for _ in 0..n {
                let p = rng.pick(&paths).clone();
                let k = match rng.below(100) {
                    0..=54 => "A",
                    55..=84 => "M",
                    _ => "D",
                };
                out.push_str(&format!("{ts}|{user}|{k}|{p}\n"));
            }
        }
        out
    }

    /// The overlap pass on the numbered records (`TourEntry`) pushes and
    /// counts exactly as on the nodes: same views and the same
    /// `dir_inner_loops` every frame, with and without repo-areas, through
    /// seeks and restarts.
    #[test]
    fn overlap_records_match_the_nodes() {
        let seeds = std::env::var("FORCE_FUZZ_SEEDS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(12u64);
        let mut loops = 0u64;
        for seed in 1..=seeds {
            let mut rng = FuzzRng(seed.wrapping_mul(0xD1B54A32D192ED03) | 1);
            let log = if seed.is_multiple_of(4) {
                scenario_log(SCENARIO)
            } else {
                scenario_log(&fuzz_log(&mut rng))
            };
            let mut fast = new_sim();
            let mut slow = new_sim();
            slow.tree.slow_forces = true;
            let areas = *rng.pick(&["true", "false"]);
            for sim in [&mut fast, &mut slow] {
                sim.set_option("repo-areas", areas).unwrap();
            }
            let (mut a, mut b) = (SceneView::default(), SceneView::default());
            for frame in 0..1500 {
                if rng.chance(300) {
                    let f = rng.below(1000) as f64 / 1000.0;
                    fast.seek(&log, f);
                    slow.seek(&log, f);
                }
                if rng.chance(700) {
                    fast.restart(&log);
                    slow.restart(&log);
                }
                fast.update(&log, 1.0 / 60.0);
                slow.update(&log, 1.0 / 60.0);
                fast.extract_view(&log, &mut a);
                slow.extract_view(&log, &mut b);
                let ctx = format!("seed {seed} frame {frame} repo-areas {areas}");
                assert_eq!(
                    crate::view_hash::hash_view(&a),
                    crate::view_hash::hash_view(&b),
                    "{ctx}"
                );
                assert_eq!(fast.counters(), slow.counters(), "{ctx}");
                loops += u64::from(fast.counters().dir_inner_loops);
            }
        }
        assert!(loops > 0, "no overlap pair was tested");
    }

    fn fuzz_one(seed: u64, frames: usize) -> (usize, SleepStats) {
        let mut rng = FuzzRng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
        let log = if seed.is_multiple_of(5) {
            scenario_log(SCENARIO)
        } else {
            scenario_log(&fuzz_log(&mut rng))
        };
        let mut plain = new_sim();
        let mut skip = new_sim();
        let mut shadow = new_sim();
        let idle0 = *rng.pick(&["0", "0", "3", "10"]);
        for sim in [&mut plain, &mut skip, &mut shadow] {
            sim.set_option("file-idle-time", idle0).unwrap();
        }
        let late_enable = rng.chance(4);
        if !late_enable {
            skip.enable_file_sleep();
            shadow.enable_sleep_shadow();
        }
        let dts: [f32; 8] = [
            1.0 / 60.0,
            1.0 / 60.0,
            1.0 / 144.0,
            1.0 / 30.0,
            1.0 / 240.0,
            0.0,
            1e-4,
            0.011,
        ];
        let mut base_dt = 1.0f32 / 60.0;
        let mut jitter = false;
        let (mut a, mut b, mut c) = (
            SceneView::default(),
            SceneView::default(),
            SceneView::default(),
        );
        let mut stale = 0;
        let mut trace: Vec<String> = Vec::new();
        for frame in 0..frames {
            if late_enable && frame == 200 {
                skip.enable_file_sleep();
                shadow.enable_sleep_shadow();
            }
            // one op in ~40 frames
            let op = if rng.chance(40) { rng.below(27) } else { 99 };
            let r1 = rng.next();
            let r2 = rng.next();
            if op != 99 {
                trace.push(format!("{frame}:{op}:{}", r1 % 1000));
            }
            let mut restart = false;
            for sim in [&mut plain, &mut skip, &mut shadow] {
                let mut opt = |sim: &mut Simulation, k: &str, v: &str| {
                    if let Ok(OptionEffect::Restart) = sim.set_option(k, v) {
                        restart = true;
                    }
                };
                match op {
                    0 => opt(
                        sim,
                        "time-scale",
                        ["0.25", "0.5", "1", "2", "4"][(r1 % 5) as usize],
                    ),
                    1 => opt(
                        sim,
                        "file-idle-time",
                        ["0", "1", "2", "5", "10", "12", "60"][(r1 % 7) as usize],
                    ),
                    2 => opt(
                        sim,
                        "filename-time",
                        ["1", "2", "5", "0.5"][(r1 % 4) as usize],
                    ),
                    3 => {
                        let ids: Vec<_> = sim
                            .tree
                            .files
                            .iter()
                            .filter(|(_, f)| !f.is_hidden())
                            .map(|(id, _)| id)
                            .collect();
                        let f = if ids.is_empty() {
                            None
                        } else {
                            Some(ids[(r1 % ids.len() as u64) as usize])
                        };
                        sim.select_file(f);
                    }
                    4 => sim.select_file(None),
                    5 => {
                        let ids: Vec<_> = sim.users.iter().map(|(id, _)| id).collect();
                        let u = if ids.is_empty() {
                            None
                        } else {
                            Some(ids[(r1 % ids.len() as u64) as usize])
                        };
                        sim.select_user(u);
                    }
                    6 => sim.handle_input(key([
                        's', 'c', 'v', 'n', 'm', 't', 'f', 'u', 'd', 'k', 'r', 'g', 'w',
                    ][(r1 % 13) as usize])),
                    7 => {
                        sim.seek(&log, (r1 % 1000) as f64 / 1000.0);
                        let ticks = r2 % 4;
                        match ticks {
                            0 => while sim.settle() {},
                            1 => {}
                            _ => {
                                for _ in 0..(r2 % 30) {
                                    sim.settle();
                                }
                            }
                        }
                    }
                    8 => sim.restart(&log),
                    9 => sim.set_paused(r1.is_multiple_of(2)),
                    10 => opt(sim, "hash-seed", ["1", "31", "77"][(r1 % 3) as usize]),
                    11 => opt(sim, "elasticity", ["0", "0.5", "1"][(r1 % 3) as usize]),
                    12 => opt(
                        sim,
                        "max-files",
                        ["0", "5", "30", "1000"][(r1 % 4) as usize],
                    ),
                    13 => opt(
                        sim,
                        "hide",
                        ["", "filenames", "files", "dirnames", "users"][(r1 % 5) as usize],
                    ),
                    14 => opt(sim, "file-extensions", ["true", "false"][(r1 % 2) as usize]),
                    15 => opt(
                        sim,
                        "seconds-per-day",
                        ["0.5", "2", "10"][(r1 % 3) as usize],
                    ),
                    16 => opt(
                        sim,
                        "auto-skip-seconds",
                        ["0.5", "3", "-1"][(r1 % 3) as usize],
                    ),
                    17 => {
                        let (x, y) = ((r1 % 1280) as f32, (r2 % 720) as f32);
                        sim.handle_input(InputEvent::PointerMove { x, y, buttons: 0 });
                        if r1.is_multiple_of(3) {
                            sim.handle_input(InputEvent::PointerDown {
                                x,
                                y,
                                button: PointerButton::Left,
                            });
                            sim.handle_input(InputEvent::PointerUp {
                                x,
                                y,
                                button: PointerButton::Left,
                            });
                        }
                    }
                    18 => opt(
                        sim,
                        "file-idle-time-at-end",
                        ["0", "2", "8"][(r1 % 3) as usize],
                    ),
                    19 => opt(
                        sim,
                        "max-file-lag",
                        ["0.1", "1", "5", "-1"][(r1 % 4) as usize],
                    ),
                    20 => opt(
                        sim,
                        "file-filter",
                        ["", "\\.png$", "docs/"][(r1 % 3) as usize],
                    ),
                    21 => sim.handle_input(InputEvent::Wheel {
                        delta: if r1.is_multiple_of(2) { 1.0 } else { -1.0 },
                    }),
                    22 => opt(sim, "loop", ["true", "false"][(r1 % 2) as usize]),
                    23 => opt(sim, "stop-position", ["0.3", "0.9"][(r1 % 2) as usize]),
                    24 => opt(sim, "start-position", ["0.2", "0.6"][(r1 % 2) as usize]),
                    _ => {}
                }
            }
            match op {
                // enable again: both start over from here
                25 => {
                    skip.enable_file_sleep();
                    shadow.enable_sleep_shadow();
                }
                // switch modes mid-run, then swap names back
                26 => {
                    skip.enable_sleep_shadow();
                    shadow.enable_file_sleep();
                    std::mem::swap(&mut skip, &mut shadow);
                }
                _ => {}
            }
            if restart {
                for sim in [&mut plain, &mut skip, &mut shadow] {
                    sim.restart(&log);
                }
            }
            if rng.chance(300) {
                base_dt = *rng.pick(&dts);
            }
            if rng.chance(500) {
                jitter = !jitter;
            }
            let dt = if jitter { *rng.pick(&dts) } else { base_dt };
            for sim in [&mut plain, &mut skip, &mut shadow] {
                sim.update(&log, dt);
            }
            let ctx = format!("seed {seed} frame {frame} dt {dt} trace {trace:?}");
            // readers of the stale state first, untouched
            plain.extract_view(&log, &mut a);
            skip.extract_view(&log, &mut b);
            shadow.extract_view(&log, &mut c);
            assert_eq!(
                crate::view_hash::hash_view(&a),
                crate::view_hash::hash_view(&b),
                "{ctx}"
            );
            assert_eq!(
                crate::view_hash::hash_view(&a),
                crate::view_hash::hash_view(&c),
                "{ctx}"
            );
            stale += assert_same_state(&plain, &skip, &ctx);
            let (mut ra, mut rb) = (Vec::new(), Vec::new());
            if frame % 16 == 0 {
                snapshot(&plain, frame, &mut ra);
                snapshot(&skip, frame, &mut rb);
                assert_eq!(ra, rb, "{ctx}");
            }
        }
        let st = shadow.sleep_stats().unwrap();
        assert!(st.exact(), "seed {seed}: {st:?} trace {trace:?}");
        let sk = skip.sleep_stats().unwrap();
        assert_eq!(sk.asleep_calls, st.asleep_calls, "seed {seed}");
        assert_eq!(sk.sleeps, st.sleeps, "seed {seed}");
        assert_eq!(
            (sk.wakes_hook, sk.wakes_dt, sk.wakes_deadline),
            (st.wakes_hook, st.wakes_dt, st.wakes_deadline),
            "seed {seed}"
        );
        (stale, sk)
    }

    /// A seeded differential fuzz of file sleeping (viewer#234): random logs
    /// (with file-then-directory conflicts) and the golden scenario, under
    /// random time steps (0 included), time-scale, idle and label times,
    /// selections, pointer and keys, seeks with partial settles, restarts,
    /// pauses, filters, loops and late enables. Plain, skip and shadow must
    /// agree every frame. `SLEEP_FUZZ_SEEDS`, `SLEEP_FUZZ_START` and
    /// `SLEEP_FUZZ_FRAMES` run more (the review ran 3640 seeds).
    #[test]
    fn sleep_fuzz_plain_skip_and_shadow_agree() {
        let env = |name: &str| std::env::var(name).ok().and_then(|s| s.parse::<u64>().ok());
        let seeds = env("SLEEP_FUZZ_SEEDS").unwrap_or(16);
        let start = env("SLEEP_FUZZ_START").unwrap_or(1);
        let frames = env("SLEEP_FUZZ_FRAMES").unwrap_or(1500) as usize;
        let (mut stale, mut tot) = (0usize, SleepStats::default());
        for seed in start..start + seeds {
            let (s, st) = fuzz_one(seed, frames);
            stale += s;
            tot.file_calls += st.file_calls;
            tot.asleep_calls += st.asleep_calls;
            tot.sleeps += st.sleeps;
            tot.wakes_hook += st.wakes_hook;
            tot.wakes_dt += st.wakes_dt;
            tot.wakes_deadline += st.wakes_deadline;
            tot.max_cohorts = tot.max_cohorts.max(st.max_cohorts);
        }
        assert!(stale > 0 && tot.asleep_calls > 0, "{tot:?}");
    }
}

/// Enabling file sleeping again mid-run, or switching it to shadow mode,
/// first wakes every sleeping file, so none keeps a stale `elapsed`.
#[test]
fn enabling_file_sleep_again_keeps_the_run() {
    let log = scenario_log(SCENARIO);
    for to_shadow in [false, true] {
        let mut plain = new_sim();
        let mut skip = new_sim();
        for sim in [&mut plain, &mut skip] {
            sim.set_option("file-idle-time", "20").unwrap();
        }
        skip.enable_file_sleep();
        let (mut a, mut b) = (SceneView::default(), SceneView::default());
        for frame in 0..2400 {
            if frame == 600 {
                if to_shadow {
                    skip.enable_sleep_shadow();
                } else {
                    skip.enable_file_sleep();
                }
            }
            plain.update(&log, 1.0 / 60.0);
            skip.update(&log, 1.0 / 60.0);
            plain.extract_view(&log, &mut a);
            skip.extract_view(&log, &mut b);
            assert_eq!(
                crate::view_hash::hash_view(&a),
                crate::view_hash::hash_view(&b),
                "to shadow {to_shadow}, frame {frame}"
            );
        }
        if to_shadow {
            assert!(skip.sleep_stats().unwrap().exact());
        }
    }
}

/// Turning file sleeping off mid-run writes every clock back: the files
/// equal the plain run outright, nothing is stale afterwards, it stays off
/// across a restart, and turning it on again keeps the run.
#[cfg(not(feature = "force-file-sleep"))]
#[test]
fn disabling_file_sleep_mid_run_keeps_the_run() {
    let log = scenario_log(SCENARIO);
    let mut most_woke = 0;
    // (idle, frames after the first skipped call to disable at, frames after that to enable again)
    for (idle, after, on_again) in [
        ("0", 1usize, None),
        ("0", 300, None),
        ("20", 200, Some(300usize)),
        ("8", 37, Some(1)),
        ("10", 500, None),
    ] {
        let mut plain = new_sim();
        let mut skip = new_sim();
        for sim in [&mut plain, &mut skip] {
            sim.set_option("file-idle-time", idle).unwrap();
        }
        skip.enable_file_sleep();
        assert!(skip.file_sleep_skips());
        let (mut a, mut b) = (SceneView::default(), SceneView::default());
        let mut stale_before = 0;
        let mut first_skip: Option<usize> = None;
        let mut off_at: Option<usize> = None;
        let mut woke = 0usize;
        for frame in 0..3000 {
            if first_skip.is_none() && skip.sleep_stats().is_some_and(|s| s.asleep_calls > 0) {
                first_skip = Some(frame);
            }
            if off_at.is_none() && first_skip.is_some_and(|f| frame == f + after) {
                // how many files are asleep right now
                woke = plain
                    .tree
                    .files
                    .iter()
                    .filter(|(f, file)| {
                        skip.tree.files[*f].pawn.elapsed.to_bits() != file.pawn.elapsed.to_bits()
                    })
                    .count();
                skip.disable_file_sleep();
                off_at = Some(frame);
                assert!(!skip.file_sleep_skips());
                assert!(skip.sleep_stats().is_none());
                // every clock is written back: the files are equal outright
                for (f, file) in plain.tree.files.iter() {
                    assert_eq!(file, &skip.tree.files[f], "idle {idle}: {}", file.fullpath);
                }
                assert!(skip.tree.dirs.iter().all(|(_, n)| n.sleepers.is_empty()));
            }
            let again = off_at.zip(on_again).map(|(o, n)| o + n);
            if again == Some(frame) {
                skip.enable_file_sleep();
            }
            let dt = if frame % 7 == 3 {
                1.0 / 144.0
            } else {
                1.0 / 60.0
            };
            plain.update(&log, dt);
            skip.update(&log, dt);
            plain.extract_view(&log, &mut a);
            skip.extract_view(&log, &mut b);
            assert_eq!(
                crate::view_hash::hash_view(&a),
                crate::view_hash::hash_view(&b),
                "idle {idle} frame {frame}"
            );
            let stale = assert_same_state(&plain, &skip, &format!("idle {idle} frame {frame}"));
            match off_at {
                None => stale_before += stale,
                Some(_) if again.is_none_or(|n| frame < n) => {
                    assert_eq!(stale, 0, "idle {idle} frame {frame}: stale after disable")
                }
                _ => {}
            }
            // restart keeps it off
            if off_at.is_some_and(|o| frame == o + 5) && on_again.is_none() {
                plain.restart(&log);
                skip.restart(&log);
                assert!(!skip.file_sleep_skips());
            }
        }
        most_woke = most_woke.max(woke);
        assert!(off_at.is_some(), "idle {idle}: never disabled");
        assert!(
            stale_before > 0,
            "idle {idle}: nothing slept before the disable"
        );
    }
    assert!(most_woke > 0, "no file was asleep at any disable");
}
