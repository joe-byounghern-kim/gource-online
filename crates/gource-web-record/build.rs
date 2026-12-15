// SPDX-License-Identifier: GPL-3.0-or-later

use std::fs;
use std::path::Path;

fn main() {
    println!("cargo:rustc-check-cfg=cfg(has_external_atlases)");
    let lib = Path::new("../gource-render-webgl2/src/lib.rs");
    println!("cargo:rerun-if-changed={}", lib.display());
    if let Ok(src) = fs::read_to_string(lib)
        && src.contains("install_atlas")
    {
        println!("cargo:rustc-cfg=has_external_atlases");
    }
}
