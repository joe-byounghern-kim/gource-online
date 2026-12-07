// SPDX-License-Identifier: GPL-3.0-or-later

//! The avatar preview (viewer#182) without the JavaScript bindings: one
//! avatar spec drawn twice on its own canvas, as it always shows and as it
//! shows during AI-assisted work ([`gource_core::avatar::preview`]). The
//! player draws it for `?avatar-preview#spec=…` (apps/player README;
//! `src/avatar-preview.ts`); `AvatarPreview` is its `wasm-bindgen` surface.

use gource_core::avatar::AvatarSpec;
use gource_core::avatar::preview::{PreviewView, preview_scene};
use gource_core::settings::{OptionEffect, OptionError, Settings};
use gource_core::view::SceneView;
use gource_render::{Backend, Frame, FrameBuilder};

pub struct Preview<B: Backend> {
    backend: B,
    builder: FrameBuilder,
    frame: Frame,
    view: SceneView,
    settings: Settings,
    spec: Option<AvatarSpec>,
    name: String,
    which: PreviewView,
}

impl<B: Backend> Preview<B> {
    pub fn new(backend: B, settings: Settings) -> Self {
        Preview {
            backend,
            builder: FrameBuilder::new(),
            frame: Frame::default(),
            view: SceneView::default(),
            settings,
            spec: None,
            name: String::new(),
            which: PreviewView::Both,
        }
    }

    /// Show `spec` (the text form) for the log name `name`. Returns whether
    /// the text gives an avatar; when it does not, the default look shows.
    pub fn set_spec(&mut self, spec: &str, name: &str) -> bool {
        self.spec = AvatarSpec::parse(spec).0;
        self.name = name.to_owned();
        self.spec.is_some()
    }

    /// Draw both avatars, or only one (`both`, `base` or `ai`). False for
    /// another name; the view is unchanged then.
    pub fn set_view(&mut self, name: &str) -> bool {
        match PreviewView::from_name(name) {
            Some(which) => {
                self.which = which;
                true
            }
            None => false,
        }
    }

    /// A Gource option (`background-colour`, `avatar-faces`, `decor-motion`,
    /// `hash-seed`, `hide`, the bloom settings, ...): the preview reads only
    /// what concerns it.
    pub fn set_option(&mut self, name: &str, value: &str) -> Result<OptionEffect, OptionError> {
        self.settings.apply_option(name, value)
    }

    /// The drawable size in device pixels and the UI scale.
    pub fn resize(&mut self, width: u32, height: u32, ui_scale: f32) {
        self.view.viewport.x = width.max(1) as f32;
        self.view.viewport.y = height.max(1) as f32;
        self.view.ui_scale = ui_scale;
        self.backend.resize(width.max(1), height.max(1));
    }

    /// Draw the preview `seconds` after it started (the glow's pulse).
    pub fn draw(&mut self, seconds: f64) -> Result<(), B::Error> {
        preview_scene(
            &mut self.view,
            self.spec.as_ref(),
            &self.name,
            &self.settings,
            seconds,
            self.which,
        );
        self.builder.build(
            &self.view,
            &self.settings,
            0.0,
            self.backend.glyphs(),
            &mut self.frame,
        );
        self.backend.draw_frame(&self.frame)?;
        Ok(())
    }

    pub fn frame_data(&self) -> &Frame {
        &self.frame
    }

    pub fn scene_view(&self) -> &SceneView {
        &self.view
    }
}

#[cfg(test)]
mod tests {
    use gource_render::{BackendStats, GlyphSource, MonospaceGlyphs, Stream, TextureId};

    use super::*;

    #[derive(Default)]
    struct Fake {
        glyphs: MonospaceGlyphs,
        size: (u32, u32),
        draws: u32,
    }

    impl Backend for Fake {
        type Error = String;
        fn resize(&mut self, width: u32, height: u32) {
            self.size = (width, height);
        }
        fn glyphs(&mut self) -> &mut dyn GlyphSource {
            &mut self.glyphs
        }
        fn draw_frame(&mut self, _frame: &Frame) -> Result<BackendStats, String> {
            self.draws += 1;
            Ok(BackendStats::default())
        }
    }

    fn preview() -> Preview<Fake> {
        let mut p = Preview::new(Fake::default(), Settings::default());
        p.resize(600, 300, 1.0);
        p
    }

    #[test]
    fn a_spec_draws_two_avatars_and_the_ai_one_glows() {
        let mut p = preview();
        assert!(p.set_spec("v:2,tint:3366cc,acc:crown+glasses,top:curly", "jane"));
        p.draw(0.0).unwrap();
        assert_eq!(p.scene_view().users.len(), 2);
        let f = p.frame_data();
        let avatar: u32 = f
            .commands
            .iter()
            .filter(|c| c.texture == TextureId::Avatar)
            .map(|c| c.quad_count)
            .sum();
        // the hair on both sides, the two accessories on the right only
        assert_eq!(avatar, 2 + 2);
        let glow: u32 = f
            .commands
            .iter()
            .filter(|c| c.stream == Stream::Bloom)
            .map(|c| c.quad_count)
            .sum();
        // one soft glow for the AI side
        assert_eq!(glow, 1);
        assert_eq!(p.backend.draws, 1);
        assert_eq!(p.backend.size, (600, 300));
    }

    #[test]
    fn one_view_alone() {
        let mut p = preview();
        assert!(p.set_spec("v:2,acc:crown", "jane"));
        assert!(p.set_view("ai"));
        assert!(!p.set_view("left"));
        p.draw(0.0).unwrap();
        assert_eq!(p.scene_view().users.len(), 1);
        assert_eq!(p.scene_view().users[0].avatar.ai, 1.0);
    }

    #[test]
    fn options_and_bad_specs() {
        let mut p = preview();
        assert!(!p.set_spec("v:2,acc:jetpack", "jane"));
        assert!(!p.set_spec("nonsense", "jane"));
        p.set_option("avatar-faces", "true").unwrap();
        p.set_option("hide", "bloom").unwrap();
        assert!(p.set_option("avatar-faces", "maybe").is_err());
        p.draw(1.0).unwrap();
        let f = p.frame_data();
        // default faces on both sides, no glow without bloom
        assert!(f.commands.iter().any(|c| c.texture == TextureId::Avatar));
        assert!(
            f.commands
                .iter()
                .all(|c| c.stream != Stream::Bloom || c.quad_count == 0)
        );
    }
}
