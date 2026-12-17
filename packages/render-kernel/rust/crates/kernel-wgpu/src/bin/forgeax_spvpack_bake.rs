//! Offline cross-platform AOT Vulkan SPIR-V 1.3 shader pack baker (`FSPK` v1 `.spvpack`).
//!
//! Uses the exact `SpirvTargetProfile::vulkan_portable_v1_3()`, `SpirvCacheKey`,
//! `compile_wgsl_to_separate_spirv()`, `SpirvPackBuilder`, and `SpirvPackArchive` used by
//! `forgeax-render-kernel-wgpu` at runtime so pre-baked archives achieve 100% cold-start hits
//! across Android Vulkan (Adreno/Mali) and Linux Vulkan GPUs with zero Naga CPU translation.
//!
//! Usage:
//!   forgeax-spvpack-bake --manifest <shaders.fspm> --out <shaders.spvpack> [--jobs N]
//!   forgeax-spvpack-bake --wgsl <file.wgsl>:<vs_entry>[:<fs_entry>] --out <shaders.spvpack>
//!   forgeax-spvpack-bake --verify <shaders.spvpack>
//!
//! Binary manifest format (`FSPM` v1, produced by `bake-aot-shader-library.mjs`):
//!   magic:   4 bytes `b"FSPM"`
//!   version: u32 LE (`1`)
//!   count:   u32 LE
//!   entries[count]:
//!     vs_len:   u32 LE, vs_utf8: [u8; vs_len]
//!     fs_len:   u32 LE, fs_utf8: [u8; fs_len] (0 => vertex-only)
//!     wgsl_len: u32 LE, wgsl_utf8: [u8; wgsl_len]

use forgeax_render_kernel_wgpu::{
    compile_wgsl_to_separate_spirv, CachedSpirvPair, SpirvCacheKey, SpirvPackArchive,
    SpirvPackBuilder, SpirvTargetProfile,
};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const FSPM_MAGIC: &[u8; 4] = b"FSPM";
const FSPM_VERSION: u32 = 1;

struct ShaderInput {
    key: SpirvCacheKey,
    vs_entry: String,
    fs_entry: Option<String>,
    wgsl: String,
}

fn read_u32_le(bytes: &[u8], cursor: &mut usize) -> Result<u32, String> {
    if *cursor + 4 > bytes.len() {
        return Err("unexpected EOF in FSPM manifest".to_owned());
    }
    let v = u32::from_le_bytes(bytes[*cursor..*cursor + 4].try_into().unwrap());
    *cursor += 4;
    Ok(v)
}

fn read_utf8(bytes: &[u8], cursor: &mut usize, len: usize) -> Result<String, String> {
    if *cursor + len > bytes.len() {
        return Err("unexpected EOF reading string in FSPM manifest".to_owned());
    }
    let s = std::str::from_utf8(&bytes[*cursor..*cursor + len])
        .map_err(|e| format!("invalid UTF-8 in FSPM manifest: {e}"))?
        .to_owned();
    *cursor += len;
    Ok(s)
}

fn load_fspm_manifest(
    path: &Path,
    profile: SpirvTargetProfile,
    dedup: &mut BTreeMap<SpirvCacheKey, ShaderInput>,
) -> Result<usize, String> {
    let bytes = std::fs::read(path)
        .map_err(|e| format!("failed to read manifest {}: {e}", path.display()))?;
    if bytes.len() < 12 || &bytes[0..4] != FSPM_MAGIC {
        return Err(format!("invalid FSPM magic in {}", path.display()));
    }
    let mut cursor = 4usize;
    let ver = read_u32_le(&bytes, &mut cursor)?;
    if ver != FSPM_VERSION {
        return Err(format!("unsupported FSPM version {ver} in {}", path.display()));
    }
    let count = read_u32_le(&bytes, &mut cursor)? as usize;
    for _ in 0..count {
        let vs_len = read_u32_le(&bytes, &mut cursor)? as usize;
        let vs_entry = read_utf8(&bytes, &mut cursor, vs_len)?;
        let fs_len = read_u32_le(&bytes, &mut cursor)? as usize;
        let fs_entry = if fs_len == 0 {
            None
        } else {
            Some(read_utf8(&bytes, &mut cursor, fs_len)?)
        };
        let wgsl_len = read_u32_le(&bytes, &mut cursor)? as usize;
        let wgsl = read_utf8(&bytes, &mut cursor, wgsl_len)?;
        let key = SpirvCacheKey::compute_for_profile(profile, &wgsl, &vs_entry, fs_entry.as_deref());
        dedup.entry(key).or_insert(ShaderInput {
            key,
            vs_entry,
            fs_entry,
            wgsl,
        });
    }
    Ok(count)
}

fn load_wgsl_spec(
    spec: &str,
    profile: SpirvTargetProfile,
    dedup: &mut BTreeMap<SpirvCacheKey, ShaderInput>,
) -> Result<(), String> {
    // Format: <path>:<vs_entry>[:<fs_entry>] (split from right so Windows drive letters survive).
    let parts: Vec<&str> = spec.rsplitn(3, ':').collect();
    let (file_path, vs_entry, fs_entry) = match parts.as_slice() {
        [fs, vs, path] => (
            *path,
            (*vs).to_owned(),
            if fs.is_empty() { None } else { Some((*fs).to_owned()) },
        ),
        [vs, path] => (*path, (*vs).to_owned(), None),
        _ => return Err(format!("invalid --wgsl spec '{spec}', expected <file>:<vs>[:<fs>]")),
    };
    let wgsl = std::fs::read_to_string(file_path)
        .map_err(|e| format!("failed to read WGSL file {file_path}: {e}"))?;
    let key = SpirvCacheKey::compute_for_profile(profile, &wgsl, &vs_entry, fs_entry.as_deref());
    dedup.entry(key).or_insert(ShaderInput {
        key,
        vs_entry,
        fs_entry,
        wgsl,
    });
    Ok(())
}

fn verify_pack(path: &Path, profile: SpirvTargetProfile) -> Result<(), String> {
    let raw = std::fs::read(path)
        .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let byte_len = raw.len();
    let archive = SpirvPackArchive::from_bytes(Arc::from(raw), profile, 0)
        .map_err(|e| format!("spvpack verification failed for {}: {e:?}", path.display()))?;
    let h = archive.header();
    println!(
        "{{\"ok\":true,\"verified\":\"{}\",\"schemaVersion\":{},\"spvVersion\":\"{}.{}\",\"optionsFlags\":{},\"requiredCapabilities\":{},\"profileFingerprint\":\"0x{:016x}\",\"entryCount\":{},\"bytes\":{}}}",
        path.display().to_string().replace('\\', "\\\\").replace('"', "\\\""),
        h.profile.schema_version,
        h.profile.spv_major,
        h.profile.spv_minor,
        h.profile.options_flags,
        h.profile.required_capabilities,
        h.profile_fingerprint,
        h.entry_count,
        byte_len,
    );
    Ok(())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("create_dir_all {} failed: {e}", parent.display()))?;
    }
    let tmp = path.with_extension(format!("spvpack.{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("write {} failed: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("rename {} -> {} failed: {e}", tmp.display(), path.display())
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let profile = SpirvTargetProfile::vulkan_portable_v1_3();

    let mut manifests: Vec<PathBuf> = Vec::new();
    let mut wgsl_specs: Vec<String> = Vec::new();
    let mut out_path: Option<PathBuf> = None;
    let mut verify_path: Option<PathBuf> = None;
    let mut jobs: usize = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--manifest" => {
                i += 1;
                manifests.push(PathBuf::from(args.get(i).expect("--manifest requires path")));
            }
            "--wgsl" => {
                i += 1;
                wgsl_specs.push(args.get(i).expect("--wgsl requires spec").clone());
            }
            "--out" => {
                i += 1;
                out_path = Some(PathBuf::from(args.get(i).expect("--out requires path")));
            }
            "--verify" => {
                i += 1;
                verify_path = Some(PathBuf::from(args.get(i).expect("--verify requires path")));
            }
            "--jobs" => {
                i += 1;
                jobs = args
                    .get(i)
                    .expect("--jobs requires integer")
                    .parse::<usize>()
                    .expect("invalid --jobs value")
                    .max(1);
            }
            other => {
                eprintln!("[forgeax-spvpack-bake] unknown argument: {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }

    if let Some(vp) = verify_path {
        if let Err(err) = verify_pack(&vp, profile) {
            eprintln!("[forgeax-spvpack-bake] ERROR: {err}");
            std::process::exit(1);
        }
        return;
    }

    let Some(out_path) = out_path else {
        eprintln!("Usage: forgeax-spvpack-bake (--manifest <fspm> | --wgsl <file>:<vs>[:<fs>])... --out <shaders.spvpack> [--jobs N]");
        std::process::exit(2);
    };

    let t0 = std::time::Instant::now();
    let mut dedup: BTreeMap<SpirvCacheKey, ShaderInput> = BTreeMap::new();
    let mut raw_inputs = 0usize;
    for m in &manifests {
        match load_fspm_manifest(m, profile, &mut dedup) {
            Ok(n) => raw_inputs += n,
            Err(err) => {
                eprintln!("[forgeax-spvpack-bake] ERROR: {err}");
                std::process::exit(1);
            }
        }
    }
    for spec in &wgsl_specs {
        if let Err(err) = load_wgsl_spec(spec, profile, &mut dedup) {
            eprintln!("[forgeax-spvpack-bake] ERROR: {err}");
            std::process::exit(1);
        }
        raw_inputs += 1;
    }

    let work: Vec<ShaderInput> = dedup.into_values().collect();
    let unique_count = work.len();
    let cursor = AtomicUsize::new(0);
    let baked: Mutex<Vec<(SpirvCacheKey, CachedSpirvPair)>> = Mutex::new(Vec::with_capacity(unique_count));
    let skipped = AtomicUsize::new(0);
    let errors: Mutex<Vec<String>> = Mutex::new(Vec::new());

    let worker_count = jobs.min(unique_count.max(1));
    std::thread::scope(|scope| {
        for _ in 0..worker_count {
            scope.spawn(|| loop {
                let idx = cursor.fetch_add(1, Ordering::Relaxed);
                if idx >= work.len() {
                    break;
                }
                let item = &work[idx];
                match compile_wgsl_to_separate_spirv(
                    &item.wgsl,
                    &item.vs_entry,
                    item.fs_entry.as_deref(),
                    profile,
                ) {
                    Ok(Some(pair)) => {
                        baked.lock().unwrap().push((item.key, pair));
                    }
                    Ok(None) => {
                        skipped.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(err) => {
                        let first_line = err.lines().next().unwrap_or("naga error");
                        errors.lock().unwrap().push(format!(
                            "key={:016x}{:016x} vs={} fs={:?}: {}",
                            item.key.lo, item.key.hi, item.vs_entry, item.fs_entry, first_line
                        ));
                    }
                }
            });
        }
    });

    let baked_list = baked.into_inner().unwrap();
    let error_list = errors.into_inner().unwrap();
    let baked_count = baked_list.len();
    let skipped_count = skipped.load(Ordering::Relaxed);

    let mut builder = SpirvPackBuilder::new(profile);
    for (key, pair) in baked_list {
        builder.insert_keyed(key, pair);
    }
    let pack_bytes = match builder.finish() {
        Ok(b) => b,
        Err(err) => {
            eprintln!("[forgeax-spvpack-bake] SpirvPackBuilder::finish failed: {err:?}");
            std::process::exit(1);
        }
    };
    // Self-verify roundtrip before committing output bytes to disk.
    if let Err(err) = SpirvPackArchive::from_bytes(Arc::from(pack_bytes.clone()), profile, 0) {
        eprintln!("[forgeax-spvpack-bake] self-verification failed: {err:?}");
        std::process::exit(1);
    }
    if let Err(err) = write_atomic(&out_path, &pack_bytes) {
        eprintln!("[forgeax-spvpack-bake] ERROR: {err}");
        std::process::exit(1);
    }
    for err in error_list.iter().take(10) {
        eprintln!("[forgeax-spvpack-bake] WARN skipped shader: {err}");
    }
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    println!(
        "{{\"ok\":true,\"out\":\"{}\",\"profileFingerprint\":\"0x{:016x}\",\"rawInputs\":{},\"uniqueShaders\":{},\"bakedEntries\":{},\"skippedFallback\":{},\"compileErrors\":{},\"outputBytes\":{},\"elapsedMs\":{:.1}}}",
        out_path.display().to_string().replace('\\', "\\\\").replace('"', "\\\""),
        profile.fingerprint(),
        raw_inputs,
        unique_count,
        baked_count,
        skipped_count,
        error_list.len(),
        pack_bytes.len(),
        elapsed_ms,
    );
}
