use std::env;
use std::fs;
use std::path::PathBuf;

fn generate_naga_sources() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let render_wasm_src = manifest_dir.join("../../render-wasm/src");
    let naga_rs = render_wasm_src.join("naga.rs");
    let compose_rs = render_wasm_src.join("compose.rs");
    let canonical_rs = render_wasm_src.join("naga_entry_canonical.rs");
    let reads_rs = render_wasm_src.join("naga_entry_reads.rs");

    for p in [&naga_rs, &compose_rs, &canonical_rs, &reads_rs] {
        println!("cargo:rerun-if-changed={}", p.display());
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let canonical_lit = format!("{:?}", canonical_rs.to_string_lossy());
    let reads_lit = format!("{:?}", reads_rs.to_string_lossy());

    let mut naga_src = fs::read_to_string(&naga_rs).expect("read render-wasm/src/naga.rs");
    naga_src = naga_src
        .replace("use wasm_bindgen::prelude::*;", "use super::wasm_shim::*;")
        .replace("#[wasm_bindgen]\n", "")
        .replace("#[wasm_bindgen]\r\n", "")
        .replace("#[path = \"naga_entry_canonical.rs\"]", &format!("#[path = {canonical_lit}]"))
        .replace("#[path = \"naga_entry_reads.rs\"]", &format!("#[path = {reads_lit}]"));
    fs::write(out_dir.join("naga_shared.rs"), naga_src).expect("write naga_shared.rs");

    let mut compose_src = fs::read_to_string(&compose_rs).expect("read render-wasm/src/compose.rs");
    if let Some(test_idx) = compose_src.find("\n#[cfg(test)]") {
        compose_src.truncate(test_idx);
    }
    compose_src = compose_src
        .replace("use wasm_bindgen::prelude::*;", "use super::wasm_shim::*;")
        .replace("#[wasm_bindgen]\n", "")
        .replace("#[wasm_bindgen]\r\n", "")
        .replace("crate::naga::", "super::naga::");
    fs::write(out_dir.join("compose_shared.rs"), compose_src).expect("write compose_shared.rs");
}

fn main() {
    if env::var("CARGO_FEATURE_RENDER").is_ok() {
        generate_naga_sources();
    }
    #[cfg(feature = "napi-binding")]
    {
        let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
        if target_os != "android" && target_os != "ios" {
            napi_build::setup();
        }
    }
}
