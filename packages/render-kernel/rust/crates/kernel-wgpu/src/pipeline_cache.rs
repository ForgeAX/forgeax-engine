//! Persistent disk `wgpu::PipelineCache` for Vulkan drivers (Android, Linux, Windows).
//! Eliminates multi-second cold-start shader/PSO compilation stalls across launches by
//! persisting driver-validated binary pipeline cache blobs atomically into the host cache dir.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_PIPELINE_CACHE_FILE_BYTES: u64 = 64 * 1024 * 1024;
const FLUSH_PIPELINE_THRESHOLD: u32 = 8;
const FLUSH_MIN_INTERVAL: Duration = Duration::from_secs(2);

static PIPELINE_CACHE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Sets (or clears) the process-wide directory used to persist GPU pipeline caches.
/// On Android this is wired directly from `context.cacheDir` via `forgeax_mobile_set_probe_cache_dir`.
pub fn set_pipeline_cache_dir(dir: Option<PathBuf>) {
    let mut guard = PIPELINE_CACHE_DIR.lock().unwrap_or_else(|e| e.into_inner());
    *guard = dir.filter(|p| !p.as_os_str().is_empty());
}

/// The pipeline cache directory the host configured, if any.
pub fn resolve_pipeline_cache_dir() -> Option<PathBuf> {
    PIPELINE_CACHE_DIR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn write_cache_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if bytes.is_empty() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let pid = std::process::id();
    let tmp_name = format!(
        "{}.{pid}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("vk_pipeline_cache")
    );
    let tmp_path = path.with_file_name(tmp_name);
    if let Err(err) = std::fs::write(&tmp_path, bytes) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

fn read_cache_file(path: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(path).ok()?;
    if meta.len() == 0 || meta.len() > MAX_PIPELINE_CACHE_FILE_BYTES {
        return None;
    }
    std::fs::read(path).ok().filter(|b| !b.is_empty())
}

pub(crate) struct PersistentPipelineCache {
    cache: wgpu::PipelineCache,
    path: PathBuf,
    dirty_compiles: u32,
    last_flush: Instant,
    write_in_flight: Arc<AtomicBool>,
    loaded_bytes: usize,
}

impl PersistentPipelineCache {
    /// Loads (or initializes) a driver-backed `wgpu::PipelineCache` when the device enabled
    /// `wgpu::Features::PIPELINE_CACHE`, `wgpu::util::pipeline_cache_key` supports the backend
    /// (currently Vulkan), and a writable cache directory is configured.
    pub(crate) fn load(adapter: &wgpu::Adapter, device: &wgpu::Device) -> Option<Self> {
        if !device.features().contains(wgpu::Features::PIPELINE_CACHE) {
            return None;
        }
        let info = adapter.get_info();
        let key = wgpu::util::pipeline_cache_key(&info)?;
        let dir = resolve_pipeline_cache_dir()?;
        let path = dir.join(format!("{key}.bin"));
        let initial_bytes = read_cache_file(&path);
        let loaded_bytes = initial_bytes.as_ref().map_or(0, Vec::len);
        // SAFETY: `fallback: true` instructs wgpu and the Vulkan driver to validate header/UUID
        // compatibility and fall back cleanly to an empty cache on corruption or driver update.
        let cache = unsafe {
            device.create_pipeline_cache(&wgpu::PipelineCacheDescriptor {
                label: Some("forgeax.vk-pipeline-cache"),
                data: initial_bytes.as_deref(),
                fallback: true,
            })
        };
        if loaded_bytes > 0 {
            crate::platform_log::log_info(
                "ForgeaxWgpu",
                &format!(
                    "[kernel-wgpu] loaded persistent pipeline cache {} ({} KiB)",
                    path.display(),
                    loaded_bytes / 1024
                ),
            );
        }
        Some(Self {
            cache,
            path,
            dirty_compiles: 0,
            last_flush: Instant::now(),
            write_in_flight: Arc::new(AtomicBool::new(false)),
            loaded_bytes,
        })
    }

    #[inline]
    pub(crate) fn cache(&self) -> &wgpu::PipelineCache {
        &self.cache
    }

    #[inline]
    pub(crate) fn note_pipeline_compiled(&mut self) {
        self.dirty_compiles = self.dirty_compiles.saturating_add(1);
    }

    #[allow(dead_code)]
    pub(crate) fn loaded_bytes(&self) -> usize {
        self.loaded_bytes
    }

    /// Opportunistically flushes newly compiled pipelines on a background thread without
    /// stalling the render thread.
    pub(crate) fn maybe_flush_async(&mut self) {
        if self.dirty_compiles == 0 {
            return;
        }
        if self.dirty_compiles < FLUSH_PIPELINE_THRESHOLD
            && self.last_flush.elapsed() < FLUSH_MIN_INTERVAL
        {
            return;
        }
        self.flush_to_disk(true);
    }

    /// Persists the current driver pipeline cache blob atomically to disk.
    pub(crate) fn flush_to_disk(&mut self, async_write: bool) {
        if self.dirty_compiles == 0 {
            return;
        }
        if async_write {
            if self.write_in_flight.swap(true, Ordering::AcqRel) {
                return;
            }
        }
        let Some(bytes) = self.cache.get_data() else {
            if async_write {
                self.write_in_flight.store(false, Ordering::Release);
            }
            return;
        };
        if bytes.is_empty() {
            if async_write {
                self.write_in_flight.store(false, Ordering::Release);
            }
            return;
        }
        self.dirty_compiles = 0;
        self.last_flush = Instant::now();
        let path = self.path.clone();
        if async_write {
            let flag = Arc::clone(&self.write_in_flight);
            let spawn_res = std::thread::Builder::new()
                .name("forgeax-pso-cache-save".to_owned())
                .spawn(move || {
                    if let Err(err) = write_cache_atomic(&path, &bytes) {
                        crate::platform_log::log_warn(
                            "ForgeaxWgpu",
                            &format!(
                                "[kernel-wgpu] pipeline cache write failed ({}): {err}",
                                path.display()
                            ),
                        );
                    }
                    flag.store(false, Ordering::Release);
                });
            if spawn_res.is_err() {
                self.write_in_flight.store(false, Ordering::Release);
            }
        } else if let Err(err) = write_cache_atomic(&path, &bytes) {
            crate::platform_log::log_warn(
                "ForgeaxWgpu",
                &format!(
                    "[kernel-wgpu] pipeline cache flush failed ({}): {err}",
                    path.display()
                ),
            );
        }
    }
}

impl Drop for PersistentPipelineCache {
    fn drop(&mut self) {
        self.flush_to_disk(false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_cache_write_and_read_roundtrip_and_bounds() {
        let dir = std::env::temp_dir().join(format!(
            "forgeax-pso-cache-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("wgpu_pipeline_cache_vulkan_1_2.bin");

        assert!(read_cache_file(&path).is_none());
        let payload = vec![0xA5u8; 4096];
        write_cache_atomic(&path, &payload).expect("atomic write");
        assert_eq!(read_cache_file(&path).as_deref(), Some(payload.as_slice()));

        // Overwrite atomically with updated bytes; no leftover .tmp files.
        let payload2 = vec![0x5Au8; 8192];
        write_cache_atomic(&path, &payload2).expect("atomic overwrite");
        assert_eq!(read_cache_file(&path).as_deref(), Some(payload2.as_slice()));
        let entries: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["wgpu_pipeline_cache_vulkan_1_2.bin"]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pipeline_cache_dir_setter_roundtrip() {
        let prev = resolve_pipeline_cache_dir();
        let custom = std::env::temp_dir().join("forgeax-pso-dir-check");
        set_pipeline_cache_dir(Some(custom.clone()));
        assert_eq!(resolve_pipeline_cache_dir().as_deref(), Some(custom.as_path()));
        set_pipeline_cache_dir(prev);
    }
}
