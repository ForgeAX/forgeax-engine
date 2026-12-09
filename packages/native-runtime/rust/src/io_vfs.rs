//! Unified Virtual File System (VFS) & System I/O for ForgeAX Layer 1.
//!
//! - Read-only game assets: resolves from Android `AAssetManager` (zero-unpack APK direct reads)
//!   when registered via `forgeax_vfs_set_android_asset_manager`, falling back to mounted asset root.
//! - Writable app data: safe path-confined reads, atomic writes (`tmp` + `rename`), deletion, and listing.
//! - Pure-Rust gzip compress/decompress (`flate2`) for `DecompressionStream("gzip")` / `CompressionStream`.

use crate::abi_types::{
    clear_last_error, set_last_error, ForgeaxByteSlice, ForgeaxOwnedBytes, FORGEAX_ERR, FORGEAX_OK,
};
use parking_lot::RwLock;
use std::ffi::c_void;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(feature = "io")]
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
#[cfg(feature = "io")]
use std::io::Write;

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
        fn AAsset_seek64(asset: *mut c_void, offset: i64, whence: c_int) -> i64;
        fn AAsset_read(asset: *mut c_void, buf: *mut c_void, count: usize) -> c_int;
        fn AAsset_close(asset: *mut c_void);
    }

    const SEEK_SET: c_int = 0;

    pub fn try_read_range(
        mgr: *mut c_void,
        rel_path: &str,
        range: Option<super::VfsByteRange>,
    ) -> Result<Option<super::VfsAssetReadResult>, String> {
        if mgr.is_null() {
            return Ok(None);
        }
        let c_path =
            CString::new(rel_path).map_err(|_| "invalid NUL byte in asset path".to_owned())?;
        let asset = unsafe { AAssetManager_open(mgr, c_path.as_ptr(), AASSET_MODE_BUFFER) };
        if asset.is_null() {
            return Ok(None);
        }
        let len = unsafe { AAsset_getLength64(asset) };
        if len < 0 {
            unsafe { AAsset_close(asset) };
            return Err(format!("AAsset_getLength64 failed for {rel_path}"));
        }
        let total_len = len as u64;
        let Some(range) = range else {
            let mut out = vec![0_u8; total_len as usize];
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
            let actual_len = out.len() as u64;
            return Ok(Some(super::VfsAssetReadResult {
                status: 200,
                total_len: actual_len,
                range_start: 0,
                range_end: actual_len.saturating_sub(1),
                bytes: out,
            }));
        };

        let Some((start, end)) = super::resolve_byte_range(total_len, range) else {
            unsafe { AAsset_close(asset) };
            return Ok(Some(super::VfsAssetReadResult {
                status: 416,
                total_len,
                range_start: 0,
                range_end: 0,
                bytes: Vec::new(),
            }));
        };
        if start > 0 {
            let seeked = unsafe { AAsset_seek64(asset, start as i64, SEEK_SET) };
            if seeked < 0 {
                unsafe { AAsset_close(asset) };
                return Err(format!("AAsset_seek64 failed for {rel_path}"));
            }
        }
        let want = (end - start + 1) as usize;
        let mut out = vec![0_u8; want];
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
        let actual_end = if out.is_empty() {
            start
        } else {
            start + (out.len() as u64) - 1
        };
        Ok(Some(super::VfsAssetReadResult {
            status: 206,
            total_len,
            range_start: start,
            range_end: actual_end,
            bytes: out,
        }))
    }

    pub fn try_read(mgr: *mut c_void, rel_path: &str) -> Result<Option<Vec<u8>>, String> {
        if mgr.is_null() {
            return Ok(None);
        }
        let c_path =
            CString::new(rel_path).map_err(|_| "invalid NUL byte in asset path".to_owned())?;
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

/// Inclusive RFC 9110 byte range request:
/// - `start >= 0`: explicit start byte offset; `end < 0` means open-ended to EOF, else inclusive end.
/// - `start < 0`: suffix-byte-range requesting the last `(-start)` bytes of the file (`end` ignored).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VfsByteRange {
    pub start: i64,
    pub end: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct VfsAssetReadResult {
    pub status: u32,
    pub total_len: u64,
    pub range_start: u64,
    pub range_end: u64,
    pub bytes: Vec<u8>,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ForgeaxVfsReadMeta {
    pub status: u32,
    pub reserved: u32,
    pub total_len: u64,
    pub range_start: u64,
    pub range_end: u64,
}

/// Resolves an RFC 9110 single byte range against `total_len`, returning `Some((start, end))`
/// inclusive bounds or `None` when the range is unsatisfiable (`416`).
pub fn resolve_byte_range(total_len: u64, range: VfsByteRange) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let last = total_len - 1;
    if range.start < 0 {
        let suffix = range.start.unsigned_abs();
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, last));
    }
    let start = range.start as u64;
    if start > last {
        return None;
    }
    let end = if range.end < 0 {
        last
    } else {
        let req_end = range.end as u64;
        if req_end < start {
            return None;
        }
        req_end.min(last)
    };
    Some((start, end))
}

fn read_file_with_range(
    path: &Path,
    range: Option<VfsByteRange>,
) -> Result<Option<VfsAssetReadResult>, String> {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Ok(None),
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    if !meta.is_file() {
        return Ok(None);
    }
    let total_len = meta.len();
    let Some(range) = range else {
        let mut bytes = Vec::with_capacity(total_len as usize);
        file.read_to_end(&mut bytes)
            .map_err(|e| format!("read_asset({}) failed: {e}", path.display()))?;
        let actual_len = bytes.len() as u64;
        return Ok(Some(VfsAssetReadResult {
            status: 200,
            total_len: actual_len,
            range_start: 0,
            range_end: actual_len.saturating_sub(1),
            bytes,
        }));
    };

    let Some((start, end)) = resolve_byte_range(total_len, range) else {
        return Ok(Some(VfsAssetReadResult {
            status: 416,
            total_len,
            range_start: 0,
            range_end: 0,
            bytes: Vec::new(),
        }));
    };
    if start > 0 {
        file.seek(SeekFrom::Start(start))
            .map_err(|e| format!("seek asset({}) failed: {e}", path.display()))?;
    }
    let want = (end - start + 1) as usize;
    let mut bytes = Vec::with_capacity(want);
    file.take(want as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read_asset_range({}) failed: {e}", path.display()))?;
    let actual_end = if bytes.is_empty() {
        start
    } else {
        start + (bytes.len() as u64) - 1
    };
    Ok(Some(VfsAssetReadResult {
        status: 206,
        total_len,
        range_start: start,
        range_end: actual_end,
        bytes,
    }))
}

/// Resolves the first existing asset candidate in priority order and reads either the full file
/// (`status = 200`) or only the requested byte range (`status = 206` / `416`), returning
/// `status = 404` when no candidate exists.
pub fn read_asset_candidates(
    candidates: &[&str],
    range: Option<VfsByteRange>,
) -> Result<VfsAssetReadResult, String> {
    let root = VFS_ROOTS.read().asset_root.clone();
    #[cfg(target_os = "android")]
    let mgr = ANDROID_ASSET_MANAGER.load(Ordering::Acquire) as *mut c_void;

    for raw in candidates {
        if raw.is_empty() {
            continue;
        }
        let Ok(clean) = sanitize_rel_path(raw) else {
            continue;
        };
        if clean.as_os_str().is_empty() {
            continue;
        }
        #[cfg(target_os = "android")]
        {
            let clean_str = clean.to_string_lossy();
            if let Some(hit) = android_assets::try_read_range(mgr, &clean_str, range)? {
                return Ok(hit);
            }
        }
        if let Some(ref asset_root) = root {
            let full = asset_root.join(&clean);
            if let Some(hit) = read_file_with_range(&full, range)? {
                return Ok(hit);
            }
        }
    }

    Ok(VfsAssetReadResult {
        status: 404,
        total_len: 0,
        range_start: 0,
        range_end: 0,
        bytes: Vec::new(),
    })
}

/// Companion C-ABI entrypoint used by V8 Host's background I/O thread pool to perform
/// non-blocking multi-candidate VFS reads with native byte-range seeking.
#[no_mangle]
pub unsafe extern "C" fn forgeax_io_read_asset_candidates(
    candidates_ptr: *const ForgeaxByteSlice,
    candidates_len: usize,
    has_range: u8,
    range_start: i64,
    range_end: i64,
    out_meta: *mut ForgeaxVfsReadMeta,
    out_bytes: *mut ForgeaxOwnedBytes,
) -> i32 {
    clear_last_error();
    if out_meta.is_null() || out_bytes.is_null() {
        set_last_error("forgeax_io_read_asset_candidates: null out pointer".to_owned());
        return FORGEAX_ERR;
    }
    let mut owned_strings: Vec<String> = Vec::with_capacity(candidates_len);
    if !candidates_ptr.is_null() && candidates_len > 0 {
        let slices = unsafe { std::slice::from_raw_parts(candidates_ptr, candidates_len) };
        for s in slices {
            match unsafe { s.as_str() } {
                Ok(text) => owned_strings.push(text.to_owned()),
                Err(err) => {
                    set_last_error(err);
                    return FORGEAX_ERR;
                }
            }
        }
    }
    let refs: Vec<&str> = owned_strings.iter().map(String::as_str).collect();
    let range = if has_range != 0 {
        Some(VfsByteRange {
            start: range_start,
            end: range_end,
        })
    } else {
        None
    };
    match read_asset_candidates(&refs, range) {
        Ok(res) => {
            unsafe {
                *out_meta = ForgeaxVfsReadMeta {
                    status: res.status,
                    reserved: 0,
                    total_len: res.total_len,
                    range_start: res.range_start,
                    range_end: res.range_end,
                };
                *out_bytes = ForgeaxOwnedBytes::from_vec(res.bytes);
            }
            FORGEAX_OK
        }
        Err(err) => {
            set_last_error(err);
            FORGEAX_ERR
        }
    }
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
        full.file_name().and_then(|n| n.to_str()).unwrap_or("data"),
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
        fs::remove_dir_all(&full)
            .map_err(|e| format!("delete_data dir({rel_path}) failed: {e}"))?;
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
    use std::sync::Mutex;

    // Both unit tests mount process-global VFS roots; serialize them so parallel `cargo test` runs never race.
    static TEST_VFS_ROOT_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn vfs_atomic_write_read_list_delete_and_gzip_roundtrip() {
        let _guard = TEST_VFS_ROOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

    #[test]
    fn vfs_candidates_and_byte_range_semantics() {
        let _guard = TEST_VFS_ROOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let base =
            std::env::temp_dir().join(format!("forgeax_vfs_range_test_{}", std::process::id()));
        let asset_dir = base.join("root");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(asset_dir.join("bundle")).unwrap();
        let payload: Vec<u8> = (0..1024u32).map(|i| (i % 251) as u8).collect();
        fs::write(asset_dir.join("bundle/sample.ktx2"), &payload).unwrap();
        fs::write(asset_dir.join("empty.bin"), b"").unwrap();

        mount_asset_root(asset_dir.to_str().unwrap()).unwrap();

        // Full read falls through missing first candidate to bundle/sample.ktx2
        let full = read_asset_candidates(&["sample.ktx2", "bundle/sample.ktx2"], None).unwrap();
        assert_eq!(full.status, 200);
        assert_eq!(full.total_len, 1024);
        assert_eq!(full.range_start, 0);
        assert_eq!(full.range_end, 1023);
        assert_eq!(full.bytes, payload);

        // Prefix byte range (KTX2 mip probe style)
        let prefix = read_asset_candidates(
            &["../escape", "sample.ktx2", "bundle/sample.ktx2"],
            Some(VfsByteRange { start: 0, end: 127 }),
        )
        .unwrap();
        assert_eq!(prefix.status, 206);
        assert_eq!(prefix.total_len, 1024);
        assert_eq!(prefix.range_start, 0);
        assert_eq!(prefix.range_end, 127);
        assert_eq!(prefix.bytes, &payload[0..128]);

        // Mid-file range & clamp past EOF
        let mid = read_asset_candidates(
            &["bundle/sample.ktx2"],
            Some(VfsByteRange {
                start: 900,
                end: 5000,
            }),
        )
        .unwrap();
        assert_eq!(mid.status, 206);
        assert_eq!(mid.range_start, 900);
        assert_eq!(mid.range_end, 1023);
        assert_eq!(mid.bytes, &payload[900..1024]);

        // Open-ended range (bytes=1000-)
        let open = read_asset_candidates(
            &["bundle/sample.ktx2"],
            Some(VfsByteRange {
                start: 1000,
                end: -1,
            }),
        )
        .unwrap();
        assert_eq!(open.status, 206);
        assert_eq!(open.range_start, 1000);
        assert_eq!(open.range_end, 1023);
        assert_eq!(open.bytes, &payload[1000..1024]);

        // Suffix range (bytes=-16)
        let suffix = read_asset_candidates(
            &["bundle/sample.ktx2"],
            Some(VfsByteRange {
                start: -16,
                end: -1,
            }),
        )
        .unwrap();
        assert_eq!(suffix.status, 206);
        assert_eq!(suffix.range_start, 1008);
        assert_eq!(suffix.range_end, 1023);
        assert_eq!(suffix.bytes, &payload[1008..1024]);

        // Out-of-bounds range -> 416
        let oob = read_asset_candidates(
            &["bundle/sample.ktx2"],
            Some(VfsByteRange {
                start: 1024,
                end: 2048,
            }),
        )
        .unwrap();
        assert_eq!(oob.status, 416);
        assert_eq!(oob.total_len, 1024);
        assert!(oob.bytes.is_empty());

        // Range on empty file -> 416
        let empty_r =
            read_asset_candidates(&["empty.bin"], Some(VfsByteRange { start: 0, end: 10 }))
                .unwrap();
        assert_eq!(empty_r.status, 416);
        assert_eq!(empty_r.total_len, 0);

        // Missing file -> 404
        let miss = read_asset_candidates(&["missing.bin", "bundle/missing.bin"], None).unwrap();
        assert_eq!(miss.status, 404);
        assert!(miss.bytes.is_empty());

        // C-ABI roundtrip
        let c_str = "bundle/sample.ktx2";
        let c_slice = ForgeaxByteSlice {
            ptr: c_str.as_ptr(),
            len: c_str.len(),
        };
        let mut meta = ForgeaxVfsReadMeta::default();
        let mut out = ForgeaxOwnedBytes::empty();
        let rc = unsafe {
            forgeax_io_read_asset_candidates(&c_slice, 1, 1, 10, 29, &mut meta, &mut out)
        };
        assert_eq!(rc, FORGEAX_OK);
        assert_eq!(meta.status, 206);
        assert_eq!(meta.total_len, 1024);
        assert_eq!(meta.range_start, 10);
        assert_eq!(meta.range_end, 29);
        assert_eq!(out.len, 20);
        let got = unsafe { std::slice::from_raw_parts(out.ptr, out.len) };
        assert_eq!(got, &payload[10..30]);
        unsafe { crate::abi_types::forgeax_native_bytes_release(out.release_ctx) };

        let _ = fs::remove_dir_all(&base);
    }
}
