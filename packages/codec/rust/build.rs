use std::path::PathBuf;

fn configure_cpp_flags(build: &mut cc::Build) {
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_env == "msvc" {
        build.flag("/std:c++17").flag("/EHsc");
    } else {
        build.flag("-std=c++17").flag("-fno-strict-aliasing");
    }
}

fn compile_meshopt(manifest_dir: &PathBuf) {
    let vendor_meshopt = manifest_dir.join("..").join("vendor").join("meshopt").join("src");
    let header = vendor_meshopt.join("meshoptimizer.h");
    println!("cargo:rerun-if-changed={}", header.display());
    if !header.exists() {
        return;
    }
    let ffi_cpp = manifest_dir.join("src").join("meshopt_ffi.cpp");
    let sources = [
        vendor_meshopt.join("vertexcodec.cpp"),
        vendor_meshopt.join("indexcodec.cpp"),
        vendor_meshopt.join("vertexfilter.cpp"),
        ffi_cpp,
    ];
    for s in &sources {
        println!("cargo:rerun-if-changed={}", s.display());
    }

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .include(&vendor_meshopt)
        .opt_level(3)
        .warnings(false)
        .define("NDEBUG", "1");
    for s in &sources {
        build.file(s);
    }
    configure_cpp_flags(&mut build);
    build.compile("forgeax_meshopt_decoder");
    println!("cargo:rustc-cfg=forgeax_has_meshopt");
}

fn compile_draco(manifest_dir: &PathBuf) {
    let vendor_draco_src = manifest_dir.join("..").join("vendor").join("draco").join("src");
    let decode_cc = vendor_draco_src.join("draco").join("compression").join("decode.cc");
    println!("cargo:rerun-if-changed={}", decode_cc.display());
    if !decode_cc.exists() {
        return;
    }
    let ffi_cpp = manifest_dir.join("src").join("draco_ffi.cpp");
    println!("cargo:rerun-if-changed={}", ffi_cpp.display());

    const DRACO_DECODER_FILES: &[&str] = &[
        "draco/attributes/attribute_octahedron_transform.cc",
        "draco/attributes/attribute_quantization_transform.cc",
        "draco/attributes/attribute_transform.cc",
        "draco/attributes/geometry_attribute.cc",
        "draco/attributes/point_attribute.cc",
        "draco/compression/attributes/attributes_decoder.cc",
        "draco/compression/attributes/kd_tree_attributes_decoder.cc",
        "draco/compression/attributes/sequential_attribute_decoder.cc",
        "draco/compression/attributes/sequential_attribute_decoders_controller.cc",
        "draco/compression/attributes/sequential_integer_attribute_decoder.cc",
        "draco/compression/attributes/sequential_normal_attribute_decoder.cc",
        "draco/compression/attributes/sequential_quantization_attribute_decoder.cc",
        "draco/compression/bit_coders/adaptive_rans_bit_decoder.cc",
        "draco/compression/bit_coders/direct_bit_decoder.cc",
        "draco/compression/bit_coders/rans_bit_decoder.cc",
        "draco/compression/bit_coders/symbol_bit_decoder.cc",
        "draco/compression/decode.cc",
        "draco/compression/draco_compression_options.cc",
        "draco/compression/entropy/shannon_entropy.cc",
        "draco/compression/entropy/symbol_decoding.cc",
        "draco/compression/mesh/mesh_decoder.cc",
        "draco/compression/mesh/mesh_edgebreaker_decoder.cc",
        "draco/compression/mesh/mesh_edgebreaker_decoder_impl.cc",
        "draco/compression/mesh/mesh_sequential_decoder.cc",
        "draco/compression/point_cloud/algorithms/dynamic_integer_points_kd_tree_decoder.cc",
        "draco/compression/point_cloud/algorithms/float_points_tree_decoder.cc",
        "draco/compression/point_cloud/algorithms/integer_points_kd_tree_decoder.cc",
        "draco/compression/point_cloud/point_cloud_decoder.cc",
        "draco/compression/point_cloud/point_cloud_kd_tree_decoder.cc",
        "draco/compression/point_cloud/point_cloud_sequential_decoder.cc",
        "draco/core/bit_utils.cc",
        "draco/core/bounding_box.cc",
        "draco/core/cycle_timer.cc",
        "draco/core/data_buffer.cc",
        "draco/core/decoder_buffer.cc",
        "draco/core/divide.cc",
        "draco/core/draco_types.cc",
        "draco/core/hash_utils.cc",
        "draco/core/options.cc",
        "draco/core/quantization_utils.cc",
        "draco/core/status.cc",
        "draco/mesh/corner_table.cc",
        "draco/mesh/mesh.cc",
        "draco/mesh/mesh_attribute_corner_table.cc",
        "draco/mesh/mesh_misc_functions.cc",
        "draco/metadata/geometry_metadata.cc",
        "draco/metadata/metadata.cc",
        "draco/metadata/metadata_decoder.cc",
        "draco/point_cloud/point_cloud.cc",
    ];

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .include(&vendor_draco_src)
        .opt_level(3)
        .warnings(false)
        .define("NDEBUG", "1")
        .file(&ffi_cpp);
    for rel in DRACO_DECODER_FILES {
        let p = vendor_draco_src.join(rel);
        assert!(p.exists(), "Draco source missing: {}", p.display());
        build.file(p);
    }
    configure_cpp_flags(&mut build);
    build.compile("forgeax_draco_decoder");
    println!("cargo:rustc-cfg=forgeax_has_draco");
}

fn main() {
    println!("cargo:rustc-check-cfg=cfg(forgeax_has_meshopt)");
    println!("cargo:rustc-check-cfg=cfg(forgeax_has_draco)");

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

    // 1. Compile zstddeclib.c as pure C (KTX2 Zstandard supercompression + general Zstd decode).
    let mut c_build = cc::Build::new();
    c_build
        .file(&zstd_c)
        .opt_level(3)
        .warnings(false)
        .define("NDEBUG", "1")
        .define("BASISD_SUPPORT_KTX2_ZSTD", "1");
    c_build.compile("forgeax_basis_zstd");

    // 2. Compile slim Basis Universal transcoder + thin C ABI wrapper.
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
    configure_cpp_flags(&mut cpp_build);
    cpp_build.compile("forgeax_basis_transcoder");

    // 3. Compile Meshoptimizer C++ decoder when vendored (`fetch-meshopt.mjs`).
    compile_meshopt(&manifest_dir);

    // 4. Compile Google Draco 1.5.7 C++ decoder when vendored (`fetch-draco.mjs`).
    compile_draco(&manifest_dir);
}
