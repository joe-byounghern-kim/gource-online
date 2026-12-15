// SPDX-License-Identifier: GPL-3.0-or-later

//! Transfer a playback engine's live state (settings snapshot, viewport, time
//! zone offsets and supplied avatars) across the WebAssembly module boundary to
//! the lazy-loaded recorder module (`gource-web-record`, REC-119).
//!
//! Only the small JSON encoder is compiled into the initial playback module;
//! decoding runs only when the `record` feature is enabled.

use std::fmt::Write;

use glam::Vec3;
use gource_core::settings::Settings;
use gource_render::Backend;

use crate::engine::{Clock, Engine};

type ColourGetter = fn(&Settings) -> Vec3;

const COLOUR_OPTIONS: &[(&str, ColourGetter)] = &[
    ("background-colour", |s| s.background_colour),
    ("font-colour", |s| s.font_colour),
    ("dir-colour", |s| s.dir_colour),
    ("highlight-colour", |s| s.highlight_colour),
    ("selection-colour", |s| s.selection_colour),
    ("filename-colour", |s| s.filename_colour),
    ("caption-colour", |s| s.caption_colour),
];

/// Serialise the live engine's non-log recording state into a compact JSON
/// object. Pair with `gource_sources::encode_event_log(engine.log())`.
pub fn export_record_meta<B: Backend, C: Clock>(engine: &Engine<B, C>) -> String {
    let settings = engine.simulation().settings_snapshot();
    let defaults = Settings::default();
    let log = engine.log();
    let [w, h] = engine.device_size();
    let dpr = engine.dpr();

    let mut out = String::with_capacity(512);
    let _ = write!(
        out,
        "{{\"v\":1,\"log_revision\":{},\"total_bytes\":{},\"complete\":{},\"device\":[{},{}],\"dpr\":{},\"utc_offset_minutes\":{},\"utc_offset_changes\":[",
        engine.log_revision(),
        log.total_bytes(),
        log.is_complete(),
        w,
        h,
        format_f64(dpr),
        settings.utc_offset_minutes,
    );
    for (i, &(ts, off)) in settings.utc_offset_changes.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "[{ts},{off}]");
    }
    out.push_str("],\"options\":{");

    let mut first = true;
    for &name in Settings::option_names() {
        // `hide-*` booleans are covered by canonical `hide`, and `font-scale`
        // must stay unset when `default_font_scale` is still true.
        if name.starts_with("hide-") && name != "hide-pull-requests" {
            continue;
        }
        if name == "font-scale" && settings.default_font_scale {
            continue;
        }
        if let Some((_, get_colour)) = COLOUR_OPTIONS.iter().find(|&&(n, _)| n == name) {
            let cur = get_colour(&settings);
            let def = get_colour(&defaults);
            if cur == def {
                continue;
            }
            if !first {
                out.push(',');
            }
            first = false;
            push_json_str(&mut out, name);
            out.push(':');
            let val = format!(
                "vec3({},{},{})",
                format_f32(cur.x),
                format_f32(cur.y),
                format_f32(cur.z)
            );
            push_json_str(&mut out, &val);
            continue;
        }
        let Some(cur) = settings.option_value(name) else {
            continue;
        };
        let def = defaults.option_value(name).unwrap_or_default();
        if cur == def {
            continue;
        }
        if !first {
            out.push(',');
        }
        first = false;
        push_json_str(&mut out, name);
        out.push(':');
        push_json_str(&mut out, &cur);
    }

    out.push_str("},\"supplied_avatars\":[");
    for (i, (user, spec)) in log.supplied_avatars().into_iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        push_json_str(&mut out, user);
        out.push(',');
        push_json_str(&mut out, &spec.to_text());
        out.push(']');
    }
    out.push_str("]}");
    out
}

fn format_f64(v: f64) -> String {
    if v.is_finite() {
        v.to_string()
    } else {
        "1".to_string()
    }
}

fn format_f32(v: f32) -> String {
    if v.is_finite() {
        v.to_string()
    } else {
        "0".to_string()
    }
}

pub(crate) fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(feature = "record")]
pub mod restore {
    use gource_core::avatar::AvatarSpec;
    use gource_core::events::EventLog;
    use gource_core::settings::Settings;
    use gource_sources::apply_batch;

    use crate::record::json::{Value, parse};
    use crate::record::setup::LiveView;
    use crate::record::{RecordError, codes};

    /// Parsed metadata from [`super::export_record_meta`].
    pub struct RestoredMeta {
        pub total_bytes: u64,
        pub complete: bool,
        pub settings: Settings,
        pub live: LiveView,
        pub supplied_avatars: Vec<(String, AvatarSpec)>,
    }

    fn err(msg: impl Into<String>) -> RecordError {
        RecordError::new(codes::INVALID_OPTION, msg.into())
    }

    fn req_num(obj: &Value, key: &str) -> Result<f64, RecordError> {
        obj.get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .ok_or_else(|| err(format!("snapshot missing numeric '{key}'")))
    }

    fn as_array(v: &Value) -> Option<&[Value]> {
        match v {
            Value::Array(items) => Some(items),
            _ => None,
        }
    }

    pub fn parse_meta(meta_json: &str) -> Result<RestoredMeta, RecordError> {
        let root = parse(meta_json).map_err(|e| err(format!("invalid snapshot metadata: {e}")))?;
        let total_bytes = req_num(&root, "total_bytes")?.max(0.0) as u64;
        let complete = root
            .get("complete")
            .and_then(Value::as_bool)
            .ok_or_else(|| err("snapshot missing 'complete'"))?;
        let device_arr = root
            .get("device")
            .and_then(as_array)
            .filter(|a| a.len() == 2)
            .ok_or_else(|| err("snapshot missing 'device'"))?;
        let device = [
            device_arr[0].as_f64().unwrap_or(0.0).max(0.0) as u32,
            device_arr[1].as_f64().unwrap_or(0.0).max(0.0) as u32,
        ];
        let dpr = req_num(&root, "dpr")?;
        let utc_offset_minutes = req_num(&root, "utc_offset_minutes")?.round() as i32;

        let mut utc_offset_changes = Vec::new();
        if let Some(items) = root.get("utc_offset_changes").and_then(as_array) {
            for item in items {
                let pair = as_array(item)
                    .filter(|p| p.len() == 2)
                    .ok_or_else(|| err("invalid utc_offset_changes entry"))?;
                let ts = pair[0]
                    .as_f64()
                    .ok_or_else(|| err("invalid offset timestamp"))?
                    as i64;
                let off = pair[1]
                    .as_f64()
                    .ok_or_else(|| err("invalid offset value"))? as i32;
                utc_offset_changes.push((ts, off));
            }
        }

        let mut settings = Settings {
            utc_offset_minutes,
            utc_offset_changes,
            ..Settings::default()
        };
        if let Some(members) = root.get("options").and_then(Value::members) {
            for (name, val) in members {
                let text = val
                    .as_str()
                    .ok_or_else(|| err(format!("snapshot option '{name}' must be a string")))?;
                settings
                    .apply_option(name, text)
                    .map_err(|e| err(e.to_string()))?;
            }
        }

        let mut supplied_avatars = Vec::new();
        if let Some(items) = root.get("supplied_avatars").and_then(as_array) {
            for item in items {
                let pair = as_array(item)
                    .filter(|p| p.len() == 2)
                    .ok_or_else(|| err("invalid supplied_avatars entry"))?;
                let name = pair[0]
                    .as_str()
                    .ok_or_else(|| err("invalid supplied avatar name"))?;
                let spec_text = pair[1]
                    .as_str()
                    .ok_or_else(|| err("invalid supplied avatar spec"))?;
                if let (Some(spec), _) = AvatarSpec::parse(spec_text) {
                    supplied_avatars.push((name.to_string(), spec));
                }
            }
        }

        Ok(RestoredMeta {
            total_bytes,
            complete,
            settings,
            live: LiveView { device, dpr },
            supplied_avatars,
        })
    }

    pub fn restore_log(log_batch: &[u8], meta: &RestoredMeta) -> Result<EventLog, RecordError> {
        let mut log = EventLog::new();
        if !log_batch.is_empty() {
            apply_batch(&mut log, log_batch)
                .map_err(|e| err(format!("invalid recording log batch: {e}")))?;
        }
        for (name, spec) in &meta.supplied_avatars {
            log.set_supplied_avatar(name, *spec);
        }
        log.set_total_bytes(meta.total_bytes.max(log.total_bytes()));
        log.set_complete(meta.complete);
        Ok(log)
    }
}

#[cfg(all(test, feature = "record"))]
mod tests {
    use std::convert::Infallible;

    use gource_core::avatar::{Accessory, AvatarSpec};
    use gource_render::{Backend, BackendStats, Frame, GlyphSource, MonospaceGlyphs};
    use gource_sources::encode_event_log;

    use super::restore::{parse_meta, restore_log};
    use super::*;
    use crate::parser::ChunkParser;

    struct DummyClock;
    impl Clock for DummyClock {
        fn now_ms(&self) -> f64 {
            0.0
        }
    }

    #[derive(Default)]
    struct TestBackend(MonospaceGlyphs);
    impl Backend for TestBackend {
        type Error = Infallible;
        fn resize(&mut self, _width: u32, _height: u32) {}
        fn glyphs(&mut self) -> &mut dyn GlyphSource {
            &mut self.0
        }
        fn draw_frame(&mut self, _frame: &Frame) -> Result<BackendStats, Self::Error> {
            Ok(BackendStats {
                draw_calls: 0,
                vertices: 0,
                uploaded_bytes: 0,
            })
        }
    }

    #[test]
    fn snapshot_round_trips_settings_log_and_supplied_avatars() {
        let mut settings = Settings {
            utc_offset_minutes: 600,
            utc_offset_changes: vec![(1_700_000_000, 660), (1_710_000_000, 600)],
            ..Settings::default()
        };
        settings.apply_option("hide", "filenames,bloom").unwrap();
        settings.apply_option("seconds-per-day", "2.5").unwrap();
        settings
            .apply_option("background-colour", "112233")
            .unwrap();
        settings
            .apply_option("title", "Demo \"Quoted\"\nLine")
            .unwrap();
        settings.apply_option("hash-seed", "99").unwrap();
        settings.apply_option("key", "true").unwrap();
        settings.apply_option("ai-style", "hat").unwrap();
        settings.apply_option("ai-filter", "only-assisted").unwrap();
        settings.apply_option("agent-key", "true").unwrap();

        let mut engine = Engine::new(TestBackend::default(), DummyClock, settings);
        let mut parser = ChunkParser::new(0);
        let raw = b"1704067200|Alice|A|/src/a.rs\n1704153600|Bob|M|/src/a.rs\n";
        let b1 = parser.push(raw);
        if !b1.is_empty() {
            engine.append_batch(&b1).unwrap();
        }
        let b2 = parser.finish();
        if !b2.is_empty() {
            engine.append_batch(&b2).unwrap();
        }
        let spec =
            AvatarSpec::from_parts(Some([0x12, 0x34, 0x56]), &[Accessory::named("crown")]).unwrap();
        assert!(engine.supply_avatar("Alice", &spec.to_text()));
        engine.finish_log(raw.len() as f64);

        let batch = encode_event_log(engine.log());
        let meta_json = export_record_meta(&engine);
        let meta = parse_meta(&meta_json).unwrap();
        let restored_log = restore_log(&batch, &meta).unwrap();

        assert_eq!(meta.settings, engine.simulation().settings_snapshot());
        assert!(meta.complete);
        assert_eq!(meta.total_bytes, raw.len() as u64);
        assert_eq!(restored_log.commit_count(), 2);
        assert_eq!(restored_log.supplied_avatar_count(), 1);
        assert_eq!(restored_log.avatar(restored_log.commit(0).user), Some(spec));
    }

    #[test]
    fn default_settings_keep_default_font_scale_and_exact_bg_colour() {
        let engine = Engine::new(TestBackend::default(), DummyClock, Settings::default());
        let meta = parse_meta(&export_record_meta(&engine)).unwrap();
        assert!(meta.settings.default_font_scale);
        assert_eq!(meta.settings, Settings::default());
    }

    #[test]
    fn log_revision_bumps_when_replacing_same_commit_count_log() {
        let mut engine = Engine::new(TestBackend::default(), DummyClock, Settings::default());
        let load = |engine: &mut Engine<TestBackend, DummyClock>, line: &[u8]| {
            let mut parser = ChunkParser::new(0);
            engine.begin_log();
            let b1 = parser.push(line);
            if !b1.is_empty() {
                engine.append_batch(&b1).unwrap();
            }
            let b2 = parser.finish();
            if !b2.is_empty() {
                engine.append_batch(&b2).unwrap();
            }
            engine.finish_log(line.len() as f64);
        };
        load(&mut engine, b"1672531200|Alice|A|/a.rs\n");
        let rev_2023 = engine.log_revision();
        let meta_2023 = export_record_meta(&engine);
        assert!(meta_2023.contains(&format!("\"log_revision\":{rev_2023}")));

        load(&mut engine, b"1704067200|Alice|A|/a.rs\n");
        let rev_2024 = engine.log_revision();
        assert_ne!(rev_2023, rev_2024);
        assert_eq!(engine.log().commit_count(), 1);
        let meta_2024 = export_record_meta(&engine);
        assert!(meta_2024.contains(&format!("\"log_revision\":{rev_2024}")));
    }
}
