// SPDX-License-Identifier: GPL-3.0-or-later

//! viewer#233: pseudonymous and hash-shaped author names are drawn as
//! numbered labels, while everything else about the user keeps the name as
//! written (colour, default face, custom avatars).

mod common;

use gource_core::avatar::{AvatarSpec, display_colour};
use gource_core::events::EventLog;
use gource_core::settings::Settings;
use gource_core::view::{FontRole, SceneView};

const DT: f32 = 1.0 / 60.0;
const HEX_A: &str = "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb";
const HEX_B: &str = "3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d";

fn log_text() -> String {
    [
        "1000|acme/app|A|/app/a.rs".to_string(),
        format!("1001|unknown-commit-author-{HEX_A}|A|/app/b.rs"),
        format!("1002|contributor-{HEX_B}|A|/app/c.rs"),
        format!("1003|contributor-{HEX_A}|A|/app/d.rs"),
        format!("1004|{}|A|/app/e.rs", &HEX_B[..40]),
        format!("1005|contributor-{HEX_B}|M|/app/a.rs"),
    ]
    .join("\n")
        + "\n"
}

fn load(text: &str) -> EventLog {
    let mut log = EventLog::new();
    common::append_custom_log(&mut log, text, 0);
    log.set_total_bytes(text.len() as u64);
    log.set_complete(true);
    log
}

fn user_labels(view: &SceneView) -> Vec<String> {
    let mut names: Vec<String> = view
        .labels
        .iter()
        .filter(|l| matches!(l.font, FontRole::UserName | FontRole::UserSelected))
        .map(|l| view.str(l.text).to_string())
        .collect();
    names.sort();
    names
}

#[test]
fn uncertain_names_are_drawn_as_numbered_labels() {
    let log = load(&log_text());
    let settings = Settings {
        highlight_all_users: true,
        ..Settings::default()
    };
    let mut sim = common::new_sim(settings);
    let mut view = SceneView::default();
    common::run(&mut sim, &log, &mut view, 90, DT);
    assert_eq!(
        user_labels(&view),
        [
            "Contributor #1",
            "Contributor #2",
            "Unknown user #1",
            "Unknown user #2",
            "acme/app",
        ]
    );
    assert!(!view.text.contains(HEX_A) && !view.text.contains(&HEX_B[..32]));

    // The same log played again, from scratch, gives the same numbers.
    let mut again = common::new_sim(Settings {
        highlight_all_users: true,
        ..Settings::default()
    });
    let mut view_again = SceneView::default();
    common::run(&mut again, &log, &mut view_again, 90, DT);
    assert_eq!(user_labels(&view), user_labels(&view_again));
}

#[test]
fn colour_and_avatars_keep_the_written_name() {
    // A frame with the labels and the same frame without any names must draw
    // the same users: only the text differs.
    let log = load(&log_text());
    let mut with_names = common::new_sim(Settings {
        highlight_all_users: true,
        ..Settings::default()
    });
    let mut hidden = common::new_sim(Settings {
        hide_usernames: true,
        ..Settings::default()
    });
    let (mut a, mut b) = (SceneView::default(), SceneView::default());
    common::run(&mut with_names, &log, &mut a, 90, DT);
    common::run(&mut hidden, &log, &mut b, 90, DT);
    assert_eq!(a.users, b.users);

    // Another pseudonym in the same place gets the same label but its own
    // colour and face: they follow the name as written, not the label.
    let other = log_text().replace(HEX_B, &HEX_A.replace('a', "e"));
    let other = load(&other);
    let mut sim = common::new_sim(Settings {
        highlight_all_users: true,
        ..Settings::default()
    });
    let mut c = SceneView::default();
    common::run(&mut sim, &other, &mut c, 90, DT);
    assert_eq!(user_labels(&a), user_labels(&c));
    assert_ne!(a.users, c.users);

    // A custom avatar supplied for the pseudonym as written still reaches it.
    let mut log = load(&log_text());
    let (spec, _) = AvatarSpec::parse("v:2,tint:3366cc");
    assert!(log.set_supplied_avatar(&format!("contributor-{HEX_B}"), spec.unwrap()));
    let mut sim = common::new_sim(Settings::default());
    let mut view = SceneView::default();
    common::run(&mut sim, &log, &mut view, 90, DT);
    let tint = display_colour([0x33, 0x66, 0xcc]);
    assert!(view.users.iter().any(|u| u.colour == tint));
}
