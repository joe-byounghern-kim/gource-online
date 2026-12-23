// SPDX-License-Identifier: GPL-3.0-or-later

//! Separate WebAssembly module for browser video recording (REC-119).
//!
//! Loaded lazily on first Record so initial playback does not download the
//! recorder, planner, branding cards or MP4 muxer. Reconstructs the live
//! engine's immutable [`EventLog`] and [`Settings`] snapshot once via
//! [`RecordSnapshot`] and exposes the same recorder API (`GourceRecorder`,
//! `RecordPlanner`, `Mp4Muxer`, `record_plan`, `record_seconds_per_day`,
//! `parse_record_options`, `record_option_defs`).

#[cfg(target_arch = "wasm32")]
mod wasm_api {
    use gource_core::events::EventLog;
    use gource_core::settings::Settings;
    use gource_render_webgl2::WebGl2Backend;
    use gource_web::engine::Clock;
    use gource_web::record::driver::RecordDriver;
    use gource_web::record::json::{Value, string};
    use gource_web::record::mux::Muxer;
    use gource_web::record::planner::RecordPlanner;
    use gource_web::record::recipe::{RecipeKind, recipe};
    use gource_web::record::setup::{LiveView, RecordRequest, RecordSetup};
    use gource_web::record::{RecordError, codes};
    use gource_web::snapshot::restore::{parse_meta, restore_log};
    use js_sys::Uint8Array;
    use wasm_bindgen::prelude::*;
    use web_sys::{HtmlCanvasElement, ImageBitmap, Performance};

    /// Install straight-alpha atlas pixels before constructing any recorder.
    #[cfg(has_external_atlases)]
    #[wasm_bindgen]
    pub fn install_atlas(
        name: &str,
        width: u32,
        height: u32,
        pixels: Vec<u8>,
    ) -> Result<(), JsValue> {
        gource_render_webgl2::install_atlas(name, width, height, pixels).map_err(JsValue::from)
    }

    #[wasm_bindgen(start)]
    fn start() {
        std::panic::set_hook(Box::new(|info| {
            web_sys::console::error_1(&JsValue::from_str(&format!(
                "gource-web-record panicked: {info}"
            )));
        }));
    }

    struct PerfClock(Option<Performance>);

    impl PerfClock {
        fn new() -> Self {
            PerfClock(web_sys::window().and_then(|w| w.performance()))
        }
    }

    impl Clock for PerfClock {
        fn now_ms(&self) -> f64 {
            match &self.0 {
                Some(p) => p.now(),
                None => js_sys::Date::now(),
            }
        }
    }

    fn js(e: RecordError) -> JsError {
        JsError::new(&e.to_string())
    }

    /// Snapshot of the playback engine's complete event log and live settings,
    /// reconstructed in the recorder module's own linear memory.
    #[wasm_bindgen]
    pub struct RecordSnapshot {
        log: EventLog,
        settings: Settings,
        live: LiveView,
    }

    #[wasm_bindgen]
    impl RecordSnapshot {
        /// Reconstruct from `GourceApp.export_log_batch()` and
        /// `GourceApp.export_record_meta()`.
        pub fn create(log_batch: &[u8], meta_json: &str) -> Result<RecordSnapshot, JsError> {
            let meta = parse_meta(meta_json).map_err(js)?;
            let log = restore_log(log_batch, &meta).map_err(js)?;
            Ok(RecordSnapshot {
                log,
                settings: meta.settings,
                live: meta.live,
            })
        }

        /// Update live settings, viewport and supplied avatars without
        /// re-decoding the event log.
        pub fn update_meta(&mut self, meta_json: &str) -> Result<(), JsError> {
            let meta = parse_meta(meta_json).map_err(js)?;
            for (name, spec) in &meta.supplied_avatars {
                self.log.set_supplied_avatar(name, *spec);
            }
            self.log
                .set_total_bytes(meta.total_bytes.max(self.log.total_bytes()));
            self.log.set_complete(meta.complete);
            self.settings = meta.settings;
            self.live = meta.live;
            Ok(())
        }
    }

    /// A recording fork on its own canvas.
    #[wasm_bindgen]
    pub struct GourceRecorder {
        driver: RecordDriver<WebGl2Backend, PerfClock>,
        canvas: HtmlCanvasElement,
    }

    #[wasm_bindgen]
    impl GourceRecorder {
        pub fn create(
            snapshot: &RecordSnapshot,
            canvas: Option<HtmlCanvasElement>,
            options_json: &str,
        ) -> Result<GourceRecorder, JsError> {
            let request = RecordRequest::from_json(options_json).map_err(js)?;
            let canvas = match canvas {
                Some(c) => c,
                None => new_canvas().map_err(js)?,
            };
            let mut backend = WebGl2Backend::new(&canvas).map_err(|e| {
                js(RecordError::new(
                    codes::GL_FAILED,
                    format!("WebGL2 is not available for the recording ({e:?})."),
                ))
            })?;
            backend.set_glyph_budget(u32::MAX);
            let driver = RecordDriver::create(
                &snapshot.log,
                snapshot.settings.clone(),
                snapshot.live,
                &request,
                backend,
                PerfClock::new(),
            )
            .map_err(js)?;
            Ok(GourceRecorder { driver, canvas })
        }

        #[wasm_bindgen(getter)]
        pub fn canvas(&self) -> HtmlCanvasElement {
            self.canvas.clone()
        }

        /// The live view's background image for `key` (viewer#232), as
        /// `GourceApp.set_background_image` takes it; the page hands each
        /// over right after `create`. Throws as that does.
        pub fn set_background_image(
            &mut self,
            key: &str,
            image: &ImageBitmap,
        ) -> Result<(), JsError> {
            let engine = self.driver.engine_mut();
            let slot = engine
                .set_background(key, image.width(), image.height())
                .ok_or_else(|| JsError::new("invalid background image"))?;
            engine
                .backend_mut()
                .set_background(slot, Some(image.clone()));
            Ok(())
        }

        pub fn reconfigure(&mut self, options_json: &str) -> Result<(), JsError> {
            let request = RecordRequest::from_json(options_json).map_err(js)?;
            self.driver.reconfigure(&request).map_err(js)
        }

        pub fn plan_json(&self) -> String {
            self.driver.plan_value().to_json()
        }

        pub fn set_exact_frames(&mut self, frames: f64) {
            if frames.is_finite() && frames >= 1.0 {
                self.driver.set_exact_frames(frames as u64);
            }
        }

        pub fn preview_for(&mut self, sim_seconds: f64, ms: f64) -> Result<bool, JsError> {
            self.driver.preview_for(sim_seconds, ms).map_err(js)
        }

        pub fn redraw(&mut self) -> Result<(), JsError> {
            if !self.driver.is_prepared() {
                return Err(js(RecordError::new(
                    codes::BUSY,
                    "prepare_for must finish before drawing the opening scene",
                )));
            }
            self.driver
                .engine_mut()
                .render()
                .map_err(|e| js(RecordError::new(codes::GL_FAILED, format!("{e:?}"))))
        }

        pub fn begin_recording(&mut self) {
            self.driver.begin_recording();
            self.driver.engine_mut().backend_mut().reset_glyphs();
        }

        pub fn prepare_for(&mut self, ms: f64) -> bool {
            self.driver.prepare_for(ms)
        }

        pub fn step_frame(&mut self) -> Result<u32, JsError> {
            let flags = self.driver.step_frame().map_err(js)?;
            if self.driver.engine().backend().is_context_lost() {
                return Err(js(RecordError::new(
                    codes::GL_FAILED,
                    "The graphics context was lost; the recording stopped.",
                )));
            }
            Ok(flags)
        }

        pub fn frame_index(&self) -> f64 {
            self.driver.frame_index().map_or(-1.0, |n| n as f64)
        }

        pub fn frame_count(&self) -> f64 {
            self.driver.frames() as f64
        }

        pub fn pts_us(&self) -> f64 {
            self.driver.pts_us() as f64
        }

        pub fn duration_us(&self) -> f64 {
            self.driver.duration_us() as f64
        }

        pub fn progress(&self) -> f64 {
            self.driver.progress()
        }

        pub fn frame_hash(&self) -> String {
            format!("{:016x}", self.driver.frame_hash())
        }

        pub fn sim_date(&self) -> String {
            self.driver.engine().status().date
        }

        pub fn status_json(&self) -> String {
            self.driver.status_value().to_json()
        }

        pub fn stats_json(&self) -> String {
            self.driver.stats_value().to_json()
        }

        pub fn result_json(&self) -> String {
            self.driver.result_value().to_json()
        }

        pub fn recipe_json(&self, kind: &str, context_json: &str) -> Result<String, JsError> {
            let kind = RecipeKind::parse(kind).ok_or_else(|| {
                js(RecordError::new(
                    codes::INVALID_OPTION,
                    "recipe kind must be embedded or sidecar",
                ))
            })?;
            let setup = self.driver.setup();
            let log = self.driver.engine().log();
            let first =
                (!setup.estimate.empty()).then(|| log.commit(setup.estimate.range.start).timestamp);
            let result = (kind == RecipeKind::Sidecar).then(|| self.driver.result_value());
            recipe(setup, context_json, kind, result, first)
                .map(|v| v.to_json())
                .map_err(js)
        }
    }

    fn new_canvas() -> Result<HtmlCanvasElement, RecordError> {
        let fail = |what: &str| {
            RecordError::new(codes::GL_FAILED, format!("cannot create a canvas: {what}"))
        };
        let document = web_sys::window()
            .and_then(|w| w.document())
            .ok_or_else(|| fail("no document"))?;
        document
            .create_element("canvas")
            .map_err(|_| fail("createElement failed"))?
            .dyn_into::<HtmlCanvasElement>()
            .map_err(|_| fail("not a canvas"))
    }

    #[wasm_bindgen(js_name = RecordPlanner)]
    pub struct WasmRecordPlanner {
        inner: RecordPlanner<PerfClock>,
    }

    #[wasm_bindgen(js_class = RecordPlanner)]
    impl WasmRecordPlanner {
        pub fn create(
            snapshot: &RecordSnapshot,
            options_json: &str,
        ) -> Result<WasmRecordPlanner, JsError> {
            let request = RecordRequest::from_json(options_json).map_err(js)?;
            let inner = RecordPlanner::create(
                &snapshot.log,
                snapshot.settings.clone(),
                snapshot.live,
                &request,
                PerfClock::new(),
            )
            .map_err(js)?;
            Ok(WasmRecordPlanner { inner })
        }

        pub fn run_for(&mut self, ms: f64) -> u32 {
            self.inner.run_for(ms)
        }

        pub fn done(&self) -> bool {
            self.inner.done()
        }

        pub fn progress(&self) -> f64 {
            self.inner.progress()
        }

        pub fn result_json(&self) -> String {
            self.inner.result_value().to_json()
        }
    }

    fn resolve(snapshot: &RecordSnapshot, options_json: &str) -> Result<RecordSetup, JsError> {
        let request = RecordRequest::from_json(options_json).map_err(js)?;
        RecordSetup::resolve(&snapshot.settings, &request, snapshot.live, &snapshot.log).map_err(js)
    }

    #[wasm_bindgen]
    pub fn record_plan(snapshot: &RecordSnapshot, options_json: &str) -> Result<String, JsError> {
        Ok(resolve(snapshot, options_json)?.plan_value(None).to_json())
    }

    #[wasm_bindgen]
    pub fn record_seconds_per_day(
        snapshot: &RecordSnapshot,
        options_json: &str,
        seconds: f64,
    ) -> Result<Option<f64>, JsError> {
        Ok(resolve(snapshot, options_json)?.seconds_per_day_for(&snapshot.log, seconds))
    }

    #[wasm_bindgen]
    pub fn parse_record_options(pairs_json: &str) -> Result<String, JsError> {
        let request = RecordRequest::from_json(pairs_json).map_err(js)?;
        let mut settings = Settings::default();
        let mut out = Vec::new();
        for (name, value) in &request.overrides {
            settings
                .apply_option(name, value)
                .map_err(|e| js(RecordError::new(codes::INVALID_OPTION, e.to_string())))?;
            out.push((
                name.clone(),
                string(&settings.option_value(name).unwrap_or_default()),
            ));
        }
        let parsed = gource_web::record::json::parse(pairs_json).unwrap_or(Value::Null);
        for (name, _) in parsed.members().unwrap_or(&[]) {
            if let Some(v) = request.options.value(name) {
                out.push((name.clone(), string(&v)));
            }
        }
        Ok(Value::Object(out).to_json())
    }

    #[wasm_bindgen]
    pub fn record_option_defs() -> String {
        gource_web::record::options::defs_value().to_json()
    }

    #[wasm_bindgen]
    pub struct Mp4Muxer {
        inner: Muxer,
    }

    #[wasm_bindgen]
    impl Mp4Muxer {
        #[wasm_bindgen(constructor)]
        pub fn new(
            config_json: &str,
            avcc: &[u8],
            recipe: Option<Vec<u8>>,
        ) -> Result<Mp4Muxer, JsError> {
            Ok(Mp4Muxer {
                inner: Muxer::new(config_json, avcc, recipe).map_err(js)?,
            })
        }

        pub fn push(
            &mut self,
            data: &[u8],
            pts_us: f64,
            duration_us: f64,
            is_key: bool,
        ) -> Result<u32, JsError> {
            self.inner
                .push(data, pts_us, duration_us, is_key)
                .map(|n| n as u32)
                .map_err(js)
        }

        pub fn pending(&self) -> u32 {
            self.inner.pending() as u32
        }

        pub fn take_output(&mut self, dest: &Uint8Array) -> u32 {
            let n = self.inner.pending().min(dest.length() as usize);
            let bytes = self.inner.take(n);
            dest.subarray(0, bytes.len() as u32).copy_from(bytes);
            bytes.len() as u32
        }

        pub fn finish(&mut self) -> Result<u32, JsError> {
            self.inner.finish().map(|n| n as u32).map_err(js)
        }

        pub fn take_patches(&self) -> Vec<u8> {
            self.inner.patches()
        }

        pub fn placement_json(&self) -> String {
            self.inner.placement_value().to_json()
        }

        pub fn moov_at_end(&self) -> bool {
            self.inner.writer().moov_at_end()
        }

        pub fn recipe_dropped(&self) -> bool {
            self.inner.writer().recipe_dropped()
        }

        pub fn bytes_written(&self) -> f64 {
            self.inner.writer().bytes_written() as f64
        }

        pub fn frames(&self) -> f64 {
            self.inner.writer().frames() as f64
        }

        pub fn duration_us(&self) -> f64 {
            self.inner.writer().duration_us() as f64
        }

        pub fn codec(&self) -> String {
            self.inner.writer().avc().codec_string()
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_api::*;
