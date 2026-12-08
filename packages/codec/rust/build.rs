use std::path::PathBuf;

fn main() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let vendor_basis = manifest_dir.join("..").join("vendor").join("basis");
    let transcoder_cpp = vendor_basis.join("transcoder").join("basisu_transcoder.cpp");
    let zstd_c = vendor_basis.join("zstd").join("zstddeclib.c");
    let ffi_cpp = manifest_dir.join("src").join("basis_ffi.cpp");

    assert!(
        transcoder_cpp.exists(),
        "Basis vendor source missing at {}. Run `node packages/codec/scripts/fetch-basis.mjs`.",
        transcoder_cpp.display()
    );
    assert!(
        zstd_c.exists(),
        "Zstd declib missing at {}.",
        zstd_c.display()
    );

    println!("cargo:rerun-if-changed={}", ffi_cpp.display());
    println!("cargo:rerun-if-changed={}", transcoder_cpp.display());
    println!("cargo:rerun-if-changed={}", zstd_c.display());

    // 1. Compile zstddeclib.c as pure C (KTX2 Zstandard supercompression).
    let mut c_build = cc::Build::new();
    c_build
        .file(&zstd_c)
        .opt_level(3)
        .warnings(false)
        .define("NDEBUG", "1")
        .define("BASISD_SUPPORT_KTX2_ZSTD", "1");
    c_build.compile("forgeax_basis_zstd");

    // 2. Compile slim Basis Universal transcoder + thin C ABI wrapper.
    // Compile defines mirror `packages/codec/scripts/build-wasm.mjs` TRANSCODER_DEFS.
    let mut cpp_build = cc::Build::new();
    cpp_build
        .cpp(true)
        .file(&transcoder_cpp)
        .file(&ffi_cpp)
        .include(vendor_basis.join("transcoder"))
        .include(vendor_basis.join("zstd"))
        .opt_level(3)
        .warnings(false)
        .define("NDEBUG", "1")
        .define("BASISD_SUPPORT_UASTC_HDR", "1")
        .define("BASISD_SUPPORT_UASTC", "1")
        .define("BASISD_SUPPORT_BC7", "1")
        .define("BASISD_SUPPORT_ATC", "0")
        .define("BASISD_SUPPORT_ASTC_HIGHER_OPAQUE_QUALITY", "0")
        .define("BASISD_SUPPORT_PVRTC1", "0")
        .define("BASISD_SUPPORT_PVRTC2", "0")
        .define("BASISD_SUPPORT_FXT1", "0")
        .define("BASISD_SUPPORT_ETC2_EAC_RG11", "0")
        .define("BASISU_SUPPORT_ENCODING", "0")
        .define("BASISD_SUPPORT_KTX2", "1")
        .define("BASISD_SUPPORT_KTX2_ZSTD", "1");

    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_env == "msvc" {
        cpp_build.flag("/std:c++17").flag("/EHsc");
    } else {
        cpp_build.flag("-std=c++17").flag("-fno-strict-aliasing");
    }

    cpp_build.compile("forgeax_basis_transcoder");
}
