// SPDX-License-Identifier: GPL-3.0-or-later
//! File sleeping (#234) is on by default in the player and in recording.
//! These compare it with the reference path (sleeping off) through the
//! Engine API: live log extension, seeks and scrubs, restarts, options and
//! input, every frame; and the recorder's start-position preparation.

mod common;

use common::{FakeBackend, TestClock};
use gource_core::settings::{OptionEffect, Settings};
use gource_core::sim::{RecordPreparation, Simulation};
use gource_core::view_hash::hash_view;
use gource_sources::{BatchEncoder, CustomLogParser};
use gource_web::engine::Engine;

type E = Engine<FakeBackend, TestClock>;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, n: u64) -> bool {
        self.below(n) == 0
    }
    fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[self.below(xs.len() as u64) as usize]
    }
}

fn fuzz_log(rng: &mut Rng) -> String {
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
    let npaths = 20 + rng.below(160);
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
                format!("/{name}")
            } else {
                format!("/{d}/{name}")
            }
        })
        .collect();
    paths.push("/src/core/conf".into());
    paths.push("/src/core/conf/inner.c".into());
    paths.push("/x".into());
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

fn batches(log: &[u8], chunk: usize) -> Vec<Vec<u8>> {
    let mut parser = CustomLogParser::new();
    let mut enc = BatchEncoder::new();
    let mut out = Vec::new();
    for c in log.chunks(chunk.max(1)) {
        parser.push(c, &mut enc);
        out.push(enc.take_batch());
    }
    parser.finish(&mut enc);
    out.push(enc.take_batch());
    out
}

fn pair() -> (E, E) {
    let on = Engine::new(
        FakeBackend::default(),
        TestClock::default(),
        Settings::default(),
    );
    let mut off = Engine::new(
        FakeBackend::default(),
        TestClock::default(),
        Settings::default(),
    );
    off.replace_simulation(Simulation::new(Settings::default()));
    assert!(on.simulation().file_sleep_skips());
    assert!(!off.simulation().file_sleep_skips());
    (on, off)
}

const SAMPLES: &[&[u8]] = &[
    include_bytes!("../../../apps/player/tests/samples/pull-request-lifecycle.log"),
    include_bytes!("../../../apps/player/tests/samples/ai-coauthors.log"),
    include_bytes!("../../../apps/player/tests/samples/avatars.log"),
    include_bytes!("../../../apps/player/tests/samples/branding.log"),
    include_bytes!("../../../apps/player/tests/samples/recording-current-scene.log"),
    include_bytes!("../../../apps/player/tests/samples/pull-request-context-only.log"),
];

const OPTS: &[(&str, &[&str])] = &[
    ("time-scale", &["0.25", "0.5", "1", "2", "4"]),
    ("file-idle-time", &["0", "1", "2", "5", "10", "60"]),
    ("file-idle-time-at-end", &["0", "2", "8"]),
    ("filename-time", &["1", "2", "5", "0.5"]),
    ("hash-seed", &["1", "31", "77"]),
    ("elasticity", &["0", "0.5", "1"]),
    ("max-files", &["0", "5", "30", "1000"]),
    (
        "hide",
        &["", "filenames", "files", "dirnames", "users", "mouse"],
    ),
    ("file-extensions", &["true", "false"]),
    ("seconds-per-day", &["0.05", "0.5", "2", "10", "auto"]),
    ("auto-skip-seconds", &["0.5", "3", "-1"]),
    ("max-file-lag", &["0.1", "1", "5", "-1"]),
    ("file-filter", &["", "\\.png$", "docs/"]),
    ("user-filter", &["", "bob"]),
    ("loop", &["true", "false"]),
    ("stop-position", &["0.3", "0.9"]),
    ("start-position", &["0.2", "0.6"]),
    ("repo-areas", &["true", "false"]),
    ("hide-pull-requests", &["true", "false"]),
    ("pull-request-mode", &["true", "false"]),
    ("camera-mode", &["track", "overview"]),
    ("highlight-users", &["true", "false"]),
    ("user-scale", &["1", "2"]),
    ("dir-name-depth", &["0", "2"]),
    ("file-show-filter", &["", "\\.rs$"]),
    ("bloom-multiplier", &["1", "0.5"]),
    ("padding", &["1.1", "1.5"]),
    ("stop-at-end", &["true", "false"]),
    ("dont-stop", &["true", "false"]),
    ("no-time-travel", &["true", "false"]),
    ("realtime", &["true", "false"]),
    ("avatars", &["true", "false"]),
    ("only-assisted", &["true", "false"]),
    ("font-scale", &["1", "2"]),
];

fn compare(on: &E, off: &E, ctx: &str) {
    assert_eq!(
        hash_view(on.scene_view()),
        hash_view(off.scene_view()),
        "view hash: {ctx}"
    );
    assert!(on.frame_data() == off.frame_data(), "frame: {ctx}");
    let (a, b) = (on.status(), off.status());
    assert_eq!(a, b, "status: {ctx}");
    assert_eq!(on.ai_stats(), off.ai_stats(), "ai: {ctx}");
    assert_eq!(on.pr_hover(), off.pr_hover(), "pr hover: {ctx}");
}

fn fuzz_one(seed: u64, frames: usize) -> u64 {
    let mut rng = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
    let (mut on, mut off) = pair();
    let mut pending: Vec<Vec<u8>> = Vec::new();
    let mut finished = true;
    let mut now = 0.0f64;
    let mut trace: Vec<String> = Vec::new();
    let mut skipped = 0u64;
    let intervals = [
        16.667, 16.667, 16.0, 17.3, 6.944, 8.333, 33.3, 50.0, 4.0, 0.0,
    ];
    let mut base = 16.667f64;
    let mut jitter = false;

    macro_rules! both {
        (|$e:ident| $body:expr) => {{
            {
                let $e = &mut on;
                let _ = $body;
            }
            {
                let $e = &mut off;
                let _ = $body;
            }
        }};
    }

    for frame in 0..frames {
        // a new log now and then, always on the first frame
        if frame == 0 || rng.chance(900) {
            let text: Vec<u8> = if rng.chance(3) {
                rng.pick(SAMPLES).to_vec()
            } else {
                fuzz_log(&mut rng).into_bytes()
            };
            let chunk = *rng.pick(&[8usize, 64, 512, 4096, 1 << 20]);
            pending = batches(&text, chunk);
            pending.reverse();
            finished = false;
            both!(|e| e.begin_log());
            trace.push(format!("{frame}:begin_log"));
            // sometimes the whole log at once
            if rng.chance(3) {
                while let Some(b) = pending.pop() {
                    both!(|e| e.append_batch(&b).unwrap());
                }
            }
        }
        // live extension
        if !finished {
            let n = if rng.chance(4) { rng.below(6) } else { 0 };
            for _ in 0..n {
                if let Some(b) = pending.pop() {
                    both!(|e| e.append_batch(&b).unwrap());
                }
            }
            if pending.is_empty() && rng.chance(20) {
                both!(|e| e.finish_log(0.0));
                finished = true;
                trace.push(format!("{frame}:finish_log"));
            }
        }
        if rng.chance(25) {
            let op = rng.below(16);
            let r1 = rng.next();
            let r2 = rng.next();
            trace.push(format!("{frame}:op{op}:{}", r1 % 1000));
            match op {
                0..=3 => {
                    let (name, values) = *rng.pick(OPTS);
                    let v = *rng.pick(values);
                    trace.push(format!("{name}={v}"));
                    let ra = on.set_option(name, v);
                    let rb = off.set_option(name, v);
                    assert_eq!(ra, rb, "option {name}={v}");
                    if ra == Ok(OptionEffect::Restart) {
                        both!(|e| e.restart());
                    }
                }
                4 | 5 => {
                    let f = (r1 % 1001) as f64 / 1000.0;
                    both!(|e| e.seek(f));
                    // scrub: several seeks with no frame between
                    if r2.is_multiple_of(3) {
                        for k in 1..(r2 % 7) {
                            let f2 = ((r1 / 7 + k * 131) % 1001) as f64 / 1000.0;
                            both!(|e| e.seek(f2));
                        }
                    }
                }
                6 => both!(|e| e.restart()),
                7 => both!(|e| e.set_paused(r1.is_multiple_of(2))),
                8 => {
                    // a burst of clicks with frames between, so some hit files
                    let n: u32 = if r1.is_multiple_of(2) { 40 } else { 1 };
                    for k in 0..n {
                        let q = rng.next();
                        let (x, y) = ((200 + (q % 880)) as f64, (100 + ((q >> 20) % 520)) as f64);
                        both!(|e| e.pointer_move(x, y, 0));
                        now += 16.667;
                        both!(|e| e.frame(now).unwrap());
                        if k.is_multiple_of(2) || r1.is_multiple_of(3) {
                            both!(|e| e.pointer_down(x, y, 0));
                            both!(|e| e.pointer_up(x, y, 0));
                        }
                        now += 16.667;
                        both!(|e| e.frame(now).unwrap());
                        compare(&on, &off, &format!("seed {seed} frame {frame} click {k}"));
                    }
                }
                9 => {
                    let k = *rng.pick(&[
                        "s", "c", "v", "n", "m", "t", "f", "u", "d", "k", "r", "g", "w", " ",
                        "Escape", "+", "-",
                    ]);
                    both!(|e| e.key(k, true, false, false));
                    both!(|e| e.key(k, false, false, false));
                }
                10 => both!(|e| e.wheel(if r1.is_multiple_of(2) { 120.0 } else { -120.0 })),
                11 => {
                    let (w, h) = *rng.pick(&[(1280.0, 720.0), (640.0, 360.0), (1920.0, 1080.0)]);
                    let dpr = *rng.pick(&[1.0, 2.0]);
                    both!(|e| e.resize(w, h, dpr).unwrap());
                }
                12 => {
                    let d = *rng.pick(&["", "/src/", "/docs/", "/nope/"]);
                    both!(|e| e.set_camera_focus(d));
                }
                13 => both!(|e| e.pointer_leave()),
                14 => {
                    let s = *rng.pick(&[0.0, 0.0, 1.0 / 60.0, 1.0 / 30.0]);
                    both!(|e| e.set_fixed_dt(s));
                }
                _ => {
                    let n = (r1 % 5) as u32;
                    both!(|e| e.step(n).unwrap());
                }
            }
        }
        if rng.chance(300) {
            base = *rng.pick(&intervals);
        }
        if rng.chance(400) {
            jitter = !jitter;
        }
        let mut step = if jitter { *rng.pick(&intervals) } else { base };
        if rng.chance(500) {
            step = *rng.pick(&[400.0, 2000.0, 120.0]);
        }
        now += step;
        both!(|e| e.frame(now).unwrap());
        let ctx = format!("seed {seed} frame {frame} trace {trace:?}");
        compare(&on, &off, &ctx);
        skipped = on.simulation().sleep_stats().unwrap().asleep_calls;
    }
    assert!(off.simulation().sleep_stats().is_none());
    assert!(on.simulation().file_sleep_skips(), "sleep was lost");
    skipped
}

/// Sleeping is the default, and stays on across a new log, restart and seek.
#[test]
fn the_player_sleeps_by_default() {
    let (mut on, _) = pair();
    let mut now = 0.0;
    let mut frames = |e: &mut E, n: usize| {
        for _ in 0..n {
            now += 16.667;
            e.frame(now).unwrap();
        }
    };
    for (round, sample) in SAMPLES.iter().take(2).enumerate() {
        on.begin_log();
        for b in batches(sample, 1 << 20) {
            on.append_batch(&b).unwrap();
        }
        on.finish_log(0.0);
        frames(&mut on, 600);
        assert!(on.simulation().file_sleep_skips(), "round {round}");
        on.restart();
        frames(&mut on, 60);
        on.seek(0.7);
        frames(&mut on, 600);
        assert!(on.simulation().file_sleep_skips(), "round {round}");
    }
    let skipped = on.simulation().sleep_stats().unwrap().asleep_calls;
    assert!(skipped > 0, "nothing slept");
}

#[test]
fn engine_sleep_on_and_off_agree() {
    let env = |name: &str| std::env::var(name).ok().and_then(|s| s.parse::<u64>().ok());
    let seeds = env("SLEEP_ENGINE_SEEDS").unwrap_or(24);
    let start = env("SLEEP_ENGINE_START").unwrap_or(1);
    let frames = env("SLEEP_ENGINE_FRAMES").unwrap_or(2500) as usize;
    let mut skipped = 0;
    for seed in start..start + seeds {
        skipped += fuzz_one(seed, frames);
    }
    assert!(skipped > 0, "nothing was skipped");
}

/// Recorder path: a fresh simulation with a start position, prepared by
/// `RecordPreparation`, sleeping on vs off, compared every tick.
#[test]
fn record_preparation_sleep_on_and_off_agree() {
    let mut total = 0;
    for seed in 1..40u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
        let text: Vec<u8> = if seed % 4 == 0 {
            SAMPLES[(seed as usize / 4) % SAMPLES.len()].to_vec()
        } else {
            fuzz_log(&mut rng).into_bytes()
        };
        let log = common::parse_log(&text);
        let mut settings = Settings::default();
        let mut probe = Simulation::new(settings.clone());
        let start = *rng.pick(&["0.1", "0.35", "0.6", "0.9", "0.999"]);
        let idle = *rng.pick(&["0", "0", "3", "10"]);
        let spd = *rng.pick(&["0.05", "0.5", "2"]);
        for (k, v) in [
            ("start-position", start),
            ("file-idle-time", idle),
            ("seconds-per-day", spd),
            ("repo-areas", *rng.pick(&["true", "false"])),
        ] {
            probe.set_option(k, v).unwrap();
        }
        settings = probe.settings_snapshot();
        let make = |sleep: bool| {
            let mut sim = Simulation::new(settings.clone());
            sim.set_viewport(1280, 720, 1.0);
            if sleep {
                sim.enable_file_sleep();
            }
            let mut e: E = Engine::for_recording(
                FakeBackend::default(),
                TestClock::default(),
                log.clone(),
                sim,
            );
            let mut prep = RecordPreparation::new(e.simulation(), e.log());
            let mut units = 0u32;
            while !prep.done() {
                e.prepare_recording_unit(&mut prep);
                units += 1;
                assert!(units < 50_000_000);
            }
            e
        };
        let (mut on, mut off) = (make(true), make(false));
        let dt = *rng.pick(&[1.0f32 / 60.0, 1.0 / 30.0, 1.0 / 24.0]);
        for tick in 0..1500 {
            on.tick_without_drawing(dt);
            off.tick_without_drawing(dt);
            assert_eq!(
                hash_view(on.scene_view()),
                hash_view(off.scene_view()),
                "seed {seed} tick {tick} start {start}"
            );
            assert_eq!(on.status(), off.status(), "seed {seed} tick {tick}");
        }
        total += on.simulation().sleep_stats().unwrap().asleep_calls;
    }
    assert!(total > 0);
}
