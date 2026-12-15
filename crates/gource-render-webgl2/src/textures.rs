// SPDX-License-Identifier: GPL-3.0-or-later
// Derived from Gource, Copyright (C) 2009 Andrew Caudwell <acaudwell@gmail.com>.

//! Built-in textures. Gource grabs `file.png`, `user.png` and `beam.png`
//! through `TextureManager::grab(name, mipmaps = true, GL_CLAMP_TO_EDGE)`
//! (gource.cpp, user.cpp), so each gets a mipmap chain, trilinear
//! minification (`GL_LINEAR_MIPMAP_LINEAR`, `texturemanager.trilinear`),
//! linear magnification and clamp-to-edge wrapping (core/texture.cpp). Glyph
//! pages are created with `mipmaps = false`: linear/linear, clamp.
//!
//! The decoration atlas (`decorations.png`, port addition) is mipmapped the
//! same way, but only down to level [`DECO_TEXTURE_MAX_LEVEL`]: below that
//! the 4 px gutter between its cells would be gone and neighbours would
//! bleed in. The avatar atlas (`avatars.png`, viewer#182) likewise, to
//! [`AVATAR_TEXTURE_MAX_LEVEL`]; it is grey+alpha, uploaded as
//! `LUMINANCE_ALPHA`, which samples as `(l, l, l, a)`.
//!
//! The two atlases are not in the wasm module (viewer#188): the page fetches
//! their PNGs, decodes them and installs the pixels once per realm with
//! [`install_atlas`], which checks them against the size and checksum
//! `build.rs` took from `data/*.png`. Every backend draws an atlas that is not
//! installed yet as transparent (a 1×1 texture), and uploads it at the start
//! of the first frame after it is installed; restoring a lost context uploads
//! it again.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use gource_render::{AVATAR_TEXTURE_MAX_LEVEL, DECO_TEXTURE_MAX_LEVEL};
use wasm_bindgen::JsValue;
use web_sys::{HtmlCanvasElement, WebGl2RenderingContext as Gl, WebGlTexture};

/// Straight-alpha 8-bit pixels: decoded by `build.rs` or installed.
pub struct RgbaImage<'a> {
    pub width: u32,
    pub height: u32,
    /// Bytes a pixel: 4 (RGBA) or 2 (grey+alpha).
    pub channels: u32,
    /// Whole rows from the top. Rows past its end are zero.
    pub pixels: &'a [u8],
}

/// An atlas the page installs: what `build.rs` read from its PNG.
pub struct AtlasSpec {
    /// The file stem in `data/` and the name `install_atlas` takes.
    pub name: &'static str,
    pub width: u32,
    pub height: u32,
    /// Bytes a pixel: 4 (RGBA) or 2 (grey+alpha).
    pub channels: u32,
    /// FNV-1a 64 of the pixels.
    pub checksum: u64,
}

mod embedded {
    use super::{AtlasSpec, RgbaImage};
    include!(concat!(env!("OUT_DIR"), "/textures.rs"));
}

/// The atlases in install order, with their mipmap limits.
const ATLASES: [(&AtlasSpec, i32); 2] = [
    (&embedded::DECO, DECO_TEXTURE_MAX_LEVEL),
    (&embedded::AVATAR, AVATAR_TEXTURE_MAX_LEVEL),
];

thread_local! {
    /// Installed atlas pixels, by `ATLASES` index; shared by every backend.
    static INSTALLED: RefCell<[Option<Rc<[u8]>>; 2]> = const { RefCell::new([None, None]) };
    /// Bumped by every install, so each backend uploads what is new.
    static GENERATION: Cell<u32> = const { Cell::new(0) };
}

/// FNV-1a, 64 bits (`build.rs` computes the same from the PNG).
fn fnv1a64(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, &b| {
        (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// The atlas names `install_atlas` takes: `decorations`, `avatars`.
pub fn atlas_names() -> [&'static str; 2] {
    ATLASES.map(|(spec, _)| spec.name)
}

/// Install the decoded pixels of the atlas `name` (`decorations` or
/// `avatars`), in its PNG's channel layout. Refused, with the reason, when
/// the name is unknown or the pixels are not the ones this build was made
/// with (size, layout or checksum); an atlas installed before is kept.
pub fn install_atlas(name: &str, width: u32, height: u32, pixels: Vec<u8>) -> Result<(), String> {
    let Some(index) = ATLASES.iter().position(|(spec, _)| spec.name == name) else {
        return Err(format!("unknown atlas `{name}`"));
    };
    let spec = ATLASES[index].0;
    let expected = spec.width as usize * spec.height as usize * spec.channels as usize;
    if width != spec.width || height != spec.height || pixels.len() != expected {
        return Err(format!(
            "atlas `{name}` is {width}x{height} with {} bytes; this engine needs {}x{} with {expected} \
             (data/{name}.png of the same build)",
            pixels.len(),
            spec.width,
            spec.height,
        ));
    }
    if fnv1a64(&pixels) != spec.checksum {
        return Err(format!(
            "atlas `{name}` has other pixels than data/{name}.png of this build (checksum mismatch)"
        ));
    }
    INSTALLED.with_borrow_mut(|installed| installed[index] = Some(pixels.into()));
    GENERATION.set(GENERATION.get().wrapping_add(1));
    Ok(())
}

pub struct Textures {
    pub white: WebGlTexture,
    pub file: WebGlTexture,
    pub user: WebGlTexture,
    pub beam: WebGlTexture,
    pub glyphs: WebGlTexture,
    pub deco: WebGlTexture,
    pub avatar: WebGlTexture,
    /// `GENERATION` the atlas textures hold; `None` before the first sync.
    atlas_generation: Option<u32>,
}

impl Textures {
    pub fn new(gl: &Gl) -> Result<Self, JsValue> {
        // Rows are tightly packed RGBA; keep the WebGL unpack defaults.
        gl.pixel_storei(Gl::UNPACK_ALIGNMENT, 4);
        gl.pixel_storei(Gl::UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixel_storei(Gl::UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
        let white = RgbaImage {
            width: 1,
            height: 1,
            channels: 4,
            pixels: &[255, 255, 255, 255],
        };
        let mut textures = Textures {
            white: image(gl, &white, false)?,
            file: image(gl, &embedded::FILE, true)?,
            user: image(gl, &embedded::USER, true)?,
            beam: image(gl, &embedded::BEAM, true)?,
            deco: atlas_texture(gl, ATLASES[0].1)?,
            avatar: atlas_texture(gl, ATLASES[1].1)?,
            // Transparent until the atlas uploads its first page.
            glyphs: image(
                gl,
                &RgbaImage {
                    width: 1,
                    height: 1,
                    channels: 4,
                    pixels: &[0; 4],
                },
                false,
            )?,
            atlas_generation: None,
        };
        textures.sync_atlases(gl)?;
        gl.bind_texture(Gl::TEXTURE_2D, None);
        Ok(textures)
    }

    /// Upload the atlases installed since the last call; returns the bytes
    /// uploaded (0 when nothing changed). Leaves another texture bound when
    /// it uploads.
    pub fn sync_atlases(&mut self, gl: &Gl) -> Result<u32, JsValue> {
        let generation = GENERATION.get();
        if self.atlas_generation == Some(generation) {
            return Ok(0);
        }
        self.atlas_generation = Some(generation);
        let mut bytes = 0;
        INSTALLED.with_borrow(|installed| {
            for (i, (spec, _)) in ATLASES.iter().enumerate() {
                let Some(pixels) = &installed[i] else {
                    continue;
                };
                let texture = if i == 0 { &self.deco } else { &self.avatar };
                gl.bind_texture(Gl::TEXTURE_2D, Some(texture));
                let img = RgbaImage {
                    width: spec.width,
                    height: spec.height,
                    channels: spec.channels,
                    pixels,
                };
                upload(gl, &img)?;
                gl.generate_mipmap(Gl::TEXTURE_2D);
                bytes += pixels.len() as u32;
            }
            Ok::<_, JsValue>(())
        })?;
        Ok(bytes)
    }

    /// Replace the glyph texture with the atlas canvas.
    pub fn upload_glyphs(&self, gl: &Gl, canvas: &HtmlCanvasElement) -> Result<(), JsValue> {
        gl.bind_texture(Gl::TEXTURE_2D, Some(&self.glyphs));
        gl.tex_image_2d_with_u32_and_u32_and_html_canvas_element(
            Gl::TEXTURE_2D,
            0,
            Gl::RGBA as i32,
            Gl::RGBA,
            Gl::UNSIGNED_BYTE,
            canvas,
        )
    }
}

fn create(gl: &Gl) -> Result<WebGlTexture, JsValue> {
    let texture = gl
        .create_texture()
        .ok_or_else(|| JsValue::from_str("createTexture failed"))?;
    gl.bind_texture(Gl::TEXTURE_2D, Some(&texture));
    Ok(texture)
}

/// Level 0 of the bound texture from `img`. Rows that `img` leaves out stay
/// zero: WebGL clears a texture allocated without pixels.
fn upload(gl: &Gl, img: &RgbaImage) -> Result<(), JsValue> {
    let rows = img.pixels.len() / (img.width as usize * img.channels as usize);
    let whole = rows == img.height as usize;
    let format = if img.channels == 2 {
        // Rows of two-byte pixels are 2-byte aligned at most.
        gl.pixel_storei(Gl::UNPACK_ALIGNMENT, 2);
        Gl::LUMINANCE_ALPHA
    } else {
        Gl::RGBA
    };
    let result = upload_rows(gl, img, rows, whole, format);
    gl.pixel_storei(Gl::UNPACK_ALIGNMENT, 4);
    result
}

fn upload_rows(
    gl: &Gl,
    img: &RgbaImage,
    rows: usize,
    whole: bool,
    format: u32,
) -> Result<(), JsValue> {
    gl.tex_image_2d_with_i32_and_i32_and_i32_and_format_and_type_and_opt_u8_array(
        Gl::TEXTURE_2D,
        0,
        format as i32,
        img.width as i32,
        img.height as i32,
        0,
        format,
        Gl::UNSIGNED_BYTE,
        whole.then_some(img.pixels),
    )?;
    if !whole {
        gl.tex_sub_image_2d_with_i32_and_i32_and_u32_and_type_and_opt_u8_array(
            Gl::TEXTURE_2D,
            0,
            0,
            0,
            img.width as i32,
            rows as i32,
            format,
            Gl::UNSIGNED_BYTE,
            Some(img.pixels),
        )?;
    }
    Ok(())
}

fn image(gl: &Gl, img: &RgbaImage, mipmaps: bool) -> Result<WebGlTexture, JsValue> {
    let texture = create(gl)?;
    upload(gl, img)?;
    if mipmaps {
        gl.generate_mipmap(Gl::TEXTURE_2D);
    }
    parameters(gl, mipmaps);
    Ok(texture)
}

/// An atlas texture (decorations, avatars): mipmaps limited to
/// `max_level`, transparent until `sync_atlases` uploads its pixels.
fn atlas_texture(gl: &Gl, max_level: i32) -> Result<WebGlTexture, JsValue> {
    let texture = create(gl)?;
    gl.tex_parameteri(Gl::TEXTURE_2D, Gl::TEXTURE_MAX_LEVEL, max_level);
    let empty = RgbaImage {
        width: 1,
        height: 1,
        channels: 4,
        pixels: &[0; 4],
    };
    upload(gl, &empty)?;
    gl.generate_mipmap(Gl::TEXTURE_2D);
    parameters(gl, true);
    Ok(texture)
}

/// `TextureResource::setDefaultFiltering` + `setWrapStyle(GL_CLAMP_TO_EDGE)`
/// on the bound texture.
fn parameters(gl: &Gl, mipmaps: bool) {
    let min = if mipmaps {
        Gl::LINEAR_MIPMAP_LINEAR
    } else {
        Gl::LINEAR
    };
    gl.tex_parameteri(Gl::TEXTURE_2D, Gl::TEXTURE_MIN_FILTER, min as i32);
    gl.tex_parameteri(Gl::TEXTURE_2D, Gl::TEXTURE_MAG_FILTER, Gl::LINEAR as i32);
    gl.tex_parameteri(Gl::TEXTURE_2D, Gl::TEXTURE_WRAP_S, Gl::CLAMP_TO_EDGE as i32);
    gl.tex_parameteri(Gl::TEXTURE_2D, Gl::TEXTURE_WRAP_T, Gl::CLAMP_TO_EDGE as i32);
}
