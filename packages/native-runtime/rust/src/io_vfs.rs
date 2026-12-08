//! Unified Virtual File System (VFS) & System I/O for ForgeAX Layer 1.
//!
//! - Read-only game assets: resolves from Android `AAssetManager` (zero-unpack APK direct reads)
//!   when registered via `forgeax_vfs_set_android_asset_manager`, falling back to mounted asset root.
//! - Writable app data: safe path-confined reads, atomic writes (`tmp` + `rename`), deletion, and listing.
//! - Pure-Rust gzip compress/decompress (`flate2`) for `DecompressionStream("gzip")` / `CompressionStream`.

use parking_lot::RwLock;
use std::ffi::c_void;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(feature = "io")]
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
#[cfg(feature = "io")]
use std::io::{Read, Write};

static ANDROID_ASSET_MANAGER: AtomicUsize = AtomicUsize::new(0);

#[derive(Default)]
struct VfsRoots {
    asset_root: Option<PathBuf>,
    data_root: Option<PathBuf>,
}

static VFS_ROOTS: RwLock<VfsRoots> = RwLock::new(VfsRoots {
    asset_root: None,
    data_root: None,
});

/// Register the Android `AAssetManager*` obtained via `AAssetManager_fromJava` so read-only
/// APK assets can be read directly without first-launch extraction to disk.
#[no_mangle]
pub extern "C" fn forgeax_vfs_set_android_asset_manager(asset_manager: *mut c_void) {
    ANDROID_ASSET_MANAGER.store(asset_manager as usize, Ordering::Release);
}

#[cfg(target_os = "android")]
mod android_assets {
    use std::ffi::{c_char, c_int, c_void, CString};

    const AASSET_MODE_BUFFER: c_int = 3;

    #[link(name = "android")]
    extern "C" {
        fn AAssetManager_open(
            mgr: *mut c_void,
            filename: *const c_char,
            mode: c_int,
        ) -> *mut c_void;
        fn AAsset_getLength64(asset: *mut c_void) -> i64;
        fn AAsset_read(asset: *mut c_void, buf: *mut c_void, count: usize) -> c_int;
        fn AAsset_close(asset: *mut c_void);
    }

    pub fn try_read(mgr: *mut c_void, rel_path: &str) -> Result<Option<Vec<u8>>, String> {
        if mgr.is_null() {
            return Ok(None);
        }
        let c_path = CString::new(rel_path).map_err(|_| "invalid NUL byte in asset path".to_owned())?;
        let asset = unsafe { AAssetManager_open(mgr, c_path.as_ptr(), AASSET_MODE_BUFFER) };
        if asset.is_null() {
            return Ok(None);
        }
        let len = unsafe { AAsset_getLength64(asset) };
        if len < 0 {
            unsafe { AAsset_close(asset) };
            return Err(format!("AAsset_getLength64 failed for {rel_path}"));
        }
        let mut out = vec![0_u8; len as usize];
        let mut offset = 0_usize;
        while offset < out.len() {
            let n = unsafe {
                AAsset_read(
                    asset,
                    out[offset..].as_mut_ptr() as *mut c_void,
                    out.len() - offset,
                )
            };
            if n <= 0 {
                break;
            }
            offset += n as usize;
        }
        unsafe { AAsset_close(asset) };
        out.truncate(offset);
        Ok(Some(out))
    }

    pub fn exists(mgr: *mut c_void, rel_path: &str) -> bool {
        if mgr.is_null() {
            return false;
        }
        let Ok(c_path) = CString::new(rel_path) else {
            return false;
        };
        let asset = unsafe { AAssetManager_open(mgr, c_path.as_ptr(), AASSET_MODE_BUFFER) };
        if asset.is_null() {
            return false;
        }
        unsafe { AAsset_close(asset) };
        true
    }
}

fn sanitize_rel_path(rel_path: &str) -> Result<PathBuf, String> {
    let trimmed = rel_path.trim_start_matches('/');
    let mut clean = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path traversal rejected: {rel_path}"));
            }
        }
    }
    Ok(clean)
}

pub fn mount_asset_root(path: &str) -> Result<(), String> {
    let p = PathBuf::from(path);
    VFS_ROOTS.write().asset_root = Some(p);
    Ok(())
}

pub fn mount_data_root(path: &str) -> Result<(), String> {
    let p = PathBuf::from(path);
    fs::create_dir_all(&p).map_err(|e| format!("failed to create data root {path}: {e}"))?;
    VFS_ROOTS.write().data_root = Some(p);
    Ok(())
}

pub fn read_asset(rel_path: &str) -> Result<Vec<u8>, String> {
    let clean = sanitize_rel_path(rel_path)?;
    let clean_str = clean.to_string_lossy();

    #[cfg(target_os = "android")]
    {
        let mgr = ANDROID_ASSET_MANAGER.load(Ordering::Acquire) as *mut c_void;
        if let Some(bytes) = android_assets::try_read(mgr, &clean_str)? {
            return Ok(bytes);
        }
    }

    let root = VFS_ROOTS
        .read()
        .asset_root
        .clone()
        .ok_or_else(|| format!("asset root not mounted when reading {clean_str}"))?;
    let full = root.join(&clean);
    fs::read(&full).map_err(|e| format!("read_asset({clean_str}) failed: {e}"))
}

pub fn asset_exists(rel_path: &str) -> Result<bool, String> {
    let clean = sanitize_rel_path(rel_path)?;

    #[cfg(target_os = "android")]
    {
        let clean_str = clean.to_string_lossy();
        let mgr = ANDROID_ASSET_MANAGER.load(Ordering::Acquire) as *mut c_void;
        if android_assets::exists(mgr, &clean_str) {
            return Ok(true);
        }
    }

    let Some(root) = VFS_ROOTS.read().asset_root.clone() else {
        return Ok(false);
    };
    Ok(root.join(&clean).is_file())
}

/// Resolves a VFS asset path to a readable local filesystem path (for streaming decoders such as
/// native video). On Android `AAssetManager`, materializes the asset once into a cache file under
/// `data_root` when not already backed by a direct `asset_root` file.
pub fn resolve_asset_file(rel_path: &str) -> Result<Option<PathBuf>, String> {
    let clean = sanitize_rel_path(rel_path)?;
    if let Some(root) = VFS_ROOTS.read().asset_root.clone() {
        let full = root.join(&clean);
        if full.is_file() {
            return Ok(Some(full));
        }
    }

    #[cfg(target_os = "android")]
    {
        let clean_str = clean.to_string_lossy();
        let mgr = ANDROID_ASSET_MANAGER.load(Ordering::Acquire) as *mut c_void;
        if let Some(bytes) = android_assets::try_read(mgr, &clean_str)? {
            let cache_rel = PathBuf::from(".vfs_media_cache").join(&clean);
            let cache_path = resolve_data_path(&cache_rel.to_string_lossy())?;
            let needs_write = match fs::metadata(&cache_path) {
                Ok(meta) => meta.len() != bytes.len() as u64,
                Err(_) => true,
            };
            if needs_write {
                if let Some(parent) = cache_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("create_dir_all for media cache failed: {e}"))?;
                }
                fs::write(&cache_path, &bytes)
                    .map_err(|e| format!("write media cache for {clean_str} failed: {e}"))?;
            }
            return Ok(Some(cache_path));
        }
    }

    Ok(None)
}

fn resolve_data_path(rel_path: &str) -> Result<PathBuf, String> {
    let clean = sanitize_rel_path(rel_path)?;
    let root = VFS_ROOTS
        .read()
        .data_root
        .clone()
        .ok_or_else(|| "data root not mounted".to_owned())?;
    Ok(root.join(clean))
}

pub fn read_data(rel_path: &str) -> Result<Vec<u8>, String> {
    let full = resolve_data_path(rel_path)?;
    fs::read(&full).map_err(|e| format!("read_data({rel_path}) failed: {e}"))
}

pub fn write_data_atomic(rel_path: &str, bytes: &[u8]) -> Result<(), String> {
    let full = resolve_data_path(rel_path)?;
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create_dir_all for {rel_path} failed: {e}"))?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        full.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("data"),
        std::process::id()
    );
    let tmp_path = full.with_file_name(tmp_name);
    fs::write(&tmp_path, bytes).map_err(|e| format!("write tmp for {rel_path} failed: {e}"))?;
    fs::rename(&tmp_path, &full).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("atomic rename for {rel_path} failed: {e}")
    })
}

pub fn delete_data(rel_path: &str) -> Result<bool, String> {
    let full = resolve_data_path(rel_path)?;
    if !full.exists() {
        return Ok(false);
    }
    if full.is_dir() {
        fs::remove_dir_all(&full).map_err(|e| format!("delete_data dir({rel_path}) failed: {e}"))?;
    } else {
        fs::remove_file(&full).map_err(|e| format!("delete_data({rel_path}) failed: {e}"))?;
    }
    Ok(true)
}

pub fn list_data_json(rel_dir: &str) -> Result<String, String> {
    let full = resolve_data_path(rel_dir)?;
    if !full.exists() {
        return Ok("[]".to_owned());
    }
    let mut entries = Vec::new();
    let rd = fs::read_dir(&full).map_err(|e| format!("list_data({rel_dir}) failed: {e}"))?;
    for item in rd {
        let entry = item.map_err(|e| format!("read_dir entry failed: {e}"))?;
        if let Some(name) = entry.file_name().to_str() {
            if !name.starts_with('.') {
                entries.push(name.to_owned());
            }
        }
    }
    entries.sort();
    serde_json::to_string(&entries).map_err(|e| format!("serialize dir list failed: {e}"))
}

#[cfg(feature = "io")]
pub fn gzip_compress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(bytes)
        .map_err(|e| format!("gzip_compress write failed: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("gzip_compress finish failed: {e}"))
}

#[cfg(feature = "io")]
pub fn gzip_decompress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoder = GzDecoder::new(bytes);
    let mut out = Vec::new();
    decoder
        .read_to_end(&mut out)
        .map_err(|e| format!("gzip_decompress failed: {e}"))?;
    Ok(out)
}

#[cfg(not(feature = "io"))]
pub fn gzip_compress(_bytes: &[u8]) -> Result<Vec<u8>, String> {
    Err("io feature disabled".to_owned())
}

#[cfg(not(feature = "io"))]
pub fn gzip_decompress(_bytes: &[u8]) -> Result<Vec<u8>, String> {
    Err("io feature disabled".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vfs_atomic_write_read_list_delete_and_gzip_roundtrip() {
        let base = std::env::temp_dir().join(format!("forgeax_vfs_test_{}", std::process::id()));
        let asset_dir = base.join("assets");
        let data_dir = base.join("data");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&asset_dir).unwrap();
        fs::write(asset_dir.join("hello.txt"), b"forgeax-asset").unwrap();

        mount_asset_root(asset_dir.to_str().unwrap()).unwrap();
        mount_data_root(data_dir.to_str().unwrap()).unwrap();

        assert!(asset_exists("hello.txt").unwrap());
        assert_eq!(read_asset("hello.txt").unwrap(), b"forgeax-asset");
        assert!(read_asset("../escape").is_err());

        write_data_atomic("saves/slot1.bin", b"save-payload").unwrap();
        assert_eq!(read_data("saves/slot1.bin").unwrap(), b"save-payload");
        assert_eq!(list_data_json("saves").unwrap(), "[\"slot1.bin\"]");
        assert!(delete_data("saves/slot1.bin").unwrap());
        assert!(!delete_data("saves/slot1.bin").unwrap());

        let gz = gzip_compress(b"hello gzip world hello gzip world").unwrap();
        let raw = gzip_decompress(&gz).unwrap();
        assert_eq!(raw, b"hello gzip world hello gzip world");

        let _ = fs::remove_dir_all(&base);
    }
}
