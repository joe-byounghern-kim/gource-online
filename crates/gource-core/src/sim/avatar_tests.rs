// SPDX-License-Identifier: GPL-3.0-or-later

//! Custom avatars in the simulation: the tint and accessories on screen,
//! the `hide=avatars` off switch, specs that arrive after the user's first
//! commit, seeks and restarts, and the decorations' contributor colour.

use super::*;
use crate::avatar::{Accessory, display_colour};
use crate::events::{ChangeEvent, ChangeKind, EventLog, FileChange};
use crate::view::{DecoKind, SceneView, UserView};

/// jane and bob each add a file every 1000 s; `avatars` are (user, spec
/// text) pairs set on the log after the commits.
fn avatar_log(avatars: &[(&str, &str)]) -> EventLog {
    let mut log = EventLog::new();
    let mut offset = 0;
    for i in 0..40 {
        for (j, user) in ["jane", "bob"].into_iter().enumerate() {
            let u = log.intern(user);
            let change = FileChange {
                path: log.intern(&format!("/{user}/{i}.rs")),
                kind: ChangeKind::Add,
                colour: None,
                event: ChangeEvent::Commit,
            };
            log.push_commit(1000 + i * 1000 + j as i64, u, [change], offset);
            offset += 10;
        }
    }
    for &(user, text) in avatars {
        set_avatar(&mut log, user, text);
    }
    log.set_total_bytes(offset);
    log.set_complete(true);
    log
}

fn set_avatar(log: &mut EventLog, user: &str, text: &str) -> bool {
    let user = log.intern(user);
    let (spec, malformed) = AvatarSpec::parse(text);
    assert!(!malformed, "{text}");
    log.set_avatar(user, spec.unwrap())
}

fn new_sim() -> Simulation {
    let mut sim = Simulation::new(Settings::default());
    sim.set_viewport(1280, 720, 1.0);
    sim
}

fn frames(sim: &mut Simulation, log: &EventLog, view: &mut SceneView, n: usize) {
    for _ in 0..n {
        sim.update(log, 1.0 / 60.0);
        sim.extract_view(log, view);
    }
}

fn user_view(sim: &Simulation, view: &SceneView, name: &str) -> UserView {
    let index = sim.user_map.keys().position(|n| n == name).unwrap();
    view.users[index]
}

fn name_colour(sim: &Simulation, name: &str) -> Vec3 {
    sim.users[sim.user_map[name]].usercol
}

const BLUE: [u8; 3] = [0x33, 0x66, 0xcc];

#[test]
fn a_user_with_a_spec_is_tinted_and_wears_its_accessories() {
    let log = avatar_log(&[("jane", "v:1,tint:3366cc,acc:crown+glasses")]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    frames(&mut sim, &log, &mut view, 300);

    let jane = user_view(&sim, &view, "jane");
    assert_eq!(jane.colour, display_colour(BLUE));
    assert_ne!(jane.colour, name_colour(&sim, "jane"));
    assert_eq!(
        jane.avatar.accessories,
        Accessory::named("crown").bit() | Accessory::named("glasses").bit()
    );
    // without a spec nothing changes
    let bob = user_view(&sim, &view, "bob");
    assert_eq!(
        (bob.colour, bob.avatar.accessories),
        (name_colour(&sim, "bob"), 0)
    );
    assert_eq!(sim.status(&log).avatar_users, 1);

    // a selected user is drawn white but keeps its accessories
    sim.select_user(Some(sim.user_map["jane"]));
    sim.extract_view(&log, &mut view);
    let jane = user_view(&sim, &view, "jane");
    assert_eq!(jane.colour, Vec3::ONE);
    assert_ne!(jane.avatar.accessories, 0);
}

#[test]
fn hide_avatars_draws_the_default_until_it_is_turned_off_again() {
    let log = avatar_log(&[("jane", "v:1,tint:3366cc,acc:crown")]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    frames(&mut sim, &log, &mut view, 300);
    let usercol = name_colour(&sim, "jane");

    assert_eq!(sim.set_option("hide", "avatars"), Ok(OptionEffect::Live));
    frames(&mut sim, &log, &mut view, 1);
    let jane = user_view(&sim, &view, "jane");
    assert_eq!((jane.colour, jane.avatar.accessories), (usercol, 0));
    assert_eq!(sim.status(&log).avatar_users, 0);

    sim.set_option("hide-avatars", "false").unwrap();
    frames(&mut sim, &log, &mut view, 1);
    let jane = user_view(&sim, &view, "jane");
    assert_eq!(jane.colour, display_colour(BLUE));
    assert_eq!(jane.avatar.accessories, Accessory::named("crown").bit());

    // hiding the AI decorations leaves custom avatars alone
    sim.set_option("hide", "decorations").unwrap();
    frames(&mut sim, &log, &mut view, 1);
    assert_eq!(
        user_view(&sim, &view, "jane").avatar.accessories,
        Accessory::named("crown").bit()
    );
    // hiding users hides both
    sim.set_option("hide", "users").unwrap();
    frames(&mut sim, &log, &mut view, 1);
    assert!(view.users.is_empty());
    assert_eq!(sim.status(&log).avatar_users, 0);
}

#[test]
fn a_spec_that_arrives_after_the_first_commit_still_applies() {
    let mut log = avatar_log(&[]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    frames(&mut sim, &log, &mut view, 300);
    assert_eq!(sim.users[sim.user_map["jane"]].avatar, None);
    assert_eq!(user_view(&sim, &view, "jane").avatar.accessories, 0);

    assert!(set_avatar(&mut log, "jane", "v:1,acc:flower"));
    frames(&mut sim, &log, &mut view, 1);
    assert_eq!(
        user_view(&sim, &view, "jane").avatar.accessories,
        Accessory::named("flower").bit()
    );
    // the first spec for a name wins
    assert!(!set_avatar(&mut log, "jane", "v:1,acc:crown"));
    frames(&mut sim, &log, &mut view, 1);
    assert_eq!(
        user_view(&sim, &view, "jane").avatar.accessories,
        Accessory::named("flower").bit()
    );
}

#[test]
fn users_created_by_a_seek_or_a_restart_keep_their_avatars() {
    let log = avatar_log(&[("bob", "v:1,tint:ff8800,acc:beanie")]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    let check = |sim: &Simulation, view: &SceneView| {
        let bob = user_view(sim, view, "bob");
        assert_eq!(bob.colour, display_colour([0xff, 0x88, 0x00]));
        assert_eq!(bob.avatar.accessories, Accessory::named("beanie").bit());
    };
    frames(&mut sim, &log, &mut view, 120);
    check(&sim, &view);

    sim.seek(&log, 0.5);
    frames(&mut sim, &log, &mut view, 120);
    check(&sim, &view);

    sim.restart(&log);
    frames(&mut sim, &log, &mut view, 120);
    check(&sim, &view);
}

#[test]
fn two_runs_draw_the_same_avatars() {
    let log = avatar_log(&[
        ("jane", "v:1,acc:headphones+bowtie"),
        ("bob", "v:1,tint:00aa55"),
    ]);
    let run = || {
        let mut sim = new_sim();
        let mut view = SceneView::default();
        let mut out = Vec::new();
        for _ in 0..200 {
            frames(&mut sim, &log, &mut view, 1);
            out.push(crate::view_hash::hash_view(&view));
        }
        out
    };
    assert_eq!(run(), run());
}

#[test]
fn decorations_in_the_contributor_colour_follow_the_tint() {
    let log = avatar_log(&[("bob", "v:1,tint:3366cc")]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    frames(&mut sim, &log, &mut view, 300);
    sim.set_option("user-style", "human & !ai => halo=on")
        .unwrap();
    sim.extract_view(&log, &mut view);
    let bob = user_view(&sim, &view, "bob");
    let c = display_colour(BLUE);
    let b = |x: f32| (x * 255.0 + 0.5) as u8;
    assert_eq!(
        bob.decor.tint[DecoKind::Halo.index()],
        [b(c.x), b(c.y), b(c.z)]
    );

    // with avatars hidden they take the name colour again
    sim.set_option("hide-avatars", "true").unwrap();
    sim.extract_view(&log, &mut view);
    let c = name_colour(&sim, "bob");
    assert_eq!(
        user_view(&sim, &view, "bob").decor.tint[DecoKind::Halo.index()],
        [b(c.x), b(c.y), b(c.z)]
    );
}

#[test]
fn spec_parts_are_drawn_and_default_faces_fill_the_rest_when_on() {
    use crate::avatar::PartSlot;
    use crate::avatar::catalogue::PARTS;
    let log = avatar_log(&[("jane", "v:2,eyes:wink,top:none")]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    frames(&mut sim, &log, &mut view, 300);
    let part = |u: &UserView, slot: PartSlot| {
        let p = u.avatar.parts[slot.index()];
        (p != 0).then(|| PARTS[p as usize - 1].id)
    };
    // Off by default: only the spec's parts.
    let jane = user_view(&sim, &view, "jane");
    assert_eq!(part(&jane, PartSlot::Eyes), Some("wink"));
    assert_eq!(jane.avatar.parts.iter().filter(|&&p| p != 0).count(), 1);
    assert!(user_view(&sim, &view, "bob").avatar.is_empty());

    sim.set_option("avatar-faces", "true").unwrap();
    frames(&mut sim, &log, &mut view, 1);
    let jane = user_view(&sim, &view, "jane");
    assert_eq!(part(&jane, PartSlot::Eyes), Some("wink"));
    assert_eq!(part(&jane, PartSlot::Top), None, "top:none stays bald");
    assert!(part(&jane, PartSlot::Mouth).is_some());
    let bob = user_view(&sim, &view, "bob");
    assert!(part(&bob, PartSlot::Eyes).is_some() && part(&bob, PartSlot::Mouth).is_some());
    let face = crate::avatar::default_face("bob");
    assert_eq!(
        bob.avatar.parts[PartSlot::Eyes.index()],
        face.parts[PartSlot::Eyes.index()] + 1
    );
    // No accessories: nothing waits on AI.
    assert_eq!((bob.avatar.accessories, bob.avatar.ai), (0, 0.0));

    // hide=avatars turns default faces off too.
    sim.set_option("hide", "avatars").unwrap();
    frames(&mut sim, &log, &mut view, 1);
    assert!(view.users.iter().all(|u| u.avatar.is_empty()));
}

fn supply(log: &mut EventLog, user: &str, text: &str) -> bool {
    log.set_supplied_avatar(user, AvatarSpec::parse(text).0.unwrap())
}

#[test]
fn a_supplied_spec_wins_over_the_logs_own_and_survives_a_restart() {
    // jane's log spec gives a crown, the supplied one a blue tint and glasses.
    let mut log = avatar_log(&[("jane", "v:1,acc:crown")]);
    assert!(supply(&mut log, "jane", "v:2,tint:3366cc,acc:glasses"));
    assert!(
        !supply(&mut log, "jane", "v:2,acc:crown"),
        "the first supplied spec wins"
    );
    // a name the log has not reached yet is fine
    assert!(supply(&mut log, "carol", "v:2,acc:crown"));
    assert_eq!((log.avatar_count(), log.supplied_avatar_count()), (1, 2));
    let jane_id = log.lookup("jane").unwrap();
    assert_eq!(
        log.logged_avatar(jane_id).unwrap().accessories,
        Accessory::named("crown").bit()
    );

    let mut sim = new_sim();
    let mut view = SceneView::default();
    frames(&mut sim, &log, &mut view, 300);
    let jane = user_view(&sim, &view, "jane");
    assert_eq!(jane.colour, display_colour(BLUE));
    assert_eq!(jane.avatar.accessories, Accessory::named("glasses").bit());
    sim.restart(&log);
    frames(&mut sim, &log, &mut view, 300);
    assert_eq!(
        user_view(&sim, &view, "jane").avatar.accessories,
        Accessory::named("glasses").bit()
    );
    // bob has neither
    assert_eq!(user_view(&sim, &view, "bob").avatar.accessories, 0);
}

#[test]
fn a_spec_supplied_after_users_exist_reaches_them() {
    let mut log = avatar_log(&[]);
    let mut sim = new_sim();
    let mut view = SceneView::default();
    frames(&mut sim, &log, &mut view, 120);
    assert_eq!(
        user_view(&sim, &view, "bob").colour,
        name_colour(&sim, "bob")
    );
    assert!(supply(&mut log, "bob", "v:2,tint:3366cc"));
    frames(&mut sim, &log, &mut view, 2);
    assert_eq!(user_view(&sim, &view, "bob").colour, display_colour(BLUE));
    // the log is cleared with its supplied specs
    log.clear();
    assert_eq!(log.supplied_avatar_count(), 0);
}
