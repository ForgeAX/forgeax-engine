//! Offline multi-backend (Vulkan SPIR-V 1.4, Metal MSL 2.4, DirectX HLSL SM 6.5) Naga WGSL validator.
//!
//! Reads a binary batch (`FXSB` v1) from stdin or `--manifest <file>`:
//!   magic:   4 bytes `b"FXSB"`
//!   version: u32 LE (`1`)
//!   count:   u32 LE
//!   entries[count]:
//!     name_len: u32 LE, name_utf8: [u8; name_len]
//!     wgsl_len: u32 LE, wgsl_utf8: [u8; wgsl_len]
//!
//! Validates every WGSL module once and lowers it to SPIR-V, MSL, and HLSL so cross-backend
//! shader regressions (Metal/DX12/Vulkan) are caught on CPU-only Ubuntu CI in ~1 second.

use naga::back::{hlsl, msl, pipeline_constants, spv};
use naga::front::wgsl;
use naga::valid::{Capabilities, ValidationFlags, Validator};
use std::io::Read;
use std::path::PathBuf;
use std::time::Instant;

const FXSB_MAGIC: &[u8; 4] = b"FXSB";
const FXSB_VERSION: u32 = 1;

struct ShaderCase {
    name: String,
    wgsl: String,
}

fn read_u32_le(bytes: &[u8], cursor: &mut usize) -> Result<u32, String> {
    if *cursor + 4 > bytes.len() {
        return Err("unexpected EOF reading u32 in FXSB manifest".to_owned());
    }
    let val = u32::from_le_bytes(bytes[*cursor..*cursor + 4].try_into().unwrap());
    *cursor += 4;
    Ok(val)
}

fn read_utf8(bytes: &[u8], cursor: &mut usize, len: usize) -> Result<String, String> {
    if *cursor + len > bytes.len() {
        return Err("unexpected EOF reading UTF-8 string in FXSB manifest".to_owned());
    }
    let s = std::str::from_utf8(&bytes[*cursor..*cursor + len])
        .map_err(|e| format!("invalid UTF-8 in FXSB manifest: {e}"))?
        .to_owned();
    *cursor += len;
    Ok(s)
}

fn parse_manifest(bytes: &[u8]) -> Result<Vec<ShaderCase>, String> {
    if bytes.len() < 12 || &bytes[0..4] != FXSB_MAGIC {
        return Err("invalid FXSB magic header".to_owned());
    }
    let mut cursor = 4usize;
    let ver = read_u32_le(bytes, &mut cursor)?;
    if ver != FXSB_VERSION {
        return Err(format!("unsupported FXSB version {ver}"));
    }
    let count = read_u32_le(bytes, &mut cursor)? as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let name_len = read_u32_le(bytes, &mut cursor)? as usize;
        let name = read_utf8(bytes, &mut cursor, name_len)?;
        let wgsl_len = read_u32_le(bytes, &mut cursor)? as usize;
        let wgsl = read_utf8(bytes, &mut cursor, wgsl_len)?;
        out.push(ShaderCase { name, wgsl });
    }
    Ok(out)
}

fn validate_shader_all_backends(item: &ShaderCase) -> Result<(usize, usize, usize), String> {
    let module = wgsl::parse_str(&item.wgsl).map_err(|e| {
        format!(
            "[{}] WGSL parse failed:\n{}",
            item.name,
            e.emit_to_string(&item.wgsl)
        )
    })?;
    let info = Validator::new(ValidationFlags::all(), Capabilities::all())
        .validate(&module)
        .map_err(|e| {
            format!(
                "[{}] Naga validation failed:\n{}",
                item.name,
                e.emit_to_string(&item.wgsl)
            )
        })?;

    let (module, info) = pipeline_constants::process_overrides(
        &module,
        &info,
        None,
        &naga::back::PipelineConstants::default(),
    )
    .map_err(|e| format!("[{}] pipeline override resolution failed: {e}", item.name))?;

    let spv_opts = spv::Options {
        lang_version: (1, 4),
        fake_missing_bindings: true,
        ..spv::Options::default()
    };
    let spv_words =
        spv::write_vec(module.as_ref(), info.as_ref(), &spv_opts, None).map_err(|e| {
            format!(
                "[{}] SPIR-V (Vulkan 1.3 / 1.4) lowering failed: {e}",
                item.name
            )
        })?;

    let msl_opts = msl::Options {
        lang_version: (2, 4),
        fake_missing_bindings: true,
        ..msl::Options::default()
    };
    let msl_pipe = msl::PipelineOptions::default();
    let (msl_src, _) = msl::write_string(module.as_ref(), info.as_ref(), &msl_opts, &msl_pipe)
        .map_err(|e| format!("[{}] MSL (Metal 2.4) lowering failed: {e}", item.name))?;

    let hlsl_opts = hlsl::Options {
        shader_model: hlsl::ShaderModel::V6_5,
        fake_missing_bindings: true,
        ..hlsl::Options::default()
    };
    let hlsl_pipe = hlsl::PipelineOptions::default();
    let mut hlsl_src = String::new();
    let mut writer = hlsl::Writer::new(&mut hlsl_src, &hlsl_opts, &hlsl_pipe);
    writer
        .write(module.as_ref(), info.as_ref(), None)
        .map_err(|e| format!("[{}] HLSL (DX12 SM 6.5) lowering failed: {e}", item.name))?;

    // Guard DXC-only failure that Naga does not reject: `atomicLoad` on a read-only storage buffer
    // lowers to `ByteAddressBuffer::InterlockedOr(...)`, which DXC rejects (only RWByteAddressBuffer
    // supports Interlocked* methods).
    for line in hlsl_src.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("ByteAddressBuffer ") {
            if let Some(var_name) = rest.split(|c: char| !c.is_alphanumeric() && c != '_').next() {
                if !var_name.is_empty() && hlsl_src.contains(&format!("{var_name}.Interlocked")) {
                    return Err(format!(
                        "[{}] HLSL DXC error: read-only ByteAddressBuffer `{var_name}` uses Interlocked* (do not call atomicLoad on var<storage, read>)",
                        item.name
                    ));
                }
            }
        }
    }

    Ok((spv_words.len() * 4, msl_src.len(), hlsl_src.len()))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut manifest_path: Option<PathBuf> = None;
    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--manifest" => {
                i += 1;
                manifest_path = Some(PathBuf::from(
                    args.get(i).expect("--manifest requires path"),
                ));
            }
            other => {
                eprintln!("[forgeax-shader-backend-check] unknown argument: {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }

    let bytes = if let Some(path) = manifest_path {
        std::fs::read(&path).unwrap_or_else(|e| {
            eprintln!(
                "[forgeax-shader-backend-check] failed to read {}: {e}",
                path.display()
            );
            std::process::exit(1);
        })
    } else {
        let mut buf = Vec::new();
        std::io::stdin().read_to_end(&mut buf).unwrap_or_else(|e| {
            eprintln!("[forgeax-shader-backend-check] failed to read stdin: {e}");
            std::process::exit(1);
        });
        buf
    };

    let t0 = Instant::now();
    let shaders = parse_manifest(&bytes).unwrap_or_else(|e| {
        eprintln!("[forgeax-shader-backend-check] {e}");
        std::process::exit(1);
    });

    let mut spv_total = 0usize;
    let mut msl_total = 0usize;
    let mut hlsl_total = 0usize;
    let mut failures: Vec<String> = Vec::new();

    for item in &shaders {
        match validate_shader_all_backends(item) {
            Ok((spv_b, msl_b, hlsl_b)) => {
                spv_total += spv_b;
                msl_total += msl_b;
                hlsl_total += hlsl_b;
            }
            Err(err) => failures.push(err),
        }
    }

    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    if !failures.is_empty() {
        for err in &failures {
            eprintln!("{err}");
        }
        eprintln!(
            "[forgeax-shader-backend-check] FAILED: {}/{} shaders failed cross-backend lowering ({:.1}ms)",
            failures.len(),
            shaders.len(),
            elapsed_ms
        );
        std::process::exit(1);
    }

    println!(
        "{{\"ok\":true,\"checkedShaders\":{},\"backends\":[\"spirv-1.4\",\"msl-2.4\",\"hlsl-sm6.5\"],\"spvBytes\":{},\"mslBytes\":{},\"hlslBytes\":{},\"elapsedMs\":{:.1}}}",
        shaders.len(),
        spv_total,
        msl_total,
        hlsl_total,
        elapsed_ms
    );
}
