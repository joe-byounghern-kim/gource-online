// SPDX-License-Identifier: GPL-3.0-or-later

//! Custom avatars in the custom log: the shared vectors
//! (`packages/protocol/vectors/avatar-specs.json`, also checked by
//! `@gource-online/protocol`), the `avatar` meta key, the sinks, the
//! batch wrapper (version 5, and version 4 as version 1 wrote it) and the
//! writer.

use gource_core::avatar::catalogue::HAIR_COLOURS;
use gource_core::avatar::{AVATAR_VERSION, Accessory, AvatarSpec, MAX_AVATARS, PartSlot};
use gource_core::events::{ChangeEvent, ChangeKind, EventLog, StrId};
use gource_sources::{
    BatchEncoder, BoundedWriter, CommitSink, CustomLogParser, CustomLogWriter, EventLogSink,
    ParsedCommit, ParsedFile, apply_batch, encode_event_log, meta,
};
use serde_json::Value;

const VECTORS: &str = include_str!("../../../packages/protocol/vectors/avatar-specs.json");

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

fn spec(text: &str) -> AvatarSpec {
    let (spec, malformed) = AvatarSpec::parse(text);
    assert!(!malformed, "{text}");
    spec.unwrap()
}

fn read(text: &str) -> EventLog {
    let mut log = EventLog::new();
    let mut parser = CustomLogParser::new();
    let mut sink = EventLogSink::new(&mut log);
    parser.push(text.as_bytes(), &mut sink);
    parser.finish(&mut sink);
    log
}

/// The log's avatars by user name, in table order.
fn avatars(log: &EventLog) -> Vec<(String, String)> {
    log.avatars()
        .iter()
        .map(|&(user, spec)| (log.str(user).to_string(), spec.to_text()))
        .collect()
}

type Change = (String, String, Option<[u8; 3]>, u8);

/// Commits as (timestamp, user, changes, credits) with strings resolved.
fn commits(log: &EventLog) -> Vec<(i64, String, Vec<Change>, usize)> {
    (0..log.commit_count())
        .map(|i| {
            let c = log.commit(i);
            let changes = c
                .changes
                .iter()
                .map(|f| {
                    (
                        log.str(f.path).to_string(),
                        f.kind.as_action().to_string(),
                        f.colour,
                        f.event.code(),
                    )
                })
                .collect();
            (
                c.timestamp,
                log.str(c.user).to_string(),
                changes,
                log.attr_set(c.attrs).len(),
            )
        })
        .collect()
}

fn strings(log: &EventLog) -> Vec<String> {
    (0..log.string_count())
        .map(|i| log.str(StrId(i as u32)).to_string())
        .collect()
}

#[test]
fn the_shared_spec_vectors_parse_the_same() {
    let v = vectors();
    assert_eq!(v["version"], AVATAR_VERSION);
    let cases = v["specs"].as_array().unwrap();
    assert!(cases.len() > 50);
    for case in cases {
        let input = case["input"].as_str().unwrap();
        let (spec, malformed) = AvatarSpec::parse(input);
        assert_eq!(
            spec.map(|s| s.to_text()).as_deref(),
            case["spec"].as_str(),
            "{input:?}"
        );
        assert_eq!(malformed, case["malformed"].as_bool().unwrap(), "{input:?}");
        if let Some(s) = spec {
            assert!(s.is_valid(), "{input:?}");
            // the canonical text reads back as itself
            assert_eq!(AvatarSpec::parse(&s.to_text()), (Some(s), false));
        }
    }
}

#[test]
fn the_shared_accessory_table_matches() {
    let v = vectors();
    let table = v["accessories"].as_array().unwrap();
    assert_eq!(table.len(), Accessory::COUNT);
    for (entry, a) in table.iter().zip(Accessory::all()) {
        assert_eq!(entry["id"], a.id());
        assert_eq!(entry["slot"], a.slot().name());
        if a.info().art {
            let [r, g, b] = a.colour();
            assert_eq!(entry["colour"], format!("{r:02x}{g:02x}{b:02x}"));
        } else {
            assert!(entry["colour"].is_null(), "{}", a.id());
        }
    }
    let parts = v["parts"].as_object().unwrap();
    assert_eq!(parts.len(), PartSlot::ALL.len());
    for slot in PartSlot::ALL {
        let ids: Vec<&str> = slot.parts().iter().map(|p| p.id).collect();
        let table: Vec<&str> = parts[slot.name()]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| id.as_str().unwrap())
            .collect();
        assert_eq!(table, ids, "{slot:?}");
    }
    let hair: Vec<&str> = HAIR_COLOURS.iter().map(|h| h.id).collect();
    assert_eq!(v["hair"], serde_json::json!(hair));
}

#[test]
fn spec_vectors_read_the_same_from_a_meta_field() {
    for case in vectors()["specs"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        if input.contains(';') {
            // would split the meta field into two pairs
            continue;
        }
        let (spec, bad) = meta::parse_avatar(format!("avatar={input}").as_bytes());
        assert_eq!(
            spec.map(|s| s.to_text()).as_deref(),
            case["spec"].as_str(),
            "{input:?}"
        );
        assert_eq!(
            bad,
            u64::from(case["malformed"].as_bool().unwrap()),
            "{input:?}"
        );
    }
    // percent escapes are decoded first, spaces around the value trimmed
    assert_eq!(
        meta::parse_avatar(b"avatar= v%3A1,acc%3Acrown "),
        (Some(spec("v:1,acc:crown")), 0)
    );
    // the first pair wins, even a malformed one
    assert_eq!(
        meta::parse_avatar(b"avatar=v1;avatar=v:1,acc:crown"),
        (None, 1)
    );
    // a field over the limit is ignored as a whole
    let long = format!("avatar=v:1,acc:crown;x-pad={}", "p".repeat(500));
    assert_eq!(meta::parse_avatar(long.as_bytes()), (None, 1));
}

/// The lines the protocol helper `logLineWithAvatar` writes read back with
/// the avatar and everything else unchanged.
#[test]
fn the_protocol_helper_lines_read_back() {
    let mut checked = 0;
    for case in vectors()["lines"].as_array().unwrap() {
        let Some(output) = case["output"].as_str() else {
            continue;
        };
        let line = case["line"].as_str().unwrap();
        let spec = case["spec"].as_str().unwrap();
        let before = read(&format!("{line}\n"));
        let after = read(&format!("{output}\n"));
        assert_eq!(commits(&after), commits(&before), "{output:?}");
        let user = after.str(after.commit(0).user).to_string();
        assert_eq!(avatars(&after), [(user, spec.to_string())], "{output:?}");
        checked += 1;
    }
    assert!(checked >= 6);
}

/// `stripAvatarPairs` (`strip`): the engine reads the listed avatars from
/// each input, none from its output, and the same commits from both.
#[test]
fn the_protocol_strip_vectors_leave_no_avatar() {
    let cases = vectors()["strip"].as_array().unwrap().clone();
    assert!(cases.len() >= 15);
    for case in &cases {
        let (input, output) = (case["in"].as_str().unwrap(), case["out"].as_str().unwrap());
        let expected: Vec<(String, String)> = case["avatars"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| (p[0].as_str().unwrap().into(), p[1].as_str().unwrap().into()))
            .collect();
        let (before, after) = (read(input), read(output));
        assert_eq!(avatars(&before), expected, "{input:?}");
        assert_eq!(avatars(&after), [], "{output:?}");
        assert_eq!(commits(&after), commits(&before), "{input:?}");
    }
}

/// Records what a parser sends, in order.
#[derive(Default)]
struct Record(Vec<String>);

impl CommitSink for Record {
    fn commit(&mut self, commit: &ParsedCommit<'_>) {
        self.0.push(format!("commit {}", commit.username));
    }

    fn avatar(&mut self, user: &str, spec: AvatarSpec) {
        self.0.push(format!("avatar {user} {}", spec.to_text()));
    }
}

const LOG: &str = "\
1|jane|A|/a||avatar=v:1,acc:crown
1|jane|A|/b||ai=co:claude;avatar=v:1,acc:glasses
2|bob|M|/a|FF0000|avatar=v:1,tint:00ff00
3|jane|M|/b||avatar=v:1,acc:flower
4|carol|A|/c||avatar=v:9,acc:crown
5|dave|A|/d||avatar=crown
6||A|/e||avatar=v:1,acc:bowtie
7|erin|A|/f
7|erin|A|/g||avatar=v:1,tint:abcdef,acc:beanie+headphones
";

#[test]
fn the_parser_sends_the_first_valid_avatar_of_a_commit_before_it() {
    let mut parser = CustomLogParser::new();
    let mut record = Record::default();
    parser.push(LOG.as_bytes(), &mut record);
    parser.finish(&mut record);
    assert_eq!(
        record.0,
        [
            "avatar jane v:2,acc:crown",
            "commit jane",
            "avatar bob v:2,tint:00ff00",
            "commit bob",
            "avatar jane v:2,acc:flower",
            "commit jane",
            "commit carol",
            "commit dave",
            "avatar Unknown v:2,acc:bowtie",
            "commit Unknown",
            "avatar erin v:2,tint:abcdef,acc:beanie",
            "commit erin",
        ]
    );
    // only the malformed `crown` counts; a newer version is skipped quietly
    assert_eq!(parser.stats().bad_meta, 1);
    assert_eq!(parser.stats().commits, 7);

    let log = read(LOG);
    assert_eq!(
        avatars(&log),
        [
            ("jane".into(), "v:2,acc:crown".into()),
            ("bob".into(), "v:2,tint:00ff00".into()),
            ("Unknown".into(), "v:2,acc:bowtie".into()),
            ("erin".into(), "v:2,tint:abcdef,acc:beanie".into()),
        ]
    );
    // avatars change nothing else
    let plain: String = LOG
        .lines()
        .map(|l| match l.find("avatar=") {
            Some(at) => format!("{}\n", l[..at].trim_end_matches(';')),
            None => format!("{l}\n"),
        })
        .collect();
    let without = read(&plain);
    assert_eq!(commits(&log), commits(&without));
    assert_eq!(strings(&log), strings(&without));
    assert_eq!(without.avatar_count(), 0);
}

#[test]
fn chunk_boundaries_do_not_matter() {
    let whole = avatars(&read(LOG));
    for size in 1..=LOG.len() {
        let mut log = EventLog::new();
        let mut parser = CustomLogParser::new();
        let mut sink = EventLogSink::new(&mut log);
        for chunk in LOG.as_bytes().chunks(size) {
            parser.push(chunk, &mut sink);
        }
        parser.finish(&mut sink);
        assert_eq!(avatars(&log), whole, "chunks of {size}");
    }
}

/// Parse `text` through a [`BatchEncoder`], taking a batch after every
/// `chunk` bytes, and apply the batches to a fresh log.
fn through_batches(text: &str, chunk: usize) -> (EventLog, Vec<Vec<u8>>) {
    let mut encoder = BatchEncoder::new();
    let mut parser = CustomLogParser::new();
    let mut batches = Vec::new();
    for piece in text.as_bytes().chunks(chunk) {
        parser.push(piece, &mut encoder);
        let expected = encoder.pending_bytes();
        let batch = encoder.take_batch();
        assert_eq!(batch.len(), expected);
        batches.push(batch);
    }
    parser.finish(&mut encoder);
    batches.push(encoder.take_batch());
    batches.retain(|b| !b.is_empty());
    let mut log = EventLog::new();
    for batch in &batches {
        apply_batch(&mut log, batch).unwrap();
    }
    (log, batches)
}

#[test]
fn batches_carry_avatars_with_the_same_string_ids() {
    let direct = read(LOG);
    for chunk in [1, 7, 40, LOG.len()] {
        let (log, batches) = through_batches(LOG, chunk);
        assert_eq!(strings(&log), strings(&direct), "chunks of {chunk}");
        assert_eq!(commits(&log), commits(&direct));
        assert_eq!(log.avatars(), direct.avatars());
        assert!(batches.iter().any(|b| b[3] == 5));
        // only batches with new avatars are wrapped
        let wrapped = batches.iter().filter(|b| b[3] == 5).count();
        assert!(wrapped <= direct.avatar_count());
    }
    // a log without avatars keeps the plain format
    let plain = "1|a|A|/x\n2|b|M|/x|FF0000\n3|a|D|/x||ai=co:claude\n";
    let (_, batches) = through_batches(plain, 5);
    assert!(batches.iter().all(|b| b[3] == 2));
}

#[test]
fn batches_carry_parts_and_hair() {
    let text = "\
1|jane|A|/a||avatar=v:2,tint:3366cc,acc:wizard-hat+chip-pin,top:curly,eyes:wink,mouth:grin,face:freckles,body:hoodie,hair:auburn
2|bob|A|/b||avatar=v:2,top:none
3|carol|A|/c||avatar=v:2,hair:pink
4|dave|A|/d||avatar=v:1,acc:glasses
";
    let direct = read(text);
    assert_eq!(direct.avatar_count(), 4);
    for chunk in [1, 13, text.len()] {
        let (log, _) = through_batches(text, chunk);
        assert_eq!(avatars(&log), avatars(&direct), "chunks of {chunk}");
    }
    assert_eq!(
        avatars(&direct)[0].1,
        "v:2,tint:3366cc,acc:wizard-hat+chip-pin,top:curly,eyes:wink,mouth:grin,face:freckles,body:hoodie,hair:auburn"
    );
    let mut restored = EventLog::new();
    apply_batch(&mut restored, &encode_event_log(&direct)).unwrap();
    assert_eq!(avatars(&restored), avatars(&direct));
}

#[test]
fn the_cap_is_the_same_on_both_sides_of_a_batch() {
    let text: String = (0..MAX_AVATARS + 3)
        .map(|i| format!("{i}|u{i}|A|/f||avatar=v:1,acc:crown\n"))
        .collect();
    let direct = read(&text);
    assert_eq!(direct.avatar_count(), MAX_AVATARS);
    let (log, _) = through_batches(&text, 4096);
    assert_eq!(log.avatars(), direct.avatars());
    assert_eq!(strings(&log), strings(&direct));
}

/// An empty v2 batch that continues `log`.
fn empty_v2(log: &EventLog) -> Vec<u8> {
    let mut out = b"GEB\x02".to_vec();
    for n in [
        log.string_count() as u32,
        log.attr_set_count() as u32,
        log.commit_count() as u32,
        0,
        0,
        0,
        0,
    ] {
        out.extend_from_slice(&n.to_le_bytes());
    }
    out
}

/// An accessory mask as the version 5 entry stores it.
fn acc4(mask: u32) -> [u8; 4] {
    mask.to_le_bytes()
}

/// A version 5 batch of one avatar entry around `inner`.
fn wrap(first: u32, user: u8, flags: u8, rest: &[u8], inner: &[u8]) -> Vec<u8> {
    wrap_as(5, first, user, flags, rest, inner)
}

fn wrap_as(version: u8, first: u32, user: u8, flags: u8, rest: &[u8], inner: &[u8]) -> Vec<u8> {
    let mut out = b"GEB".to_vec();
    out.push(version);
    out.extend_from_slice(&first.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&[user, flags]);
    out.extend_from_slice(rest);
    out.extend_from_slice(inner);
    out
}

#[test]
fn a_bad_avatar_batch_changes_nothing() {
    let (_, batches) = through_batches("1|jane|A|/a||avatar=v:1,tint:3366cc,acc:crown\n", 64);
    let [batch] = &batches[..] else {
        panic!("{batches:?}")
    };
    assert_eq!(&batch[..4], b"GEB\x05");
    let mut log = EventLog::new();
    let summary = apply_batch(&mut log.clone(), batch).unwrap();
    assert_eq!(
        (summary.avatars, summary.commits, summary.strings),
        (1, 1, 2)
    );

    let crown = Accessory::named("crown").bit();
    let two_hats = crown | Accessory::named("beanie").bit();
    let mut bad: Vec<(&str, Vec<u8>)> = vec![
        ("truncated", batch[..batch.len() - 1].to_vec()),
        ("cut in the entries", batch[..14].to_vec()),
        ("out of order", wrap(1, 0, 0, &acc4(crown), &empty_v2(&log))),
        ("no inner batch", wrap(0, 0, 0, &acc4(crown), &[])),
        (
            "reserved flag",
            wrap(0, 0, 4, &acc4(crown), &empty_v2(&log)),
        ),
        ("two hats", wrap(0, 0, 0, &acc4(two_hats), &empty_v2(&log))),
        (
            "unknown accessory",
            wrap(0, 0, 0, &acc4(1 << Accessory::COUNT), &empty_v2(&log)),
        ),
        ("empty spec", wrap(0, 0, 0, &acc4(0), &empty_v2(&log))),
        (
            "empty parts",
            wrap(0, 0, 2, &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0], &empty_v2(&log)),
        ),
        (
            "unknown part",
            wrap(0, 0, 2, &[0, 0, 0, 0, 0, 200, 0, 0, 0, 0], &empty_v2(&log)),
        ),
        (
            "unknown hair colour",
            wrap(0, 0, 2, &[0, 0, 0, 0, 0, 0, 0, 0, 0, 200], &empty_v2(&log)),
        ),
        ("cut in the parts", wrap(0, 0, 2, &[0, 0, 0, 0, 1], &[])),
        ("unknown user", wrap(0, 0, 0, &acc4(crown), &empty_v2(&log))),
        (
            "nested",
            wrap(
                0,
                0,
                0,
                &acc4(crown),
                &wrap(0, 0, 0, &acc4(crown), &empty_v2(&log)),
            ),
        ),
    ];
    let mut no_avatars = batch.clone();
    no_avatars[8..12].copy_from_slice(&0u32.to_le_bytes());
    bad.push(("zero avatars", no_avatars));
    let mut corrupt_inner = batch.clone();
    let last = corrupt_inner.len() - 1;
    corrupt_inner[last] = 0xff;
    bad.push(("corrupt inner batch", corrupt_inner));
    let mut beyond = batch.clone();
    beyond[12] = 9; // user id past the inner batch's strings
    bad.push(("user id out of range", beyond));
    for (name, bytes) in &bad {
        assert!(apply_batch(&mut log, bytes).is_err(), "{name} was accepted");
        assert_eq!(
            (log.string_count(), log.commit_count(), log.avatar_count()),
            (0, 0, 0),
            "{name} changed the log"
        );
    }

    apply_batch(&mut log, batch).unwrap();
    assert!(apply_batch(&mut log, batch).is_err(), "applied twice");
    // a second avatar for a user who has one is refused, the rest untouched
    let jane = log.intern("jane");
    let again = wrap(1, jane.0 as u8, 0, &acc4(crown), &empty_v2(&log));
    assert!(apply_batch(&mut log, &again).is_err());
    assert_eq!(log.avatar_count(), 1);
    // an avatar for a known user without one is fine
    let path = log.intern("/a");
    let mut entry = vec![1, 2, 3];
    entry.extend(acc4(crown));
    entry.extend([2, 0, 0, 0, 0, 1]); // eyes: the second; hair: the first
    let ok = wrap(1, path.0 as u8, 3, &entry, &empty_v2(&log));
    assert_eq!(apply_batch(&mut log, &ok).unwrap().avatars, 1);
    let mut expected = AvatarSpec {
        tint: Some([1, 2, 3]),
        accessories: crown,
        ..AvatarSpec::default()
    };
    expected.parts[PartSlot::Top.index()] = 2;
    expected.hair = 1;
    assert_eq!(log.avatar(path), Some(expected));
}

/// A version 4 batch exactly as custom avatars version 1 (web-mvp
/// `2c82cd7`) encoded the log
/// `1700000000|jane|A|/a.rs||avatar=v:1,tint:3366cc,acc:crown+glasses` and
/// `1700000060|bob|M|/a.rs||avatar=v:1,acc:flower`: two entries with a
/// one-byte accessory mask, then the inner version 2 batch.
const V4_BATCH: [u8; 85] = [
    71, 69, 66, 4, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 51, 102, 204, 9, 2, 0, 32, 71, 69, 66, 2, 0, 0, 0,
    0, 1, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 4, 106, 97, 110,
    101, 5, 47, 97, 46, 114, 115, 3, 98, 111, 98, 128, 196, 159, 213, 12, 0, 0, 2, 1, 0, 120, 2,
    132, 1, 2, 1, 1,
];

#[test]
fn version_4_batches_still_read_as_written() {
    let mut log = EventLog::new();
    let summary = apply_batch(&mut log, &V4_BATCH).unwrap();
    assert_eq!((summary.avatars, summary.commits), (2, 2));
    let jane = log.intern("jane");
    let bob = log.intern("bob");
    assert_eq!(
        log.avatar(jane),
        Some(AvatarSpec {
            tint: Some([0x33, 0x66, 0xcc]),
            accessories: Accessory::named("crown").bit() | Accessory::named("glasses").bit(),
            ..AvatarSpec::default()
        })
    );
    assert_eq!(
        log.avatar(bob),
        Some(AvatarSpec {
            accessories: Accessory::named("flower").bit(),
            ..AvatarSpec::default()
        })
    );
    // the same log through today's encoder: version 5, the same avatars
    let text = "1700000000|jane|A|/a.rs||avatar=v:1,tint:3366cc,acc:crown+glasses\n\
                1700000060|bob|M|/a.rs||avatar=v:1,acc:flower\n";
    let (direct, batches) = through_batches(text, text.len());
    assert!(batches.iter().all(|b| b[3] == 5), "{batches:?}");
    assert_eq!(avatars(&direct), avatars(&log));
    assert_eq!(commits(&direct), commits(&log));

    // version 4 knows no parts flag and only six accessories in a one-byte mask
    let with = |at: usize, value: u8| {
        let mut b = V4_BATCH.to_vec();
        b[at] = value;
        b
    };
    for (name, bytes, why) in [
        ("parts flag", with(13, 3), "reserved avatar flag"),
        (
            "accessory past the sixth",
            with(17, 9 | 1 << 6),
            "unknown version 4 accessory",
        ),
        ("unknown wrapper version", with(3, 6), ""),
    ] {
        let mut log = EventLog::new();
        let e = apply_batch(&mut log, &bytes).expect_err(name);
        assert!(e.to_string().contains(why), "{name}: {e}");
        assert_eq!((log.avatar_count(), log.commit_count()), (0, 0), "{name}");
    }
}

#[test]
fn a_frozen_log_exports_its_avatars() {
    let direct = read(LOG);
    let mut restored = EventLog::new();
    apply_batch(&mut restored, &encode_event_log(&direct)).unwrap();
    assert_eq!(avatars(&restored), avatars(&direct));
    assert_eq!(commits(&restored), commits(&direct));
}

fn write(text: &str) -> String {
    let mut writer = CustomLogWriter::new(Vec::new());
    let mut parser = CustomLogParser::new();
    parser.push(text.as_bytes(), &mut writer);
    parser.finish(&mut writer);
    assert_eq!(writer.stats().avatars_omitted, 0);
    String::from_utf8(writer.finish().unwrap()).unwrap()
}

#[test]
fn the_writer_puts_avatars_on_their_users_next_commit() {
    let text = write(LOG);
    assert!(
        text.starts_with("1|jane|A|/a||ai=co:claude;avatar=v:2,acc:crown\n1|jane|A|/b\n"),
        "{text}"
    );
    assert!(
        text.contains("2|bob|M|/a|FF0000|avatar=v:2,tint:00ff00\n"),
        "{text}"
    );
    // jane's later spec (flower) is not written again: a reader keeps the first
    assert!(text.contains("3|jane|M|/b\n"), "{text}");
    assert!(text.contains("4|carol|A|/c\n"), "{text}");
    assert!(
        text.contains("7|erin|A|/f||avatar=v:2,tint:abcdef,acc:beanie\n7|erin|A|/g\n"),
        "{text}"
    );
    // credits first, then the avatar
    let credited = write("1|jane|A|/a||avatar=v:1,acc:crown;ai=co:claude\n");
    assert_eq!(credited, "1|jane|A|/a||ai=co:claude;avatar=v:2,acc:crown\n");

    let direct = read(LOG);
    assert_eq!(avatars(&read(&text)), avatars(&direct));
    assert_eq!(commits(&read(&text)), commits(&direct));

    // the frozen log's avatars go before each user's first commit
    let mut writer = CustomLogWriter::new(Vec::new());
    writer.write_event_log(&direct);
    let frozen = String::from_utf8(writer.finish().unwrap()).unwrap();
    assert_eq!(avatars(&read(&frozen)), avatars(&direct));
    assert!(
        frozen.starts_with("1|jane|A|/a||ai=co:claude;avatar=v:2,acc:crown\n"),
        "{frozen}"
    );
}

#[test]
fn the_writer_counts_avatars_it_could_not_place() {
    let mut writer = CustomLogWriter::new(Vec::new());
    writer.avatar("zed", spec("v:1,acc:crown"));
    assert!(writer.avatar_pending("zed"));
    assert_eq!(writer.stats().avatars_omitted, 1);

    // credits with escaped models fill the field (478 bytes): the avatar
    // (55 more) is left out whole, the credits stay
    let long = ":".repeat(64);
    let short = ":".repeat(20);
    let credits: Vec<_> = [("claude", &long), ("codex", &long), ("cursor", &short)]
        .into_iter()
        .map(|(agent, model)| gource_sources::ParsedAttribution {
            kind: gource_core::events::AttrKind::Assist,
            agent,
            model: Some(model.as_str()),
        })
        .collect();
    let mut writer = CustomLogWriter::new(Vec::new());
    writer.avatar(
        "jane",
        spec("v:1,tint:3366cc,acc:crown+glasses+bowtie+flower"),
    );
    let files = [ParsedFile {
        path: "/a",
        kind: gource_core::events::ChangeKind::Add,
        colour: None,
        event: gource_core::events::ChangeEvent::Commit,
    }];
    writer.commit(&ParsedCommit {
        timestamp: 1,
        username: "jane",
        files: &files,
        attrs: &credits,
        byte_offset: 0,
    });
    let stats = writer.stats();
    let text = String::from_utf8(writer.finish().unwrap()).unwrap();
    let field = text.trim_end().rsplit('|').next().unwrap();
    assert_eq!(field.len(), 478, "{text}");
    assert!(field.starts_with("ai=co:claude:%3A"), "{text}");
    assert_eq!((stats.avatars_omitted, stats.meta_trimmed), (1, 0));
    let log = read(&text);
    assert_eq!(log.avatar_count(), 0);
    assert_eq!(log.attr_set(log.commit(0).attrs).len(), 3);
}

#[test]
fn the_bounded_writer_counts_room_for_an_avatar() {
    let files = [ParsedFile {
        path: "/a",
        kind: gource_core::events::ChangeKind::Add,
        colour: None,
        event: gource_core::events::ChangeEvent::Commit,
    }];
    let commit = ParsedCommit {
        timestamp: 1,
        username: "jane",
        files: &files,
        attrs: &[],
        byte_offset: 0,
    };
    let line = 4 + BoundedWriter::<Vec<u8>>::LINE_OVERHEAD + 2;
    let mut plain = BoundedWriter::new(Vec::new(), line);
    plain.commit(&commit);
    assert!(!plain.exceeded());

    let mut with = BoundedWriter::new(Vec::new(), line);
    with.avatar("jane", spec("v:1,acc:crown"));
    with.commit(&commit);
    assert!(with.exceeded(), "the meta field was not counted");

    let mut roomy = BoundedWriter::new(Vec::new(), line + BoundedWriter::<Vec<u8>>::META_OVERHEAD);
    roomy.avatar("jane", spec("v:1,acc:crown"));
    roomy.commit(&commit);
    assert!(!roomy.exceeded());
    let text = String::from_utf8(roomy.finish().unwrap()).unwrap();
    assert_eq!(text, "1|jane|A|/a||avatar=v:2,acc:crown\n");
}

/// One commit of `files` (path, event) by `user` at `timestamp`.
fn commit_of<'a>(timestamp: i64, user: &'a str, files: &'a [ParsedFile<'a>]) -> ParsedCommit<'a> {
    ParsedCommit {
        timestamp,
        username: user,
        files,
        attrs: &[],
        byte_offset: 0,
    }
}

fn file(path: &str, event: ChangeEvent) -> ParsedFile<'_> {
    ParsedFile {
        path,
        kind: ChangeKind::Add,
        colour: None,
        event,
    }
}

#[test]
fn the_writer_keeps_the_first_spec_per_user_written_or_omitted() {
    // a later spec for a user whose spec was written is not written again
    let text = write("1|jane|A|/a||avatar=v:1,acc:crown\n2|jane|A|/b||avatar=v:1,tint:00ff00\n");
    assert_eq!(text, "1|jane|A|/a||avatar=v:2,acc:crown\n2|jane|A|/b\n");

    // nor after it was omitted for want of room: a reader of the input keeps
    // the first spec, so the output must not show the second instead
    let long = ":".repeat(64);
    let credits: Vec<_> = ["claude", "codex"]
        .into_iter()
        .map(|agent| gource_sources::ParsedAttribution {
            kind: gource_core::events::AttrKind::Assist,
            agent,
            model: Some(long.as_str()),
        })
        .chain([gource_sources::ParsedAttribution {
            kind: gource_core::events::AttrKind::Assist,
            agent: "cursor",
            model: Some(&long[..20]),
        }])
        .collect();
    let files = [file("/a", ChangeEvent::Commit)];
    let mut writer = CustomLogWriter::new(Vec::new());
    writer.avatar(
        "jane",
        spec("v:1,tint:3366cc,acc:crown+glasses+bowtie+flower"),
    );
    writer.commit(&ParsedCommit {
        attrs: &credits,
        ..commit_of(1, "jane", &files)
    });
    assert_eq!(writer.stats().avatars_omitted, 1);
    writer.avatar("jane", spec("v:1,acc:crown"));
    assert!(!writer.avatar_pending("jane"));
    writer.commit(&commit_of(2, "jane", &files));
    let text = String::from_utf8(writer.finish().unwrap()).unwrap();
    assert!(text.ends_with("\n2|jane|A|/a\n"), "{text}");

    // and like a reader it keeps specs for at most MAX_AVATARS names
    let mut writer = CustomLogWriter::new(Vec::new());
    for i in 0..=MAX_AVATARS {
        writer.avatar(&format!("u{i}"), spec("v:1,acc:crown"));
    }
    assert!(writer.avatar_pending(&format!("u{}", MAX_AVATARS - 1)));
    assert!(!writer.avatar_pending(&format!("u{MAX_AVATARS}")));
}

#[test]
fn the_writer_never_puts_an_avatar_on_a_pull_request_event_line() {
    // the commit's first line is a PR event: the avatar goes on its next line
    let text = write("3|bob|A|/pulls/7||ev=pr-merged;avatar=v:1,acc:beanie\n3|bob|M|/src/b.rs\n");
    assert_eq!(
        text,
        "3|bob|A|/pulls/7||ev=pr-merged\n3|bob|M|/src/b.rs||avatar=v:2,acc:beanie\n"
    );

    // a commit of event lines only leaves it for the user's next commit
    let text = write("3|bob|A|/pulls/7||ev=pr-opened;avatar=v:1,acc:beanie\n4|bob|M|/src/b.rs\n");
    assert_eq!(
        text,
        "3|bob|A|/pulls/7||ev=pr-opened\n4|bob|M|/src/b.rs||avatar=v:2,acc:beanie\n"
    );
    assert_eq!(
        avatars(&read(&text)),
        [("bob".into(), "v:2,acc:beanie".into())]
    );

    // and when no such commit follows, it is counted as omitted
    let events = [file("/pulls/7", ChangeEvent::PrClosed)];
    let mut writer = CustomLogWriter::new(Vec::new());
    writer.avatar("bob", spec("v:1,acc:beanie"));
    writer.commit(&commit_of(3, "bob", &events));
    assert!(writer.avatar_pending("bob"));
    assert_eq!(writer.stats().avatars_omitted, 1);
    let text = String::from_utf8(writer.finish().unwrap()).unwrap();
    assert_eq!(text, "3|bob|A|/pulls/7||ev=pr-closed\n");

    // the frozen log's export follows the same rule
    let log = read("3|bob|A|/pulls/7||ev=pr-merged;avatar=v:1,acc:beanie\n3|bob|M|/src/b.rs\n");
    let mut writer = CustomLogWriter::new(Vec::new());
    writer.write_event_log(&log);
    let frozen = String::from_utf8(writer.finish().unwrap()).unwrap();
    assert_eq!(
        frozen,
        "3|bob|A|/pulls/7||ev=pr-merged\n3|bob|M|/src/b.rs||avatar=v:2,acc:beanie\n"
    );
}

#[test]
fn the_bounded_writer_counts_an_avatar_apart_from_the_credits() {
    // credits on a PR event line, the avatar on the next line: both fit the bound
    let credits = [gource_sources::ParsedAttribution {
        kind: gource_core::events::AttrKind::Assist,
        agent: "claude",
        model: None,
    }];
    let files = [
        file("/pulls/7", ChangeEvent::PrMerged),
        file("/src/b.rs", ChangeEvent::Commit),
    ];
    let commit = ParsedCommit {
        attrs: &credits,
        ..commit_of(3, "bob", &files)
    };
    let lines = 2 * (3 + BoundedWriter::<Vec<u8>>::LINE_OVERHEAD) + 8 + 9;
    let room = lines + BoundedWriter::<Vec<u8>>::META_OVERHEAD;
    let mut tight = BoundedWriter::new(Vec::new(), room);
    tight.avatar("bob", spec("v:1,acc:beanie"));
    tight.commit(&commit);
    assert!(tight.exceeded(), "the avatar's line was not counted");

    let mut roomy =
        BoundedWriter::new(Vec::new(), room + BoundedWriter::<Vec<u8>>::AVATAR_OVERHEAD);
    roomy.avatar("bob", spec("v:1,acc:beanie"));
    roomy.commit(&commit);
    assert!(!roomy.exceeded());
    let text = String::from_utf8(roomy.finish().unwrap()).unwrap();
    assert_eq!(
        text,
        "3|bob|A|/pulls/7||ev=pr-merged;ai=co:claude\n3|bob|A|/src/b.rs||avatar=v:2,acc:beanie\n"
    );
    assert!(text.len() as u64 <= room + BoundedWriter::<Vec<u8>>::AVATAR_OVERHEAD);
}

#[test]
fn default_faces_match_the_shared_vectors() {
    use gource_core::avatar::catalogue::PARTS;
    use gource_core::avatar::default_face;
    let v = vectors();
    let rows = v["defaults"].as_array().unwrap();
    assert!(rows.len() >= 8);
    for row in rows {
        let name = row["name"].as_str().unwrap();
        let face = default_face(name);
        for slot in PartSlot::ALL {
            let field = ["top", "eyes", "mouth", "face", "body"][slot.index()];
            assert_eq!(
                PARTS[face.parts[slot.index()] as usize].id,
                row["parts"][field].as_str().unwrap(),
                "{name} {field}"
            );
        }
        assert_eq!(
            HAIR_COLOURS[face.hair as usize].id,
            row["parts"]["hair"].as_str().unwrap(),
            "{name}"
        );
    }
}
