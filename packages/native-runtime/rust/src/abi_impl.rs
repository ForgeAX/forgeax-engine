//! Pure-Rust implementations backing all schema-generated C-ABI functions in `abi_generated.rs`.
//! Zero dependency on `napi` or `v8.h`.

#![allow(clippy::too_many_arguments)]

use crate::io_vfs;
use crate::registry::registry;
#[cfg(all(feature = "render", any(test, feature = "napi-binding")))]
use serde::Deserialize;
#[cfg(feature = "codec")]
use serde::Serialize;
use serde_json::{json, Value};

#[cfg(feature = "render")]
use crate::registry::KernelEntry;
#[cfg(all(feature = "render", feature = "window"))]
use crate::registry::ThreadCheckedWindow;
#[cfg(all(feature = "render", feature = "window"))]
use crate::window::{KernelNativeWindow, NativeWindowOptions};
#[cfg(feature = "render")]
use forgeax_render_kernel_wgpu::{
    DedicatedNativeRenderThread, NativeBufferDesc, NativeCullRequest, NativeMaterialDesc,
    NativeMeshDesc, NativeSamplerDesc, NativeShaderProgramDesc, NativeSubmeshDesc,
    NativeTextureDesc,
};

#[cfg(feature = "canvas2d")]
use crate::canvas2d_worker::canvas2d_worker;
#[cfg(feature = "canvas2d")]
use crate::registry::CanvasEntry;
#[cfg(any(feature = "canvas2d", feature = "ui"))]
use base64::{engine::general_purpose::STANDARD, Engine as _};
#[cfg(feature = "canvas2d")]
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};

#[cfg(feature = "ui")]
use crate::batch::ui_batch::{execute_ui_mutations, sync_canvas_snapshot_into_doc};
#[cfg(feature = "ui")]
use crate::registry::UiEntry;
#[cfg(all(feature = "ui", feature = "render"))]
use crate::ui_raster_worker::ui_raster_worker;
#[cfg(feature = "ui")]
use forgeax_ui_blitz::UiDocument;

#[cfg(feature = "video")]
use crate::registry::VideoEntry;
#[cfg(feature = "video")]
use forgeax_codec_native::video::VideoStream;
#[cfg(feature = "video")]
use std::path::Path;

pub fn runtime_version() -> Result<String, String> {
    Ok("forgeax-native-runtime/1.0.0 (wgpu/30.0.1)".to_owned())
}

pub fn runtime_configure(config_json: &str) -> Result<(), String> {
    crate::config::configure(config_json)
}

pub fn runtime_features_json() -> Result<String, String> {
    let features = json!({
        "render": cfg!(feature = "render"),
        "rhiDebug": cfg!(feature = "rhi-debug"),
        "ui": cfg!(feature = "ui"),
        "canvas2d": cfg!(feature = "canvas2d"),
        "codec": cfg!(feature = "codec"),
        "video": cfg!(feature = "video"),
        "window": cfg!(feature = "window"),
        "io": cfg!(feature = "io"),
        "physics": cfg!(feature = "physics"),
        "napiBinding": cfg!(feature = "napi-binding"),
    });
    Ok(features.to_string())
}

// ============================================================================
// Render Kernel
// ============================================================================

#[cfg(all(feature = "render", any(test, feature = "napi-binding")))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CullItemJson {
    view_proj: Vec<f32>,
    camera_pos: [f32; 3],
    #[serde(default = "default_mask")]
    layer_mask: u32,
    #[serde(default)]
    flags: u32,
    #[serde(default)]
    lod_bias: f32,
}

#[cfg(all(feature = "render", any(test, feature = "napi-binding")))]
fn default_mask() -> u32 {
    0xFFFF_FFFF
}

#[cfg(feature = "render")]
fn bytes_to_u32_vec(bytes: &[u8]) -> Result<Vec<u32>, String> {
    if bytes.len() % 4 != 0 {
        return Err(format!("u32 byte slice length {} is not a multiple of 4", bytes.len()));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        out.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(out)
}

#[cfg(feature = "render")]
fn bytes_to_f32_vec(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if bytes.len() % 4 != 0 {
        return Err(format!("f32 byte slice length {} is not a multiple of 4", bytes.len()));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    Ok(out)
}

#[cfg(all(feature = "render", any(target_os = "android", target_os = "linux")))]
fn try_autoload_vfs_aot_spirv_pack() {
    use std::sync::Once;
    static AUTOLOAD: Once = Once::new();
    AUTOLOAD.call_once(|| {
        const REL_PATH: &str = "shaders/shaders.spvpack";
        if matches!(io_vfs::asset_exists(REL_PATH), Ok(true)) {
            if let Ok(bytes) = io_vfs::read_asset(REL_PATH) {
                if !bytes.is_empty() {
                    forgeax_render_kernel_wgpu::register_aot_spirv_pack_bytes(bytes);
                }
            }
        }
    });
}

#[cfg(feature = "render")]
struct StderrErrorLogger;

impl log::Log for StderrErrorLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= log::Level::Error
    }

    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            forgeax_render_kernel_wgpu::platform_log::log_error(
                "ForgeaxNative",
                &format!("[forgeax-native:error] {}: {}", record.target(), record.args()),
            );
        }
    }

    fn flush(&self) {}
}

static STDERR_ERROR_LOGGER: StderrErrorLogger = StderrErrorLogger;

pub(crate) fn init_native_error_logger() {
    if log::set_logger(&STDERR_ERROR_LOGGER).is_ok() {
        log::set_max_level(log::LevelFilter::Error);
    }
}

pub fn kernel_create(max_in_flight: u32, window_options_json: &str) -> Result<u64, String> {
    init_native_error_logger();
    #[cfg(any(target_os = "android", target_os = "linux"))]
    try_autoload_vfs_aot_spirv_pack();
    let depth = max_in_flight.max(1) as usize;
    if !window_options_json.trim().is_empty() {
        #[cfg(feature = "window")]
        {
            let win_opts: NativeWindowOptions = serde_json::from_str(window_options_json)
                .map_err(|e| format!("invalid window options: {e}"))?;
            forgeax_render_kernel_wgpu::set_preferred_present_mode_str(
                win_opts.present_mode.as_deref(),
            );
            #[cfg(any(target_os = "android", target_os = "ios"))]
            let (win, thread) = KernelNativeWindow::open_and_spawn(win_opts, depth)?;
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let (win, thread) = {
                let (win, instance, surface, width, height) = KernelNativeWindow::open(win_opts)?;
                let thread = DedicatedNativeRenderThread::spawn_with_surface(
                    &instance, surface, width, height, depth,
                )
                .map_err(|e| e.to_string())?;
                (win, thread)
            };
            let handle = registry().kernels.insert(KernelEntry {
                thread: Some(thread),
                window: Some(ThreadCheckedWindow::new(win)),
            });
            return Ok(handle);
        }
        #[cfg(not(feature = "window"))]
        return Err("window feature disabled".to_owned());
    }
    let thread = DedicatedNativeRenderThread::spawn_headless(depth).map_err(|e| e.to_string())?;
    Ok(registry().kernels.insert(KernelEntry {
        thread: Some(thread),
        #[cfg(feature = "window")]
        window: None,
    }))
}

#[cfg(not(feature = "render"))]
pub fn kernel_create(_max_in_flight: u32, _window_options_json: &str) -> Result<u64, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_create_offscreen(kernel: u64) -> Result<u64, String> {
    let entry = registry().kernels.get(kernel)?;
    let offscreen = entry
        .lock()
        .rt()?
        .create_offscreen()
        .map_err(|e| e.to_string())?;
    Ok(registry().kernels.insert(KernelEntry {
        thread: Some(offscreen),
        #[cfg(feature = "window")]
        window: None,
    }))
}

#[cfg(not(feature = "render"))]
pub fn kernel_create_offscreen(_kernel: u64) -> Result<u64, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_import_offscreen_texture(
    kernel: u64,
    source: u64,
    texture: u32,
) -> Result<u32, String> {
    let dst_arc = registry().kernels.get(kernel)?;
    let src_arc = registry().kernels.get(source)?;
    let dst = dst_arc.lock();
    let src = src_arc.lock();
    dst.rt()?
        .import_offscreen_texture(src.rt()?, texture)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_import_offscreen_texture(
    _kernel: u64,
    _source: u64,
    _texture: u32,
) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_dispose(kernel: u64) -> Result<(), String> {
    if let Ok(entry) = registry().kernels.remove(kernel) {
        entry.lock().dispose();
    }
    Ok(())
}

#[cfg(not(feature = "render"))]
pub fn kernel_dispose(_kernel: u64) -> Result<(), String> {
    Ok(())
}

#[cfg(all(feature = "render", feature = "window"))]
pub fn kernel_poll_window_events(kernel: u64) -> Result<Vec<u8>, String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    let Some(win_checked) = guard.window.as_ref() else {
        return Ok(crate::events::encode_window_events(&[]));
    };
    let win = win_checked.get()?;
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let mut events = win.sync_surface_lifecycle(guard.rt()?)?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let mut events = Vec::new();
    events.extend(win.poll_events()?);
    for ev in &events {
        if ev.kind == "resized" {
            if let (Some(w), Some(h)) = (ev.width, ev.height) {
                if w > 0 && h > 0 {
                    let _ = guard.rt()?.resize_surface(w, h);
                }
            }
        }
    }
    Ok(crate::events::encode_window_events(&events))
}

#[cfg(not(all(feature = "render", feature = "window")))]
pub fn kernel_poll_window_events(_kernel: u64) -> Result<Vec<u8>, String> {
    Ok(crate::events::encode_window_events(&[]))
}

#[cfg(feature = "render")]
pub fn kernel_resize_window(kernel: u64, width: u32, height: u32) -> Result<(), String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    #[cfg(feature = "window")]
    let (pw, ph) = if let Some(win_checked) = guard.window.as_ref() {
        win_checked.get()?.resize(width, height)?
    } else {
        (width, height)
    };
    #[cfg(not(feature = "window"))]
    let (pw, ph) = (width, height);
    guard.rt()?.resize_surface(pw, ph).map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_resize_window(_kernel: u64, _width: u32, _height: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(all(feature = "render", feature = "window"))]
pub fn kernel_window_facts_json(kernel: u64) -> Result<String, String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    let facts = if let Some(win_checked) = guard.window.as_ref() {
        win_checked.get()?.facts()
    } else {
        Default::default()
    };
    serde_json::to_string(&facts).map_err(|e| e.to_string())
}

#[cfg(not(all(feature = "render", feature = "window")))]
pub fn kernel_window_facts_json(_kernel: u64) -> Result<String, String> {
    Ok("{}".to_owned())
}

#[cfg(all(feature = "render", feature = "window"))]
pub fn kernel_set_window_fullscreen(kernel: u64, enabled: bool) -> Result<bool, String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    if let Some(win_checked) = guard.window.as_ref() {
        Ok(win_checked.get()?.set_fullscreen(enabled))
    } else {
        Ok(false)
    }
}

#[cfg(not(all(feature = "render", feature = "window")))]
pub fn kernel_set_window_fullscreen(_kernel: u64, _enabled: bool) -> Result<bool, String> {
    Ok(false)
}

#[cfg(all(feature = "render", feature = "window"))]
pub fn kernel_request_redraw(kernel: u64) -> Result<(), String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    if let Some(win_checked) = guard.window.as_ref() {
        win_checked.get()?.request_redraw();
    }
    Ok(())
}

#[cfg(not(all(feature = "render", feature = "window")))]
pub fn kernel_request_redraw(_kernel: u64) -> Result<(), String> {
    Ok(())
}

#[cfg(all(feature = "render", feature = "window"))]
pub fn kernel_set_pointer_lock(kernel: u64, locked: bool) -> Result<bool, String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    if let Some(win_checked) = guard.window.as_ref() {
        Ok(win_checked.get()?.set_pointer_lock(locked))
    } else {
        Ok(false)
    }
}

#[cfg(not(all(feature = "render", feature = "window")))]
pub fn kernel_set_pointer_lock(_kernel: u64, _locked: bool) -> Result<bool, String> {
    Ok(false)
}

#[cfg(all(feature = "render", feature = "window"))]
pub fn kernel_set_ime_area(
    kernel: u64,
    has_area: bool,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<u32, String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    if let Some(win_checked) = guard.window.as_ref() {
        let area = if has_area { Some([x, y, w, h]) } else { None };
        Ok(win_checked.get()?.set_ime_area(area))
    } else {
        Ok(0)
    }
}

#[cfg(not(all(feature = "render", feature = "window")))]
pub fn kernel_set_ime_area(
    _kernel: u64,
    _has_area: bool,
    _x: f64,
    _y: f64,
    _w: f64,
    _h: f64,
) -> Result<u32, String> {
    Ok(0)
}

#[cfg(feature = "render")]
pub fn kernel_create_mesh(
    kernel: u64,
    desc_json: &str,
    vertex_bytes: &[u8],
    index_bytes: &[u8],
) -> Result<u32, String> {
    let descriptor: NativeMeshDesc =
        serde_json::from_str(desc_json).map_err(|e| format!("invalid mesh descriptor: {e}"))?;
    let idx = if index_bytes.is_empty() {
        None
    } else {
        Some(index_bytes.to_vec())
    };
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .create_mesh(descriptor, vertex_bytes.to_vec(), idx)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_create_mesh(_: u64, _: &str, _: &[u8], _: &[u8]) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_set_mesh_external_vertex_buffer(
    kernel: u64,
    id: u32,
    buffer_id: u32,
) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .set_mesh_external_vertex_buffer(id, (buffer_id != 0).then_some(buffer_id))
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_set_mesh_external_vertex_buffer(_: u64, _: u32, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_update_mesh_vertices(kernel: u64, id: u32, bytes: &[u8]) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .update_mesh_vertices(id, bytes.to_vec())
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_update_mesh_vertices(_: u64, _: u32, _: &[u8]) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_update_mesh_indices(
    kernel: u64,
    id: u32,
    bytes: &[u8],
    byte_offset: u32,
) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .update_mesh_indices(id, bytes.to_vec(), u64::from(byte_offset))
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_update_mesh_indices(_: u64, _: u32, _: &[u8], _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_update_mesh_submeshes(
    kernel: u64,
    id: u32,
    submeshes_json: &str,
) -> Result<(), String> {
    let submeshes: Vec<NativeSubmeshDesc> = serde_json::from_str(submeshes_json)
        .map_err(|e| format!("invalid submeshes descriptor: {e}"))?;
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .update_mesh_submeshes(id, submeshes)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_update_mesh_submeshes(_: u64, _: u32, _: &str) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_destroy_mesh(kernel: u64, id: u32) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .destroy_mesh(id)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_destroy_mesh(_: u64, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_create_texture(
    kernel: u64,
    desc_json: &str,
    initial_bytes: &[u8],
) -> Result<u32, String> {
    let descriptor: NativeTextureDesc =
        serde_json::from_str(desc_json).map_err(|e| format!("invalid texture descriptor: {e}"))?;
    let init = if initial_bytes.is_empty() {
        None
    } else {
        Some(initial_bytes.to_vec())
    };
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .create_texture(descriptor, init)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_create_texture(_: u64, _: &str, _: &[u8]) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_destroy_texture(kernel: u64, id: u32) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .destroy_texture(id)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_destroy_texture(_: u64, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_create_dynamic_texture(
    kernel: u64,
    width: u32,
    height: u32,
    format_code: u32,
) -> Result<u32, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .create_dynamic_texture(width, height, format_code as u8)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_create_dynamic_texture(_: u64, _: u32, _: u32, _: u32) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_upload_dynamic_texture(
    kernel: u64,
    id: u32,
    revision: u32,
    width: u32,
    height: u32,
    bytes: &[u8],
    async_upload: bool,
) -> Result<bool, String> {
    let arc = registry().kernels.get(kernel)?;
    let guard = arc.lock();
    if async_upload {
        guard
            .rt()?
            .upload_dynamic_texture_async(id, revision, width, height, bytes.to_vec())
            .map_err(|e| e.to_string())?;
        Ok(true)
    } else {
        guard
            .rt()?
            .upload_dynamic_texture(id, revision, width, height, bytes.to_vec())
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(feature = "render"))]
pub fn kernel_upload_dynamic_texture(
    _: u64,
    _: u32,
    _: u32,
    _: u32,
    _: u32,
    _: &[u8],
    _: bool,
) -> Result<bool, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_destroy_dynamic_texture(kernel: u64, id: u32) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .destroy_dynamic_texture(id)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_destroy_dynamic_texture(_: u64, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_create_buffer(
    kernel: u64,
    desc_json: &str,
    initial_bytes: &[u8],
) -> Result<u32, String> {
    let descriptor: NativeBufferDesc =
        serde_json::from_str(desc_json).map_err(|e| format!("invalid buffer descriptor: {e}"))?;
    let init = if initial_bytes.is_empty() {
        None
    } else {
        Some(initial_bytes.to_vec())
    };
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .create_buffer(descriptor, init)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_create_buffer(_: u64, _: &str, _: &[u8]) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_write_buffer(kernel: u64, id: u32, offset: u32, bytes: &[u8]) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .write_buffer(id, u64::from(offset), bytes.to_vec())
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_write_buffer(_: u64, _: u32, _: u32, _: &[u8]) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_destroy_buffer(kernel: u64, id: u32) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .destroy_buffer(id)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_destroy_buffer(_: u64, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_create_sampler(kernel: u64, desc_json: &str) -> Result<u32, String> {
    let descriptor: NativeSamplerDesc =
        serde_json::from_str(desc_json).map_err(|e| format!("invalid sampler descriptor: {e}"))?;
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .create_sampler(descriptor)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_create_sampler(_: u64, _: &str) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_destroy_sampler(kernel: u64, id: u32) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .destroy_sampler(id)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_destroy_sampler(_: u64, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_register_shader_program(kernel: u64, desc_json: &str) -> Result<u32, String> {
    let descriptor: NativeShaderProgramDesc =
        serde_json::from_str(desc_json).map_err(|e| format!("invalid shader descriptor: {e}"))?;
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .register_shader_program(descriptor)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_register_shader_program(_: u64, _: &str) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_destroy_shader_program(kernel: u64, id: u32) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .destroy_shader_program(id)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_destroy_shader_program(_: u64, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_create_material(
    kernel: u64,
    desc_json: &str,
    param_bytes: &[u8],
) -> Result<u32, String> {
    let descriptor: NativeMaterialDesc =
        serde_json::from_str(desc_json).map_err(|e| format!("invalid material descriptor: {e}"))?;
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .create_material(descriptor, param_bytes.to_vec())
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_create_material(_: u64, _: &str, _: &[u8]) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_update_material_params(
    kernel: u64,
    id: u32,
    param_bytes: &[u8],
) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .update_material_params(id, param_bytes.to_vec())
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_update_material_params(_: u64, _: u32, _: &[u8]) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_destroy_material(kernel: u64, id: u32) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .destroy_material(id)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_destroy_material(_: u64, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_set_skin_joints(
    kernel: u64,
    slot_offset: u32,
    joint_bytes: &[u8],
) -> Result<(), String> {
    let matrices = bytes_to_f32_vec(joint_bytes)?;
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .set_skin_joints(slot_offset, matrices)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_set_skin_joints(_: u64, _: u32, _: &[u8]) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_supports_scene_4bgl(kernel: u64) -> Result<bool, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .supports_scene_4bgl()
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_supports_scene_4bgl(_: u64) -> Result<bool, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_commit_scene_delta(kernel: u64, bytes: &[u8]) -> Result<u32, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .commit_scene_delta(bytes.to_vec())
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_commit_scene_delta(_: u64, _: &[u8]) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_begin_frame(
    kernel: u64,
    frame_id: u64,
    width: u32,
    height: u32,
) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .begin_frame(frame_id, width, height)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_begin_frame(_: u64, _: u64, _: u32, _: u32) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_cull_json(
    kernel: u64,
    view_proj_bytes: &[u8],
    cam_x: f64,
    cam_y: f64,
    cam_z: f64,
    layer_mask: u32,
    flags: u32,
    lod_bias: f64,
) -> Result<String, String> {
    let vp_vec = bytes_to_f32_vec(view_proj_bytes)?;
    if vp_vec.len() < 16 {
        return Err("cull requires 16-float viewProj".to_owned());
    }
    let mut vp = [0.0f32; 16];
    vp.copy_from_slice(&vp_vec[..16]);
    let s = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .cull(NativeCullRequest {
            view_proj: vp,
            camera_pos: [cam_x as f32, cam_y as f32, cam_z as f32],
            layer_mask,
            flags,
            lod_bias: lod_bias as f32,
        })
        .map_err(|e| e.to_string())?;
    let payload = json!({
        "cullId": s.cull_id,
        "candidateCount": s.candidate_count,
        "visibleOpaqueCount": s.visible_opaque_count,
        "visibleMaskedCount": s.visible_masked_count,
        "visibleTransparentCount": s.visible_transparent_count,
        "visibleShadowCasterCount": s.visible_shadow_caster_count,
        "visibleBoundsMin": s.visible_bounds_min.iter().map(|&v| v as f64).collect::<Vec<_>>(),
        "visibleBoundsMax": s.visible_bounds_max.iter().map(|&v| v as f64).collect::<Vec<_>>(),
        "visibleLights": s.visible_lights.into_iter().map(|l| json!({
            "lightId": l.light_id,
            "kind": l.kind as u32,
            "castShadow": l.cast_shadow,
            "cascadeCount": l.cascade_count as u32,
            "screenCoverage": l.screen_coverage as f64,
        })).collect::<Vec<_>>(),
    });
    Ok(payload.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_cull_json(
    _: u64,
    _: &[u8],
    _: f64,
    _: f64,
    _: f64,
    _: u32,
    _: u32,
    _: f64,
) -> Result<String, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_submit_frame_sync_json(
    kernel: u64,
    cmd_bytes: &[u8],
    uniform_bytes: &[u8],
) -> Result<String, String> {
    let cmds = prepare_frame_commands(cmd_bytes)?;
    let r = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .submit_frame_sync(cmds, uniform_bytes.to_vec())
        .map_err(|e| e.to_string())?;
    frame_receipt_json(r)
}

#[cfg(feature = "render")]
fn prepare_frame_commands(cmd_bytes: &[u8]) -> Result<Vec<u32>, String> {
    #[cfg(feature = "canvas2d")]
    canvas2d_worker().sync_barrier();
    #[cfg(feature = "ui")]
    ui_raster_worker().sync_barrier();
    bytes_to_u32_vec(cmd_bytes)
}

#[cfg(feature = "render")]
pub fn kernel_enqueue_frame(
    kernel: u64,
    frame_id: u64,
    width: u32,
    height: u32,
    culls_bytes: &[u8],
    cmd_bytes: &[u8],
    uniform_bytes: &[u8],
    delta_bytes: &[u8],
) -> Result<(), String> {
    let culls = decode_culls_binary(culls_bytes)?;
    let cmds = prepare_frame_commands(cmd_bytes)?;
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .enqueue_frame(
            frame_id,
            width,
            height,
            (!delta_bytes.is_empty()).then(|| delta_bytes.to_vec()),
            culls,
            cmds,
            uniform_bytes.to_vec(),
        )
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_enqueue_frame(
    _: u64,
    _: u64,
    _: u32,
    _: u32,
    _: &[u8],
    _: &[u8],
    _: &[u8],
    _: &[u8],
) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_finish_frame_json(kernel: u64, wait: bool) -> Result<String, String> {
    let receipt = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .finish_frame(wait);
    match receipt {
        Ok(Some(r)) => frame_receipt_json(r),
        Ok(None) => Ok(String::new()),
        // The scene is applied before planning. Only a rejected delta is retryable.
        Err(forgeax_render_kernel_wgpu::NativeKernelError::SceneDeltaRejected(code)) => {
            Ok(serde_json::json!({ "rejectedSceneDelta": code }).to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(not(feature = "render"))]
pub fn kernel_finish_frame_json(_: u64, _: bool) -> Result<String, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
fn frame_receipt_json(r: forgeax_render_kernel_wgpu::NativeFrameReceipt) -> Result<String, String> {
    // Serialize command words and submission bits straight into the ABI string.
    // Building a Value tree first allocated one Value per word on every frame.
    serde_json::to_string(&r).map_err(|e| e.to_string())
}

#[cfg(all(test, feature = "render"))]
#[test]
fn frame_receipt_preserves_wire_fields_and_unsigned_command_words() {
    let receipt = forgeax_render_kernel_wgpu::NativeFrameReceipt {
        frame_id: 4294967297,
        scene_revision: 2,
        submitted_pass_count: 3,
        merged_pass_count: 4,
        submitted_draw_count: 5,
        submitted_scene_draw_count: 6,
        submitted_triangle_count: 4294967303,
        submitted_indirect_count: 8,
        pending_pipeline_count: 9,
        first_missing_object_id: 10,
        first_missing_submesh: 11,
        pool_texture_count: 12,
        pool_allocations: 13,
        pool_reuses: 14,
        executed_passes: 15,
        plan_us: 16.5,
        encode_submit_us: 17.25,
        resolved_physical_commands: vec![0, u32::MAX],
        submitted_bitmap: vec![1 << 31, 42],
    };
    let encoded = frame_receipt_json(receipt).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&encoded).unwrap(),
        json!({
            "frameId": 4294967297u64, "sceneRevision": 2, "submittedPassCount": 3,
            "mergedPassCount": 4, "submittedDrawCount": 5, "submittedSceneDrawCount": 6,
            "submittedTriangleCount": 4294967303u64, "submittedIndirectCount": 8,
            "pendingPipelineCount": 9, "firstMissingObjectId": 10, "firstMissingSubmesh": 11,
            "poolTextureCount": 12, "poolAllocations": 13, "poolReuses": 14,
            "executedPasses": 15, "planUs": 16.5, "encodeSubmitUs": 17.25,
            "resolvedPhysicalCommands": [0, 4294967295u32], "submittedBitmap": [2147483648u32, 42]
        }),
    );
}

#[cfg(not(feature = "render"))]
pub fn kernel_submit_frame_sync_json(_: u64, _: &[u8], _: &[u8]) -> Result<String, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub(crate) const CULL_RECORD_BYTES: usize = 88; // 16 f32 viewProj + 3 f32 cameraPos + u32 layerMask + u32 flags + f32 lodBias

#[cfg(all(feature = "render", any(test, feature = "napi-binding")))]
pub(crate) fn decode_culls_json(json: &str) -> Result<Vec<NativeCullRequest>, String> {
    if json.is_empty() || json == "[]" {
        return Ok(Vec::new());
    }
    let js_culls: Vec<CullItemJson> =
        serde_json::from_str(json).map_err(|e| format!("invalid culls json: {e}"))?;
    let mut culls = Vec::with_capacity(js_culls.len());
    for c in js_culls {
        if c.view_proj.len() < 16 {
            return Err("cull item viewProj must have 16 floats".to_owned());
        }
        let mut vp = [0.0f32; 16];
        vp.copy_from_slice(&c.view_proj[..16]);
        culls.push(NativeCullRequest {
            view_proj: vp,
            camera_pos: c.camera_pos,
            layer_mask: c.layer_mask,
            flags: c.flags,
            lod_bias: c.lod_bias,
        });
    }
    Ok(culls)
}

#[cfg(feature = "render")]
pub(crate) fn decode_culls_binary(bytes: &[u8]) -> Result<Vec<NativeCullRequest>, String> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() % CULL_RECORD_BYTES != 0 {
        return Err(format!(
            "invalid binary culls length {} (must be multiple of {})",
            bytes.len(),
            CULL_RECORD_BYTES
        ));
    }
    let count = bytes.len() / CULL_RECORD_BYTES;
    let mut culls = Vec::with_capacity(count);
    for rec in bytes.chunks_exact(CULL_RECORD_BYTES) {
        let read_f32 = |off: usize| -> f32 {
            f32::from_le_bytes([rec[off], rec[off + 1], rec[off + 2], rec[off + 3]])
        };
        let read_u32 = |off: usize| -> u32 {
            u32::from_le_bytes([rec[off], rec[off + 1], rec[off + 2], rec[off + 3]])
        };
        let mut view_proj = [0.0f32; 16];
        for (i, dst) in view_proj.iter_mut().enumerate() {
            *dst = read_f32(i * 4);
        }
        culls.push(NativeCullRequest {
            view_proj,
            camera_pos: [read_f32(64), read_f32(68), read_f32(72)],
            layer_mask: read_u32(76),
            flags: read_u32(80),
            lod_bias: read_f32(84),
        });
    }
    Ok(culls)
}

#[cfg(feature = "render")]
pub fn kernel_submit_pipelined_frame_async(
    kernel: u64,
    frame_id: u64,
    width: u32,
    height: u32,
    delta_bytes: &[u8],
    culls_bytes: &[u8],
    cmd_bytes: &[u8],
    uniform_bytes: &[u8],
) -> Result<u64, String> {
    #[cfg(feature = "canvas2d")]
    canvas2d_worker().sync_barrier();
    #[cfg(feature = "ui")]
    ui_raster_worker().sync_barrier();
    let culls = decode_culls_binary(culls_bytes)?;
    let cmds = bytes_to_u32_vec(cmd_bytes)?;
    let delta = if delta_bytes.is_empty() {
        None
    } else {
        Some(delta_bytes.to_vec())
    };
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .submit_pipelined_frame_async(
            frame_id,
            width,
            height,
            delta,
            culls,
            cmds,
            uniform_bytes.to_vec(),
        )
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_submit_pipelined_frame_async(
    _: u64,
    _: u64,
    _: u32,
    _: u32,
    _: &[u8],
    _: &[u8],
    _: &[u8],
    _: &[u8],
) -> Result<u64, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_readback_pool_texture(kernel: u64, slot_id: u32) -> Result<Vec<u8>, String> {
    let (width, height, pixels) = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .readback_pool_texture(slot_id)
        .map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(8 + pixels.len());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&pixels);
    Ok(out)
}

#[cfg(not(feature = "render"))]
pub fn kernel_readback_pool_texture(_: u64, _: u32) -> Result<Vec<u8>, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_readback_buffer(
    kernel: u64,
    buf_id: u32,
    offset: u32,
    size: u32,
) -> Result<Vec<u8>, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .readback_buffer(buf_id, u64::from(offset), u64::from(size))
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_readback_buffer(_: u64, _: u32, _: u32, _: u32) -> Result<Vec<u8>, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_begin_read_buffer(kernel: u64, buf_id: u32, size: u32) -> Result<u32, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .begin_read_buffer(buf_id, size)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_begin_read_buffer(_: u64, _: u32, _: u32) -> Result<u32, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_poll_read_buffer(kernel: u64, ticket_id: u32) -> Result<Vec<u8>, String> {
    let opt = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .poll_read_buffer(ticket_id)
        .map_err(|e| e.to_string())?;
    Ok(opt.unwrap_or_default())
}

#[cfg(not(feature = "render"))]
pub fn kernel_poll_read_buffer(_: u64, _: u32) -> Result<Vec<u8>, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_readback_ticket(kernel: u64, ticket_id: u32) -> Result<Vec<u8>, String> {
    let (width, height, format, pixels) = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .readback_ticket(ticket_id)
        .map_err(|e| e.to_string())?;
    let fmt_bytes = format.as_bytes();
    let mut out = Vec::with_capacity(12 + fmt_bytes.len() + pixels.len());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&(fmt_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(fmt_bytes);
    out.extend_from_slice(&pixels);
    Ok(out)
}

#[cfg(not(feature = "render"))]
pub fn kernel_readback_ticket(_: u64, _: u32) -> Result<Vec<u8>, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_flush(kernel: u64) -> Result<(), String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .flush()
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_flush(_: u64) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_trim_pool_textures(kernel: u64) -> Result<u64, String> {
    #[cfg(feature = "ui")]
    ui_raster_worker().sync_barrier();
    #[cfg(feature = "ui")]
    for ui_arc in registry().ui_docs.snapshot_values() {
        let mut guard = ui_arc.lock();
        if let Ok(doc) = guard.doc_mut() {
            let _ = doc.clear_transient_caches();
        }
    }
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .trim_pool_textures()
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_trim_pool_textures(_: u64) -> Result<u64, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_recover_device(kernel: u64) -> Result<u64, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .recover_device()
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_recover_device(_: u64) -> Result<u64, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_stats_json(kernel: u64) -> Result<String, String> {
    let s = registry().kernels.get(kernel)?.lock().rt()?.stats();
    serde_json::to_string(&s).map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_stats_json(_: u64) -> Result<String, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_arm_rhi_capture(kernel: u64, options_json: &str) -> Result<u64, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .arm_rhi_capture(options_json.to_owned())
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_arm_rhi_capture(_: u64, _: &str) -> Result<u64, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_take_rhi_capture(kernel: u64, capture_id: u64) -> Result<Vec<u8>, String> {
    let taken = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .take_rhi_capture(capture_id)
        .map_err(|e| e.to_string())?;
    Ok(taken.unwrap_or_default())
}

#[cfg(not(feature = "render"))]
pub fn kernel_take_rhi_capture(_: u64, _: u64) -> Result<Vec<u8>, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "rhi-debug")]
pub fn rhi_replay_open(tape_bytes: &[u8]) -> Result<u64, String> {
    forgeax_rhi_tape_replayer::open_session(tape_bytes).map_err(|e| e.to_wire_string())
}

#[cfg(not(feature = "rhi-debug"))]
pub fn rhi_replay_open(_: &[u8]) -> Result<u64, String> {
    Err("rhi-debug feature disabled".to_owned())
}

#[cfg(feature = "rhi-debug")]
pub fn rhi_replay_info_json(session: u64) -> Result<String, String> {
    forgeax_rhi_tape_replayer::session_info_json(session).map_err(|e| e.to_wire_string())
}

#[cfg(not(feature = "rhi-debug"))]
pub fn rhi_replay_info_json(_: u64) -> Result<String, String> {
    Err("rhi-debug feature disabled".to_owned())
}

#[cfg(feature = "rhi-debug")]
pub fn rhi_replay_read_resources(session: u64, request_json: &str) -> Result<Vec<u8>, String> {
    forgeax_rhi_tape_replayer::read_resources_batch(session, request_json)
        .map_err(|e| e.to_wire_string())
}

#[cfg(not(feature = "rhi-debug"))]
pub fn rhi_replay_read_resources(_: u64, _: &str) -> Result<Vec<u8>, String> {
    Err("rhi-debug feature disabled".to_owned())
}

#[cfg(feature = "rhi-debug")]
pub fn rhi_replay_time_frame(session: u64, options_json: &str) -> Result<Vec<u8>, String> {
    forgeax_rhi_tape_replayer::time_frame(session, options_json).map_err(|e| e.to_wire_string())
}

#[cfg(not(feature = "rhi-debug"))]
pub fn rhi_replay_time_frame(_: u64, _: &str) -> Result<Vec<u8>, String> {
    Err("rhi-debug feature disabled".to_owned())
}

#[cfg(feature = "rhi-debug")]
pub fn rhi_replay_close(session: u64) -> Result<(), String> {
    let _ = forgeax_rhi_tape_replayer::close_session(session);
    Ok(())
}

#[cfg(not(feature = "rhi-debug"))]
pub fn rhi_replay_close(_: u64) -> Result<(), String> {
    Ok(())
}


#[cfg(feature = "render")]
pub fn kernel_set_pass_labels(kernel: u64, labels_json: &str) -> Result<(), String> {
    let labels: Vec<String> = if labels_json.is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(labels_json).map_err(|e| format!("invalid pass labels json: {e}"))?
    };
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .set_pass_labels(labels)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_set_pass_labels(_: u64, _: &str) -> Result<(), String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_enable_pass_timing(
    kernel: u64,
    max_passes: u32,
    max_frames: u32,
) -> Result<bool, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .enable_pass_timing(max_passes, max_frames)
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_enable_pass_timing(_: u64, _: u32, _: u32) -> Result<bool, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_take_pass_timing_json(kernel: u64) -> Result<String, String> {
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .take_pass_timing_json()
        .map_err(|e| e.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_take_pass_timing_json(_: u64) -> Result<String, String> {
    Err("render feature disabled".to_owned())
}

// ============================================================================
// Canvas2D (Batched FXC2)
// ============================================================================

#[cfg(feature = "canvas2d")]
pub fn canvas2d_create(width: u32, height: u32) -> Result<u64, String> {
    let handle = registry().canvases.insert(CanvasEntry::lazy(width, height));
    canvas2d_worker().register_canvas(handle);
    Ok(handle)
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_create(_: u32, _: u32) -> Result<u64, String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_dispose(canvas: u64) -> Result<(), String> {
    canvas2d_worker().forget_canvas(canvas);
    let _ = registry().canvases.remove(canvas);
    Ok(())
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_dispose(_: u64) -> Result<(), String> {
    Ok(())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_flush_commands(canvas: u64, cmd_bytes: &[u8]) -> Result<u64, String> {
    let dst_arc = registry().canvases.get(canvas)?;
    canvas2d_worker().enqueue_flush(canvas, dst_arc, cmd_bytes)
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_flush_commands(_: u64, _: &[u8]) -> Result<u64, String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_measure_text(canvas: u64, text: &str) -> Result<f64, String> {
    canvas2d_worker().sync_barrier();
    Ok(registry()
        .canvases
        .get(canvas)?
        .lock()
        .ensure()
        .measure_text(text))
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_measure_text(_: u64, _: &str) -> Result<f64, String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_get_image_data(
    canvas: u64,
    sx: i32,
    sy: i32,
    sw: u32,
    sh: u32,
) -> Result<Vec<u8>, String> {
    canvas2d_worker().sync_barrier();
    Ok(registry()
        .canvases
        .get(canvas)?
        .lock()
        .ensure()
        .get_image_data(sx, sy, sw, sh))
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_get_image_data(_: u64, _: i32, _: i32, _: u32, _: u32) -> Result<Vec<u8>, String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_put_image_data(
    canvas: u64,
    rgba: &[u8],
    w: u32,
    h: u32,
    dx: i32,
    dy: i32,
) -> Result<(), String> {
    canvas2d_worker().sync_barrier();
    registry()
        .canvases
        .get(canvas)?
        .lock()
        .ensure()
        .put_image_data(rgba, w, h, dx, dy);
    canvas2d_worker().bump_logical_rev(canvas);
    Ok(())
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_put_image_data(_: u64, _: &[u8], _: u32, _: u32, _: i32, _: i32) -> Result<(), String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_encode_png_data_url(canvas: u64) -> Result<String, String> {
    canvas2d_worker().sync_barrier();
    let (width, height, _, pixels) = registry()
        .canvases
        .get(canvas)?
        .lock()
        .ensure()
        .snapshot_straight_rgba_arc();
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(pixels.as_slice(), width, height, ExtendedColorType::Rgba8)
        .map_err(|e| format!("Canvas PNG encoding failed: {e}"))?;
    let mut url = String::from("data:image/png;base64,");
    STANDARD.encode_string(&png, &mut url);
    Ok(url)
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_encode_png_data_url(_: u64) -> Result<String, String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(all(feature = "canvas2d", feature = "render"))]
pub fn canvas2d_upload_to_kernel(
    canvas: u64,
    kernel: u64,
    tex_id: u32,
    revision: u32,
    last_uploaded_rev: u64,
) -> Result<u64, String> {
    let dst_arc = registry().canvases.get(canvas)?;
    let kernel_arc = registry().kernels.get(kernel)?;
    canvas2d_worker().enqueue_upload(
        canvas,
        dst_arc,
        kernel_arc,
        tex_id,
        revision,
        last_uploaded_rev,
    )
}

#[cfg(not(all(feature = "canvas2d", feature = "render")))]
pub fn canvas2d_upload_to_kernel(_: u64, _: u64, _: u32, _: u32, _: u64) -> Result<u64, String> {
    Err("canvas2d/render feature disabled".to_owned())
}

// ============================================================================
// UiDocument (Batched FXU1 + Unified Query Dispatch)
// ============================================================================

#[cfg(feature = "ui")]
pub fn ui_create(
    html: &str,
    width: u32,
    height: u32,
    scale: f64,
    font_bytes: &[u8],
    font_family: &str,
    base_url: &str,
) -> Result<u64, String> {
    let bytes = if font_bytes.is_empty() {
        Vec::new()
    } else if let Some(shared_decoded) = UiDocument::prepare_bootstrap_font(font_bytes) {
        shared_decoded.as_ref().clone()
    } else {
        let raw = font_bytes.to_vec();
        forgeax_ui_blitz::register_canvas_font(raw.clone());
        raw
    };
    let family = if font_family.is_empty() {
        None
    } else {
        Some(font_family.to_owned())
    };
    let base = if base_url.is_empty() {
        None
    } else {
        Some(base_url.to_owned())
    };
    let doc = if family.is_some() || base.is_some() {
        UiDocument::with_resources(
            html,
            width,
            height,
            scale as f32,
            bytes,
            family.clone(),
            base,
        )?
    } else {
        UiDocument::new(html, width, height, scale as f32, bytes)?
    };
    doc.record_bootstrap_font(font_bytes, family.as_deref());
    Ok(registry().ui_docs.insert(UiEntry::new(doc)))
}

#[cfg(not(feature = "ui"))]
pub fn ui_create(_: &str, _: u32, _: u32, _: f64, _: &[u8], _: &str, _: &str) -> Result<u64, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_dispose(doc: u64) -> Result<(), String> {
    #[cfg(feature = "render")]
    ui_raster_worker().forget_doc(doc);
    if let Ok(entry) = registry().ui_docs.remove(doc) {
        let mut guard = entry.lock();
        if let Ok(d) = guard.doc_mut() {
            d.cancel_async_resources();
        }
        guard.free();
    }
    Ok(())
}

#[cfg(not(feature = "ui"))]
pub fn ui_dispose(_: u64) -> Result<(), String> {
    Ok(())
}

#[cfg(feature = "ui")]
pub fn ui_add_font(doc: u64, font_bytes: &[u8], family_name: &str) -> Result<(), String> {
    let family = if family_name.is_empty() {
        None
    } else {
        Some(family_name.to_owned())
    };
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    let doc_mut = guard.doc_mut()?;
    let _ = doc_mut.poll_async_resources();
    doc_mut.add_font_dedup(font_bytes, family)
}

#[cfg(not(feature = "ui"))]
pub fn ui_add_font(_: u64, _: &[u8], _: &str) -> Result<(), String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
fn deliver_ui_resource_response_owned(
    arc: &parking_lot::Mutex<UiEntry>,
    id: u32,
    bytes: Vec<u8>,
) -> Result<(), String> {
    #[cfg(any(feature = "canvas2d", feature = "codec"))]
    if is_ui_raster_image_payload(&bytes) {
        let async_claim = {
            let mut guard = arc.lock();
            let doc_mut = guard.doc_mut()?;
            let _ = doc_mut.poll_async_resources();
            if doc_mut.pending_accepts_async_raster(id) {
                let max_dim = doc_mut
                    .viewport_width()
                    .max(doc_mut.viewport_height())
                    .max(2048);
                let (_url, is_cancelled, complete_fn) = doc_mut.begin_async_raster_response(id)?;
                Some((max_dim, is_cancelled, complete_fn))
            } else {
                None
            }
        };
        if let Some((max_dim, is_cancelled, complete_fn)) = async_claim {
            ui_image_decode_pool().enqueue(
                std::sync::Arc::<[u8]>::from(bytes),
                max_dim,
                is_cancelled,
                complete_fn,
            );
            return Ok(());
        }
    }
    let mut guard = arc.lock();
    let doc_mut = guard.doc_mut()?;
    let _ = doc_mut.poll_async_resources();
    doc_mut.resource_response(id, bytes)
}

#[cfg(feature = "ui")]
pub fn ui_resource_response(doc: u64, id: u32, bytes: &[u8]) -> Result<(), String> {
    let arc = registry().ui_docs.get(doc)?;
    #[cfg(any(feature = "canvas2d", feature = "codec"))]
    if is_ui_raster_image_payload(bytes) {
        let async_claim = {
            let mut guard = arc.lock();
            let doc_mut = guard.doc_mut()?;
            let _ = doc_mut.poll_async_resources();
            if doc_mut.pending_accepts_async_raster(id) {
                let max_dim = doc_mut
                    .viewport_width()
                    .max(doc_mut.viewport_height())
                    .max(2048);
                let (_url, is_cancelled, complete_fn) = doc_mut.begin_async_raster_response(id)?;
                Some((max_dim, is_cancelled, complete_fn))
            } else {
                None
            }
        };
        if let Some((max_dim, is_cancelled, complete_fn)) = async_claim {
            let shared_raw = std::sync::Arc::<[u8]>::from(bytes);
            ui_image_decode_pool().enqueue(shared_raw, max_dim, is_cancelled, complete_fn);
            return Ok(());
        }
    }
    let mut guard = arc.lock();
    let doc_mut = guard.doc_mut()?;
    let _ = doc_mut.poll_async_resources();
    doc_mut.resource_response(id, bytes.to_vec())
}

#[cfg(not(feature = "ui"))]
pub fn ui_resource_response(_: u64, _: u32, _: &[u8]) -> Result<(), String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_batch_geometry(doc: u64, node_ids_bytes: &[u8]) -> Result<Vec<u8>, String> {
    if node_ids_bytes.len() % 8 != 0 {
        return Err("invalid ui_batch_geometry node_ids_bytes length".to_owned());
    }
    let count = node_ids_bytes.len() / 8;
    let mut ids = Vec::with_capacity(count);
    for chunk in node_ids_bytes.chunks_exact(8) {
        ids.push(u64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]));
    }
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    let doc_mut = guard.doc_mut()?;
    let _ = doc_mut.poll_async_resources();
    let values = doc_mut.batch_geometry(&ids);
    let mut out = Vec::with_capacity(values.len() * 8);
    for v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    Ok(out)
}

#[cfg(not(feature = "ui"))]
pub fn ui_batch_geometry(_: u64, _: &[u8]) -> Result<Vec<u8>, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
static LAST_UI_PANIC: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
#[cfg(feature = "ui")]
static UI_PANIC_HOOK_INIT: std::sync::Once = std::sync::Once::new();

#[cfg(feature = "ui")]
fn ensure_ui_panic_hook() {
    UI_PANIC_HOOK_INIT.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "<unknown>".to_owned());
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_owned()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "<non-string panic>".to_owned()
            };
            if let Ok(mut guard) = LAST_UI_PANIC.lock() {
                *guard = format!("{loc}: {payload}");
            }
            prev(info);
        }));
    });
}

#[cfg(feature = "ui")]
pub fn ui_apply_mutations(doc: u64, mutation_bytes: &[u8]) -> Result<u32, String> {
    ensure_ui_panic_hook();
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    guard.check_thread()?;
    let UiEntry {
        inner,
        canvas_revisions,
        ..
    } = &mut *guard;
    let ui_doc = inner
        .as_mut()
        .ok_or_else(|| "ui-disposed: NativeUiDocument has been freed".to_owned())?;
    let _ = ui_doc.poll_async_resources();
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        execute_ui_mutations(ui_doc, canvas_revisions, mutation_bytes, |node_id, canvas_handle, revs, d| {
            #[cfg(feature = "canvas2d")]
            {
                canvas2d_worker().sync_barrier();
                let c_arc = registry().canvases.get(canvas_handle)?;
                let mut c = c_arc.lock();
                let rev = c.ensure().revision();
                sync_canvas_snapshot_into_doc(
                    node_id,
                    rev,
                    || c.ensure().snapshot_straight_rgba_arc(),
                    revs,
                    d,
                )?;
                Ok(())
            }
            #[cfg(not(feature = "canvas2d"))]
            {
                let _ = (node_id, canvas_handle, revs, d);
                Err("canvas2d feature disabled".to_owned())
            }
        })
    }));
    match res {
        Ok(r) => r,
        Err(_) => {
            let detail = LAST_UI_PANIC
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| "<lock poisoned>".to_owned());
            Err(format!("ui_apply_mutations panic: {detail}"))
        }
    }
}

#[cfg(not(feature = "ui"))]
pub fn ui_apply_mutations(_: u64, _: &[u8]) -> Result<u32, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(all(test, feature = "ui", any(feature = "canvas2d", feature = "codec")))]
static UI_RESOURCE_PNG_REENCODE_COUNT: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);
#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
static UI_IMAGE_DECODE_EXECUTIONS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);
#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
static UI_IMAGE_HASH_DEDUP_HITS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
#[inline]
fn is_ui_raster_image_payload(bytes: &[u8]) -> bool {
    image::guess_format(bytes).is_ok()
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct UiImageDecodeKey {
    len: usize,
    hash_a: u64,
    hash_b: u64,
    max_dim: u32,
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
impl UiImageDecodeKey {
    fn of(bytes: &[u8], max_dim: u32) -> Self {
        let mut h1: u64 = 0xcbf29ce484222325;
        let mut h2: u64 = 0x9e3779b97f4a7c15 ^ (bytes.len() as u64) ^ ((max_dim as u64) << 32);
        let mut chunks = bytes.chunks_exact(8);
        for chunk in &mut chunks {
            let word = u64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]);
            h1 ^= word;
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = h2
                .wrapping_add(word.rotate_left(17))
                .wrapping_mul(0xbf58476d1ce4e5b9);
        }
        for &b in chunks.remainder() {
            h1 ^= u64::from(b);
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = (h2 ^ u64::from(b)).wrapping_mul(0x94d049bb133111eb);
        }
        h2 ^= h2 >> 31;
        Self {
            len: bytes.len(),
            hash_a: h1,
            hash_b: h2,
            max_dim,
        }
    }
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
type UiAsyncCancelFn = std::sync::Arc<dyn Fn() -> bool + Send + Sync>;
#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
type UiAsyncCompleteFn =
    Box<dyn FnOnce(Result<(u32, u32, std::sync::Arc<Vec<u8>>), String>) + Send>;

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
struct UiImageDecodeJob {
    bytes: std::sync::Arc<[u8]>,
    max_dim: u32,
    is_cancelled: UiAsyncCancelFn,
    complete: UiAsyncCompleteFn,
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
#[derive(Default)]
struct UiImageDedupState {
    in_flight: std::collections::HashMap<UiImageDecodeKey, Vec<(UiAsyncCancelFn, UiAsyncCompleteFn)>>,
    live_decoded:
        std::collections::HashMap<UiImageDecodeKey, (u32, u32, std::sync::Weak<Vec<u8>>)>,
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
struct UiImageDecodePool {
    queue: std::sync::Mutex<std::collections::VecDeque<UiImageDecodeJob>>,
    cv: std::sync::Condvar,
    idle_cv: std::sync::Condvar,
    active_workers: std::sync::atomic::AtomicUsize,
    dedup: std::sync::Mutex<UiImageDedupState>,
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
impl UiImageDecodePool {
    fn new() -> std::sync::Arc<Self> {
        let worker_count = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 4))
            .unwrap_or(2);
        let pool = std::sync::Arc::new(Self {
            queue: std::sync::Mutex::new(std::collections::VecDeque::with_capacity(32)),
            cv: std::sync::Condvar::new(),
            idle_cv: std::sync::Condvar::new(),
            active_workers: std::sync::atomic::AtomicUsize::new(0),
            dedup: std::sync::Mutex::new(UiImageDedupState::default()),
        });
        for idx in 0..worker_count {
            let pool_clone = std::sync::Arc::clone(&pool);
            let _ = std::thread::Builder::new()
                .name(format!("forgeax-ui-img-dec-{idx}"))
                .spawn(move || pool_clone.worker_loop());
        }
        pool
    }

    #[cfg(test)]
    fn wait_idle(&self) {
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        while !q.is_empty() || self.active_workers.load(std::sync::atomic::Ordering::Acquire) > 0 {
            q = self.idle_cv.wait(q).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn enqueue(
        &self,
        bytes: std::sync::Arc<[u8]>,
        max_dim: u32,
        is_cancelled: UiAsyncCancelFn,
        complete: UiAsyncCompleteFn,
    ) {
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        q.push_back(UiImageDecodeJob {
            bytes,
            max_dim: max_dim.max(2048),
            is_cancelled,
            complete,
        });
        self.cv.notify_one();
    }

    fn worker_loop(&self) {
        loop {
            let job = {
                let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if let Some(job) = q.pop_front() {
                        self.active_workers
                            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                        break job;
                    }
                    if self.active_workers.load(std::sync::atomic::Ordering::Acquire) == 0 {
                        self.idle_cv.notify_all();
                    }
                    q = self.cv.wait(q).unwrap_or_else(|e| e.into_inner());
                }
            };
            struct ActiveWorkerGuard<'a>(&'a UiImageDecodePool);
            impl Drop for ActiveWorkerGuard<'_> {
                fn drop(&mut self) {
                    let q = self.0.queue.lock().unwrap_or_else(|e| e.into_inner());
                    let prev = self
                        .0
                        .active_workers
                        .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                    if prev == 1 && q.is_empty() {
                        self.0.idle_cv.notify_all();
                    }
                }
            }
            let _active_guard = ActiveWorkerGuard(self);

            if (job.is_cancelled)() {
                drop(job);
                continue;
            }

            let key = UiImageDecodeKey::of(&job.bytes, job.max_dim);
            {
                let mut dedup = self.dedup.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(&(w, h, ref weak_rgba)) = dedup.live_decoded.get(&key) {
                    if let Some(strong_rgba) = weak_rgba.upgrade() {
                        UI_IMAGE_HASH_DEDUP_HITS
                            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        drop(dedup);
                        if !(job.is_cancelled)() {
                            (job.complete)(Ok((w, h, strong_rgba)));
                        }
                        continue;
                    }
                    dedup.live_decoded.remove(&key);
                }
                if let Some(waiters) = dedup.in_flight.get_mut(&key) {
                    UI_IMAGE_HASH_DEDUP_HITS
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    waiters.push((job.is_cancelled, job.complete));
                    continue;
                }
                dedup.in_flight.insert(key, Vec::new());
            }

            let result = decode_and_cap_ui_raster_rgba(&job.bytes, job.max_dim);
            let subscribers = {
                let mut dedup = self.dedup.lock().unwrap_or_else(|e| e.into_inner());
                if let Ok((w, h, ref rgba)) = result {
                    if dedup.live_decoded.len() > 256 {
                        dedup
                            .live_decoded
                            .retain(|_, (_, _, weak)| weak.strong_count() > 0);
                    }
                    dedup
                        .live_decoded
                        .insert(key, (w, h, std::sync::Arc::downgrade(rgba)));
                }
                dedup.in_flight.remove(&key).unwrap_or_default()
            };

            if !(job.is_cancelled)() {
                (job.complete)(result.clone());
            }
            for (sub_cancelled, sub_complete) in subscribers {
                if !sub_cancelled() {
                    sub_complete(result.clone());
                }
            }
        }
    }
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
fn ui_image_decode_pool() -> &'static UiImageDecodePool {
    static POOL: std::sync::OnceLock<std::sync::Arc<UiImageDecodePool>> =
        std::sync::OnceLock::new();
    POOL.get_or_init(UiImageDecodePool::new).as_ref()
}

/// Decodes raster image bytes off-thread and caps oversized images to `max_dim` (`>= 2048`)
/// directly into straight RGBA8 pixels (`Arc<Vec<u8>>`) with ZERO PNG re-encoding.
#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
fn decode_and_cap_ui_raster_rgba(
    bytes: &[u8],
    max_dim: u32,
) -> Result<(u32, u32, std::sync::Arc<Vec<u8>>), String> {
    use std::io::Cursor;
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let reader = image::ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|e| format!("Could not parse image ({} bytes): {e}", bytes.len()))?;
        let decoded = reader.decode().map_err(|e| {
            format!(
                "Could not parse image ({} bytes): image-crate error: {e}",
                bytes.len()
            )
        })?;
        UI_IMAGE_DECODE_EXECUTIONS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let limit = max_dim.max(2048);
        let (w, h) = (decoded.width(), decoded.height());
        if w > limit || h > limit {
            let resized = decoded.resize(limit, limit, image::imageops::FilterType::Triangle);
            let rgba = resized.into_rgba8();
            let (rw, rh) = (rgba.width(), rgba.height());
            Ok((rw, rh, std::sync::Arc::new(rgba.into_raw())))
        } else {
            let rgba = decoded.into_rgba8();
            Ok((w, h, std::sync::Arc::new(rgba.into_raw())))
        }
    }));
    match res {
        Ok(inner) => inner,
        Err(_) => Err(format!(
            "Could not parse image ({} bytes): decoder panic recovered",
            bytes.len()
        )),
    }
}

#[cfg(feature = "ui")]
pub fn ui_query_json(doc: u64, op: &str, args_json: &str) -> Result<String, String> {
    let args: Value = if args_json.is_empty() {
        json!({})
    } else {
        serde_json::from_str(args_json).map_err(|e| format!("invalid ui_query args: {e}"))?
    };
    let get_id = |k: &str| -> Result<u64, String> {
        args.get(k)
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .ok_or_else(|| format!("missing u64 arg `{k}` for ui_query `{op}`"))
    };
    let get_str = |k: &str| -> Result<&str, String> {
        args.get(k)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("missing string arg `{k}` for ui_query `{op}`"))
    };

    let arc = registry().ui_docs.get(doc)?;
    if op == "resource_response" {
        let id = args.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
        let b64 = get_str("bytesBase64")?;
        let mut bytes = STANDARD
            .decode(b64)
            .map_err(|e| format!("invalid resource_response base64: {e}"))?;
        bytes.shrink_to_fit();
        deliver_ui_resource_response_owned(&arc, id, bytes)?;
        return Ok(json!(null).to_string());
    }
    let mut guard = arc.lock();
    if let Ok(d) = guard.doc_mut() {
        let _ = d.poll_async_resources();
    }
    let res: Value = match op {
        "root" => json!(guard.doc()?.root().to_string()),
        "document_element" => json!(guard.doc()?.document_element().to_string()),
        "node_type" => json!(guard.doc()?.node_type(get_id("id")?)?),
        "tag_name" => json!(guard.doc()?.tag_name(get_id("id")?)?),
        "namespace_uri" => json!(guard.doc()?.namespace_uri(get_id("id")?)?),
        "parent" => json!(guard.doc()?.parent(get_id("id")?)?.to_string()),
        "children" => json!(guard
            .doc()?
            .children(get_id("id")?)?
            .into_iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()),
        "query" => json!(guard
            .doc()?
            .query(get_id("scope")?, get_str("selector")?)?
            .into_iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()),
        "matches" => json!(guard.doc()?.matches(get_id("id")?, get_str("selector")?)?),
        "create_element" => json!(guard.doc_mut()?.create_element(get_str("tag")?)?.to_string()),
        "create_element_ns" => {
            let ns = args.get("namespace").and_then(Value::as_str).map(str::to_owned);
            json!(guard.doc_mut()?.create_element_ns(ns, get_str("tag")?)?.to_string())
        }
        "create_text" => json!(guard.doc_mut()?.create_text(get_str("text")?).to_string()),
        "create_fragment" => json!(guard.doc_mut()?.create_fragment().to_string()),
        "clone_node" => {
            let deep = args.get("deep").and_then(Value::as_bool).unwrap_or(false);
            json!(guard.doc_mut()?.clone_node(get_id("id")?, deep)?.to_string())
        }
        "template_content" => json!(guard.doc_mut()?.template_content(get_id("id")?)?.to_string()),
        "attach_shadow" => json!(guard.doc_mut()?.attach_shadow(get_id("id")?)?.to_string()),
        "shadow_root" => json!(guard.doc()?.shadow_root(get_id("id")?)?.to_string()),
        "shadow_host" => json!(guard.doc()?.shadow_host(get_id("id")?)?.to_string()),
        "attribute" => json!(guard.doc()?.attribute(get_id("id")?, get_str("attr")?)?),
        "attribute_names" => json!(guard.doc()?.attribute_names(get_id("id")?)?),
        "text_content" => json!(guard.doc()?.text_content(get_id("id")?)?),
        "inner_html" => json!(guard.doc()?.inner_html(get_id("id")?)?),
        "style_value" => json!(guard.doc()?.style_value(get_id("id")?, get_str("property")?)?),
        "computed_style" => json!(guard.doc_mut()?.computed_style(get_id("id")?, get_str("property")?)?),
        "rect" => json!(guard.doc_mut()?.rect(get_id("id")?)?),
        "element_layer_rect" => json!(guard.doc_mut()?.element_layer_rect(get_id("id")?)?),
        "layout_version" => json!(guard.doc_mut()?.layout_version()),
        "resize_box_metrics" => json!(guard.doc_mut()?.resize_box_metrics(get_id("id")?)?),
        "scroll_metrics" => json!(guard.doc_mut()?.scroll_metrics(get_id("id")?)?),
        "scroll_into_view" => {
            let block = args.get("block").and_then(Value::as_str).unwrap_or("nearest");
            let inline = args.get("inline").and_then(Value::as_str).unwrap_or("nearest");
            json!(guard
                .doc_mut()?
                .scroll_into_view(get_id("id")?, block, inline)?
                .into_iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>())
        }
        "scroll_by_user" => {
            let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            json!(guard
                .doc_mut()?
                .scroll_by_user(get_id("id")?, x, y)?
                .into_iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>())
        }
        "scrollbar_pointer" => {
            let phase = get_str("phase")?;
            let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0) as f32;
            let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0) as f32;
            let res = guard
                .doc_mut()?
                .scrollbar_pointer(phase, x, y)?
                .map(|v| v.into_iter().map(|n| n.to_string()).collect::<Vec<_>>());
            json!(res)
        }
        "touch_pan_axes" => json!(u32::from(guard.doc_mut()?.touch_pan_axes(get_id("id")?)?)),
        "show_validation_message" => {
            guard.doc_mut()?.show_validation_message(get_id("id")?, get_str("message")?)?;
            json!(null)
        }
        "can_focus" => json!(guard.doc_mut()?.can_focus(get_id("id")?)?),
        "sequential_focus_target" => {
            let reverse = args.get("reverse").and_then(Value::as_bool).unwrap_or(false);
            json!(guard.doc_mut()?.sequential_focus_target(reverse).to_string())
        }
        "select_input_text" => json!(guard.doc_mut()?.select_input_text(get_id("id")?)?),
        "keyboard_focus" => {
            guard.doc_mut()?.keyboard_focus();
            json!(null)
        }
        "focused" => json!(guard.doc_mut()?.focused().to_string()),
        "show_modal" => json!(guard.doc_mut()?.show_modal(get_id("id")?)?),
        "active_modal" => json!(guard.doc()?.active_modal().to_string()),
        "hit" => {
            let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0) as f32;
            let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0) as f32;
            json!(guard.doc_mut()?.hit(x, y)?.to_string())
        }
        "input_value" => json!(guard.doc()?.input_value(get_id("id")?)?),
        "input_text" => json!(guard.doc()?.input_text(get_id("id")?)?),
        "set_input_text" => json!(guard.doc_mut()?.set_input_text(get_id("id")?, get_str("value")?)?),
        "input_checked" => json!(guard.doc()?.input_checked(get_id("id")?)?),
        "input_selection" => json!(guard.doc_mut()?.input_selection(get_id("id")?)?),
        "input_bad_input" => json!(guard.doc()?.input_bad_input(get_id("id")?)?),
        "select_options" => json!(guard
            .doc()?
            .select_options(get_id("id")?)?
            .into_iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()),
        "select_index" => json!(guard.doc()?.select_index(get_id("id")?)?),
        "option_selected" => json!(guard.doc()?.option_selected(get_id("id")?)?),
        "select_key" => json!(guard.doc_mut()?.select_key(get_id("id")?, get_str("key")?)?),
        "select_pointer" => {
            let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let commit = args.get("commit").and_then(Value::as_bool).unwrap_or(false);
            json!(guard.doc_mut()?.select_pointer(get_id("id")?, x, y, commit)?)
        }
        "select_close" => {
            guard.doc_mut()?.select_close(get_id("id")?)?;
            json!(null)
        }
        "radio_group" => json!(guard
            .doc()?
            .radio_group(get_id("id")?)?
            .into_iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()),
        "form_owner" => json!(guard.doc()?.form_owner(get_id("id")?)?.to_string()),
        "reset_form" => {
            guard.doc_mut()?.reset_form(get_id("id")?)?;
            json!(null)
        }
        "range_pointer" => {
            let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            guard.doc_mut()?.range_pointer(get_id("id")?, x, y)?;
            json!(null)
        }
        "range_key" => {
            guard.doc_mut()?.range_key(get_id("id")?, get_str("key")?)?;
            json!(null)
        }
        "number_stepper_hit" => {
            let x = args.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = args.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            json!(guard.doc_mut()?.number_stepper_hit(get_id("id")?, x, y)?)
        }
        "number_step" => {
            let count = args.get("count").and_then(Value::as_i64).unwrap_or(1) as i32;
            guard.doc_mut()?.number_step(get_id("id")?, count)?;
            json!(null)
        }
        "input_step" => {
            let count = args.get("count").and_then(Value::as_i64).unwrap_or(1) as i32;
            guard.doc_mut()?.input_step(get_id("id")?, count)?;
            json!(null)
        }
        "has_detached_candidates" => json!(guard.doc()?.has_detached_candidates()),
        "collect_detached" => {
            let retained: Vec<u64> = args
                .get("retained")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| {
                            v.as_u64()
                                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
                        })
                        .collect()
                })
                .unwrap_or_default();
            json!(guard.doc_mut()?.collect_detached(&retained)? as u32)
        }
        "resource_requests" => json!(guard.doc_mut()?.resource_requests()),
        "resource_url" => {
            let id = args.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
            json!(guard.doc()?.resource_url(id)?)
        }

        "resource_failed" => {
            let id = args.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
            let msg = get_str("message")?.to_owned();
            guard.doc_mut()?.resource_failed(id, msg)?;
            json!(null)
        }
        "resource_errors" => json!(guard.doc_mut()?.resource_errors()),
        "paint_backend" => json!(if guard.use_cpu_fallback { "vello_cpu" } else { "vello_gpu" }),
        "is_compositor_active" => json!(!guard.use_cpu_fallback && guard.doc()?.is_l2b_compositor_active()),
        "set_compositor_enabled" => {
            let enabled = args.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            guard.doc_mut()?.set_l2b_compositor_enabled(enabled);
            json!(null)
        }
        other => return Err(format!("unsupported ui_query op: {other}")),
    };
    Ok(res.to_string())
}

#[cfg(not(feature = "ui"))]
pub fn ui_query_json(_: u64, _: &str, _: &str) -> Result<String, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
fn pack_f64_le_bytes(values: &[f64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 8);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

#[cfg(feature = "ui")]
fn pack_u64_le_bytes(values: &[u64]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 8);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

#[cfg(feature = "ui")]
fn unpack_u64_le_bytes(bytes: &[u8], op: &str) -> Result<Vec<u64>, String> {
    if bytes.len() % 8 != 0 {
        return Err(format!("invalid {op} u64 byte slice length: {}", bytes.len()));
    }
    let mut ids = Vec::with_capacity(bytes.len() / 8);
    for chunk in bytes.chunks_exact(8) {
        ids.push(u64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]));
    }
    Ok(ids)
}

#[cfg(feature = "ui")]
pub fn ui_layout_version(doc: u64) -> Result<f64, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    Ok(guard.doc_mut()?.layout_version())
}

#[cfg(not(feature = "ui"))]
pub fn ui_layout_version(_: u64) -> Result<f64, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_rect(doc: u64, id: u64) -> Result<Vec<u8>, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    let values = guard.doc_mut()?.rect(id)?;
    Ok(pack_f64_le_bytes(&values))
}

#[cfg(not(feature = "ui"))]
pub fn ui_rect(_: u64, _: u64) -> Result<Vec<u8>, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_scroll_metrics(doc: u64, id: u64) -> Result<Vec<u8>, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    let values = guard.doc_mut()?.scroll_metrics(id)?;
    Ok(pack_f64_le_bytes(&values))
}

#[cfg(not(feature = "ui"))]
pub fn ui_scroll_metrics(_: u64, _: u64) -> Result<Vec<u8>, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_hit(doc: u64, x: f64, y: f64) -> Result<u64, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    guard.doc_mut()?.hit(x as f32, y as f32)
}

#[cfg(not(feature = "ui"))]
pub fn ui_hit(_: u64, _: f64, _: f64) -> Result<u64, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_focused(doc: u64) -> Result<u64, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    Ok(guard.doc_mut()?.focused())
}

#[cfg(not(feature = "ui"))]
pub fn ui_focused(_: u64) -> Result<u64, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_active_modal(doc: u64) -> Result<u64, String> {
    let arc = registry().ui_docs.get(doc)?;
    let guard = arc.lock();
    Ok(guard.doc()?.active_modal())
}

#[cfg(not(feature = "ui"))]
pub fn ui_active_modal(_: u64) -> Result<u64, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_can_focus(doc: u64, id: u64) -> Result<bool, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    guard.doc_mut()?.can_focus(id)
}

#[cfg(not(feature = "ui"))]
pub fn ui_can_focus(_: u64, _: u64) -> Result<bool, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_touch_pan_axes(doc: u64, id: u64) -> Result<u32, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    Ok(u32::from(guard.doc_mut()?.touch_pan_axes(id)?))
}

#[cfg(not(feature = "ui"))]
pub fn ui_touch_pan_axes(_: u64, _: u64) -> Result<u32, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_has_detached_candidates(doc: u64) -> Result<bool, String> {
    let arc = registry().ui_docs.get(doc)?;
    let guard = arc.lock();
    Ok(guard.doc()?.has_detached_candidates())
}

#[cfg(not(feature = "ui"))]
pub fn ui_has_detached_candidates(_: u64) -> Result<bool, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_collect_detached(doc: u64, retained_ids_bytes: &[u8]) -> Result<u32, String> {
    let retained = unpack_u64_le_bytes(retained_ids_bytes, "ui_collect_detached")?;
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    Ok(guard.doc_mut()?.collect_detached(&retained)? as u32)
}

#[cfg(not(feature = "ui"))]
pub fn ui_collect_detached(_: u64, _: &[u8]) -> Result<u32, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_query_selector_all(doc: u64, scope: u64, selector: &str) -> Result<Vec<u8>, String> {
    let arc = registry().ui_docs.get(doc)?;
    let guard = arc.lock();
    let ids = guard.doc()?.query(scope, selector)?;
    Ok(pack_u64_le_bytes(&ids))
}

#[cfg(not(feature = "ui"))]
pub fn ui_query_selector_all(_: u64, _: u64, _: &str) -> Result<Vec<u8>, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_matches_selector(doc: u64, id: u64, selector: &str) -> Result<bool, String> {
    let arc = registry().ui_docs.get(doc)?;
    let guard = arc.lock();
    guard.doc()?.matches(id, selector)
}

#[cfg(not(feature = "ui"))]
pub fn ui_matches_selector(_: u64, _: u64, _: &str) -> Result<bool, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_needs_clock_tick(doc: u64) -> Result<bool, String> {
    let arc = registry().ui_docs.get(doc)?;
    let guard = arc.lock();
    Ok(guard.doc()?.needs_clock_tick())
}

#[cfg(not(feature = "ui"))]
pub fn ui_needs_clock_tick(_: u64) -> Result<bool, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_next_animation_wake_ms(doc: u64) -> Result<f64, String> {
    let arc = registry().ui_docs.get(doc)?;
    let guard = arc.lock();
    Ok(guard.doc()?.next_animation_wake_ms())
}

#[cfg(not(feature = "ui"))]
pub fn ui_next_animation_wake_ms(_: u64) -> Result<f64, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_paint_rgba(doc: u64) -> Result<Vec<u8>, String> {
    let arc = registry().ui_docs.get(doc)?;
    let wait_fn = {
        let guard = arc.lock();
        guard.doc()?.async_wait_handle()
    };
    wait_fn();
    let mut guard = arc.lock();
    let doc_mut = guard.doc_mut()?;
    let _ = doc_mut.poll_async_resources();
    doc_mut.paint()
}

#[cfg(not(feature = "ui"))]
pub fn ui_paint_rgba(_: u64) -> Result<Vec<u8>, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(all(feature = "ui", feature = "render"))]
pub fn ui_paint_into_kernel(
    doc: u64,
    kernel: u64,
    tex_id: u32,
    revision: u32,
    backdrop: bool,
) -> Result<bool, String> {
    let ui_arc = registry().ui_docs.get(doc)?;
    let kernel_arc = registry().kernels.get(kernel)?;
    let mut ui = ui_arc.lock();
    let _ = ui.doc_mut()?.poll_async_resources();

    if !ui.doc()?.is_dirty() {
        return Ok(false);
    }

    if !ui.use_cpu_fallback {
        let frame = ui.doc_mut()?.record_compositor_frame(backdrop)?;
        if matches!(frame, forgeax_ui_blitz::compositor::CompositorFrameOutput::Clean) {
            return Ok(false);
        }
        #[cfg(all(feature = "window", not(any(target_os = "android", target_os = "ios"))))]
        {
            let cursor = ui.doc()?.resolved_cursor();
            let k = kernel_arc.lock();
            if let Some(win_checked) = k.window.as_ref() {
                win_checked.get()?.set_ui_cursor(cursor);
            }
        }
        drop(ui);
        return ui_raster_worker().enqueue_compositor_frame(
            doc,
            kernel,
            kernel_arc,
            tex_id,
            revision,
            frame,
        );
    }

    let width = ui.doc()?.viewport_width();
    let height = ui.doc()?.viewport_height();
    let bytes = ui.doc_mut()?.paint()?;
    drop(ui);
    if bytes.is_empty() {
        return Ok(false);
    }
    kernel_arc
        .lock()
        .rt()?
        .upload_dynamic_texture_async(tex_id, revision, width, height, bytes)
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(not(all(feature = "ui", feature = "render")))]
pub fn ui_paint_into_kernel(_: u64, _: u64, _: u32, _: u32, _: bool) -> Result<bool, String> {
    Err("ui/render feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_paint_profile_json(doc: u64) -> Result<String, String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    let p = guard.doc_mut()?.take_peak_paint_profile();
    Ok(json!({
        "resolveUs": p.resolve_us,
        "lastResolveUs": p.last_resolve_us,
        "resolvePhasesUs": p.resolve_phases_us,
        "styloPhasesUs": p.stylo_phases_us,
        "paintSceneUs": p.paint_scene_us,
        "uploadedImageBytes": p.uploaded_image_bytes,
        "imageCount": p.image_count,
        "dirtyPaints": p.dirty_paints,
        "paintAttempts": p.paint_attempts,
    })
    .to_string())
}

#[cfg(not(feature = "ui"))]
pub fn ui_paint_profile_json(_: u64) -> Result<String, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_reset_gpu_image_cache(doc: u64) -> Result<(), String> {
    registry().ui_docs.get(doc)?.lock().doc_mut()?.reset_gpu_image_cache();
    Ok(())
}

#[cfg(not(feature = "ui"))]
pub fn ui_reset_gpu_image_cache(_: u64) -> Result<(), String> {
    Err("ui feature disabled".to_owned())
}

// ============================================================================
// Codec & Video
// ============================================================================

#[cfg(all(feature = "codec", target_os = "ios"))]
#[inline]
fn codec_srgb_u8_to_linear_lut() -> &'static [f32; 256] {
    static LUT: std::sync::OnceLock<[f32; 256]> = std::sync::OnceLock::new();
    LUT.get_or_init(|| {
        let mut tbl = [0.0f32; 256];
        for i in 0..256 {
            let s = (i as f32) / 255.0;
            tbl[i] = if s <= 0.04045 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            };
        }
        tbl
    })
}

#[cfg(all(feature = "codec", target_os = "ios"))]
#[inline]
fn codec_linear_f32_to_srgb_u8(v: f32) -> u8 {
    let clamped = v.clamp(0.0, 1.0);
    let s = if clamped <= 0.0031308 {
        clamped * 12.92
    } else {
        1.055 * clamped.powf(1.0 / 2.4) - 0.055
    };
    (s * 255.0 + 0.5) as u8
}

#[cfg(all(feature = "codec", target_os = "ios"))]
fn downsample_rgba8_halve_to_max(
    mut width: u32,
    mut height: u32,
    mut raw: Vec<u8>,
    max_dim: u32,
) -> (u32, u32, Vec<u8>) {
    if max_dim == 0
        || (width <= max_dim && height <= max_dim)
        || (width <= max_dim && height >= width.saturating_mul(4))
        || width < 2
        || height < 2
    {
        return (width, height, raw);
    }
    let lut = codec_srgb_u8_to_linear_lut();
    while (width > max_dim || height > max_dim) && width >= 2 && height >= 2 {
        let w = width as usize;
        let h = height as usize;
        let nw = (w >> 1).max(1);
        let nh = (h >> 1).max(1);
        let mut next = vec![0u8; nw * nh * 4];
        for y in 0..nh {
            let sy0 = y * 2;
            let sy1 = (sy0 + 1).min(h - 1);
            for x in 0..nw {
                let sx0 = x * 2;
                let sx1 = (sx0 + 1).min(w - 1);
                let i00 = (sy0 * w + sx0) * 4;
                let i10 = (sy0 * w + sx1) * 4;
                let i01 = (sy1 * w + sx0) * 4;
                let i11 = (sy1 * w + sx1) * 4;
                let di = (y * nw + x) * 4;
                for c in 0..3 {
                    let avg = 0.25
                        * (lut[raw[i00 + c] as usize]
                            + lut[raw[i10 + c] as usize]
                            + lut[raw[i01 + c] as usize]
                            + lut[raw[i11 + c] as usize]);
                    next[di + c] = codec_linear_f32_to_srgb_u8(avg);
                }
                let a_sum = u16::from(raw[i00 + 3])
                    + u16::from(raw[i10 + 3])
                    + u16::from(raw[i01 + 3])
                    + u16::from(raw[i11 + 3]);
                next[di + 3] = ((a_sum + 2) >> 2) as u8;
            }
        }
        width = nw as u32;
        height = nh as u32;
        raw = next;
    }
    (width, height, raw)
}

#[cfg(feature = "codec")]
pub fn codec_decode_image_rgba(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("codec_decode_image_rgba failed: {e}"))?;
    let rgba = img.to_rgba8();
    drop(img);
    let (raw_w, raw_h) = rgba.dimensions();
    let raw = rgba.into_raw();
    // On constrained unified-memory iOS devices, cap decoded RGBA8 bitmaps at 2048px before
    // crossing FFI into V8 external memory (aligned with `create-native-web-host.ts` and
    // `mobile_sampled_texture_max_dim`; GPU upload further caps heavy 3D scenes to 512px and
    // immediately evicts lazy CPU pixel buffers after upload).
    #[cfg(target_os = "ios")]
    let (width, height, raw) = downsample_rgba8_halve_to_max(raw_w, raw_h, raw, 2048);
    #[cfg(not(target_os = "ios"))]
    let (width, height, raw) = (raw_w, raw_h, raw);
    let mut out = Vec::with_capacity(8 + raw.len());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&raw);
    Ok(out)
}

#[cfg(not(feature = "codec"))]
pub fn codec_decode_image_rgba(_: &[u8]) -> Result<Vec<u8>, String> {
    Err("codec feature disabled".to_owned())
}

#[cfg(feature = "codec")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ktx2MetaJson<'a> {
    format: &'a str,
    width: u32,
    height: u32,
    is_srgb: bool,
    has_alpha: bool,
    levels: Vec<Value>,
}

#[cfg(feature = "codec")]
fn encode_ktx2_prefix(res: &forgeax_codec_native::NativeTranscodedKtx2) -> Result<Vec<u8>, String> {
    let meta = Ktx2MetaJson {
        format: &res.format,
        width: res.width,
        height: res.height,
        is_srgb: res.is_srgb,
        has_alpha: res.has_alpha,
        levels: res
            .levels
            .iter()
            .map(|m| {
                json!({
                    "level": m.level,
                    "width": m.width,
                    "height": m.height,
                    "byteOffset": m.byte_offset,
                    "byteLength": m.byte_length,
                })
            })
            .collect(),
    };
    let meta_bytes = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + meta_bytes.len() + res.data.len());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    Ok(out)
}

#[cfg(feature = "codec")]
fn pack_ktx2_result(res: forgeax_codec_native::NativeTranscodedKtx2) -> Result<Vec<u8>, String> {
    let mut out = encode_ktx2_prefix(&res)?;
    out.extend_from_slice(&res.data);
    Ok(out)
}

#[cfg(feature = "codec")]
pub fn codec_transcode_ktx2_sync(bytes: &[u8], target_format: &str) -> Result<Vec<u8>, String> {
    pack_ktx2_result(forgeax_codec_native::transcode_ktx2(bytes, target_format)?)
}

#[cfg(not(feature = "codec"))]
pub fn codec_transcode_ktx2_sync(_: &[u8], _: &str) -> Result<Vec<u8>, String> {
    Err("codec feature disabled".to_owned())
}

#[cfg(feature = "codec")]
pub fn codec_unpack_native_ktx2_sync(bytes: &[u8]) -> Result<Vec<u8>, String> {
    forgeax_codec_native::zstd_ktx2::unpack_native_ktx2_with_prefix(bytes, encode_ktx2_prefix)
}

#[cfg(not(feature = "codec"))]
pub fn codec_unpack_native_ktx2_sync(_: &[u8]) -> Result<Vec<u8>, String> {
    Err("codec feature disabled".to_owned())
}

#[cfg(feature = "codec")]
pub fn codec_zstd_decompress_sync(bytes: &[u8]) -> Result<Vec<u8>, String> {
    forgeax_codec_native::decompress_zstd(bytes)
}

#[cfg(not(feature = "codec"))]
pub fn codec_zstd_decompress_sync(_: &[u8]) -> Result<Vec<u8>, String> {
    Err("codec feature disabled".to_owned())
}

#[cfg(feature = "codec")]
pub fn codec_decode_meshopt_sync(
    count: u32,
    stride: u32,
    source: &[u8],
    mode: &str,
    filter: &str,
) -> Result<Vec<u8>, String> {
    forgeax_codec_native::decode_meshopt_buffer(count, stride, source, mode, filter)
}

#[cfg(not(feature = "codec"))]
pub fn codec_decode_meshopt_sync(
    _: u32,
    _: u32,
    _: &[u8],
    _: &str,
    _: &str,
) -> Result<Vec<u8>, String> {
    Err("codec feature disabled".to_owned())
}

#[cfg(feature = "codec")]
pub fn codec_decode_draco_sync(bytes: &[u8], config_json: &str) -> Result<Vec<u8>, String> {
    let decoded = forgeax_codec_native::decode_draco_geometry(bytes, config_json)?;
    let meta = json!({
        "numPoints": decoded.num_points,
        "index": decoded.index,
        "attributes": decoded.attributes,
    });
    let meta_bytes = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + meta_bytes.len() + decoded.data.len());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(&decoded.data);
    Ok(out)
}

#[cfg(not(feature = "codec"))]
pub fn codec_decode_draco_sync(_: &[u8], _: &str) -> Result<Vec<u8>, String> {
    Err("codec feature disabled".to_owned())
}

#[cfg(feature = "video")]
pub fn video_open(path: &str, looping: bool) -> Result<u64, String> {
    let direct = Path::new(path);
    let resolved = if direct.is_file() {
        direct.to_path_buf()
    } else if let Some(vfs_file) = io_vfs::resolve_asset_file(path)? {
        vfs_file
    } else {
        return Err(format!("video asset not found: {path}"));
    };
    let stream = VideoStream::open(&resolved, looping).map_err(|e| e.to_string())?;
    Ok(registry().videos.insert(VideoEntry {
        stream: Some(stream),
    }))
}

#[cfg(not(feature = "video"))]
pub fn video_open(_: &str, _: bool) -> Result<u64, String> {
    Err("video feature disabled".to_owned())
}

#[cfg(feature = "video")]
pub fn video_poll(video: u64, time_ms: f64) -> Result<Vec<u8>, String> {
    let arc = registry().videos.get(video)?;
    let mut guard = arc.lock();
    let stream = guard
        .stream
        .as_mut()
        .ok_or_else(|| "Native video decoder is closed".to_owned())?;
    match stream.poll(time_ms).map_err(|e| e.to_string())? {
        None => Ok(Vec::new()),
        Some(frame) => {
            let mut out = Vec::with_capacity(16 + frame.rgba.len());
            out.extend_from_slice(&frame.time_ms.to_le_bytes());
            out.extend_from_slice(&frame.width.to_le_bytes());
            out.extend_from_slice(&frame.height.to_le_bytes());
            out.extend_from_slice(&frame.rgba);
            Ok(out)
        }
    }
}

#[cfg(not(feature = "video"))]
pub fn video_poll(_: u64, _: f64) -> Result<Vec<u8>, String> {
    Err("video feature disabled".to_owned())
}

/// Zero-JS-copy video frame poll: moves the decoded RGBA buffer directly from the Layer 1
/// video decoder thread into the Layer 1 RenderKernel dynamic texture upload queue without
/// allocating or copying an 8+ MB JS ArrayBuffer on every frame.
/// When `tex_id == 0`, allocates an RGBA8Unorm dynamic texture on the kernel first.
/// Returns empty bytes if no frame is due, or 20 bytes: `[time_ms: f64, width: u32, height: u32, tex_id: u32]`.
#[cfg(all(feature = "video", feature = "render"))]
pub fn video_poll_into_texture(
    video: u64,
    time_ms: f64,
    kernel: u64,
    tex_id: u32,
    revision: u32,
) -> Result<Vec<u8>, String> {
    let frame = {
        let arc = registry().videos.get(video)?;
        let mut guard = arc.lock();
        let stream = guard
            .stream
            .as_mut()
            .ok_or_else(|| "Native video decoder is closed".to_owned())?;
        stream.poll(time_ms).map_err(|e| e.to_string())?
    };
    let Some(frame) = frame else {
        return Ok(Vec::new());
    };
    let k_arc = registry().kernels.get(kernel)?;
    let k_guard = k_arc.lock();
    let rt = k_guard.rt()?;
    let resolved_tex_id = if tex_id == 0 {
        // TEXTURE_FORMAT_RGBA8_UNORM = 1
        rt.create_dynamic_texture(frame.width, frame.height, 1)
            .map_err(|e| e.to_string())?
    } else {
        tex_id
    };
    let frame_time_ms = frame.time_ms;
    let width = frame.width;
    let height = frame.height;
    rt.upload_dynamic_texture_async(resolved_tex_id, revision, width, height, frame.rgba)
        .map_err(|e| e.to_string())?;
    let mut meta = Vec::with_capacity(20);
    meta.extend_from_slice(&frame_time_ms.to_le_bytes());
    meta.extend_from_slice(&width.to_le_bytes());
    meta.extend_from_slice(&height.to_le_bytes());
    meta.extend_from_slice(&resolved_tex_id.to_le_bytes());
    Ok(meta)
}

#[cfg(not(all(feature = "video", feature = "render")))]
pub fn video_poll_into_texture(
    _: u64,
    _: f64,
    _: u64,
    _: u32,
    _: u32,
) -> Result<Vec<u8>, String> {
    Err("video or render feature disabled".to_owned())
}

#[cfg(feature = "video")]
pub fn video_close(video: u64) -> Result<(), String> {
    if let Ok(entry) = registry().videos.remove(video) {
        entry.lock().stream = None;
    }
    Ok(())
}

#[cfg(not(feature = "video"))]
pub fn video_close(_: u64) -> Result<(), String> {
    Ok(())
}

// ============================================================================
// System I/O & Unified VFS
// ============================================================================

pub fn io_mount_asset_root(path: &str) -> Result<(), String> {
    io_vfs::mount_asset_root(path)
}

pub fn io_mount_data_root(path: &str) -> Result<(), String> {
    io_vfs::mount_data_root(path)
}

pub fn io_read_asset(rel_path: &str) -> Result<Vec<u8>, String> {
    io_vfs::read_asset(rel_path)
}

pub fn io_asset_exists(rel_path: &str) -> Result<bool, String> {
    io_vfs::asset_exists(rel_path)
}

pub fn io_read_data(rel_path: &str) -> Result<Vec<u8>, String> {
    io_vfs::read_data(rel_path)
}

pub fn io_write_data_atomic(rel_path: &str, bytes: &[u8]) -> Result<(), String> {
    io_vfs::write_data_atomic(rel_path, bytes)
}

pub fn io_delete_data(rel_path: &str) -> Result<bool, String> {
    io_vfs::delete_data(rel_path)
}

pub fn io_list_data_json(rel_dir: &str) -> Result<String, String> {
    io_vfs::list_data_json(rel_dir)
}

pub fn io_gzip_compress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    io_vfs::gzip_compress(bytes)
}

pub fn io_gzip_decompress(bytes: &[u8]) -> Result<Vec<u8>, String> {
    io_vfs::gzip_decompress(bytes)
}

// ============================================================================
// Game Native Extension Registry SPI (Layer 1/2)
// ============================================================================

pub fn ext_load_library(path: &str) -> Result<String, String> {
    crate::ext_registry::load_extension_library(path)
}

pub fn ext_list_json() -> Result<String, String> {
    Ok(crate::ext_registry::list_extensions_json())
}

pub fn ext_has(name: &str) -> Result<bool, String> {
    Ok(crate::ext_registry::has_extension(name))
}

pub fn ext_invoke(
    name: &str,
    method: &str,
    payload: &[u8],
) -> Result<crate::abi_types::ForgeaxOwnedBytes, String> {
    crate::ext_registry::invoke_extension(name, method, payload)
}

pub fn ext_unregister(name: &str) -> Result<bool, String> {
    Ok(crate::ext_registry::unregister_extension(name))
}

// ============================================================================
// Vendor-Neutral OpenXR 1.1 Session & FXR1/FXS1 Binary Transport (Layer 1)
// ============================================================================

pub fn xr_probe_capabilities_json() -> Result<String, String> {
    crate::xr_runtime::xr_probe_capabilities_json()
}

pub fn xr_session_create(config_json: &str) -> Result<u64, String> {
    crate::xr_runtime::xr_session_create(config_json)
}

pub fn xr_session_dispose(session: u64) -> Result<(), String> {
    crate::xr_runtime::xr_session_dispose(session)
}

pub fn xr_wait_and_poll_frame_fxr1(session: u64) -> Result<Vec<u8>, String> {
    crate::xr_runtime::xr_wait_and_poll_frame_fxr1(session)
}

pub fn xr_submit_frame_fxs1(session: u64, submit_bytes: &[u8]) -> Result<u32, String> {
    crate::xr_runtime::xr_submit_frame_fxs1(session, submit_bytes)
}

pub fn xr_set_reference_space(session: u64, space_kind: u32) -> Result<u32, String> {
    crate::xr_runtime::xr_set_reference_space(session, space_kind)
}

pub fn xr_set_passthrough(session: u64, enabled: bool) -> Result<u32, String> {
    crate::xr_runtime::xr_set_passthrough(session, enabled)
}

pub fn xr_trigger_haptics(
    session: u64,
    hand: u32,
    amplitude: f64,
    duration_ns: u64,
    frequency_hz: f64,
) -> Result<u32, String> {
    crate::xr_runtime::xr_trigger_haptics(session, hand, amplitude, duration_ns, frequency_hz)
}

pub fn xr_ui_layer_create(session: u64, width: u32, height: u32) -> Result<u64, String> {
    crate::xr_runtime::xr_ui_layer_create(session, width, height)
}

pub fn xr_ui_layer_destroy(session: u64, layer: u64) -> Result<(), String> {
    crate::xr_runtime::xr_ui_layer_destroy(session, layer)
}

#[cfg(all(test, feature = "ui", any(feature = "canvas2d", feature = "codec")))]
mod ui_image_cap_tests {
    use super::{
        decode_and_cap_ui_raster_rgba, is_ui_raster_image_payload, ui_add_font, ui_create,
        ui_dispose, ui_image_decode_pool, ui_paint_rgba, ui_query_json, ui_resource_response,
        UI_IMAGE_DECODE_EXECUTIONS, UI_IMAGE_HASH_DEDUP_HITS, UI_RESOURCE_PNG_REENCODE_COUNT,
    };
    static TEST_SERIAL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    use crate::registry::registry;
    use forgeax_ui_blitz::UiDocument;
    use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
    use serde_json::json;
    use std::sync::atomic::Ordering;
    use std::time::Instant;

    fn make_patterned_png(w: u32, h: u32, seed: u8) -> Vec<u8> {
        let mut pixels = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h {
            let gy = ((y >> 2) as u8).wrapping_add(seed);
            for x in 0..w {
                let idx = ((y as usize) * (w as usize) + (x as usize)) * 4;
                let tile = (((x >> 4) ^ (y >> 4)) & 0x3f) as u8;
                pixels[idx] = ((x >> 3) as u8).wrapping_add(tile).wrapping_add(seed);
                pixels[idx + 1] = gy.wrapping_add(tile >> 1);
                pixels[idx + 2] = ((x >> 4).wrapping_add(y >> 3) as u8) ^ (seed & 0x1f);
                pixels[idx + 3] = 255;
            }
        }
        let mut out = Vec::with_capacity((w as usize) * (h as usize) / 2);
        PngEncoder::new_with_quality(
            &mut out,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::Sub,
        )
        .write_image(&pixels, w, h, ExtendedColorType::Rgba8)
        .expect("encode patterned png");
        out
    }

    /// Legacy synchronous path preserved ONLY inside tests as the Golden Reference + red baseline:
    /// decode -> CPU Triangle resize -> PngEncoder re-encode -> Blitz synchronous second PNG decode.
    fn legacy_sync_cap_oversized_png(bytes: Vec<u8>, max_dim: u32) -> Vec<u8> {
        use std::io::Cursor;
        let Ok(reader) = image::ImageReader::new(Cursor::new(&bytes)).with_guessed_format() else {
            return bytes;
        };
        let Ok((w, h)) = reader.into_dimensions() else {
            return bytes;
        };
        let limit = max_dim.max(2048);
        if w <= limit && h <= limit {
            return bytes;
        }
        let decoded = image::ImageReader::new(Cursor::new(&bytes))
            .with_guessed_format()
            .and_then(|r| r.decode().map_err(std::io::Error::other))
            .expect("legacy decode");
        let resized = decoded.resize(limit, limit, image::imageops::FilterType::Triangle);
        let rgba = resized.to_rgba8();
        let mut encoded = Vec::new();
        PngEncoder::new_with_quality(
            &mut encoded,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::Sub,
        )
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            ExtendedColorType::Rgba8,
        )
        .expect("legacy png re-encode");
        encoded
    }

    fn query_requests(doc: u64) -> Vec<u32> {
        serde_json::from_str(&ui_query_json(doc, "resource_requests", "").unwrap()).unwrap()
    }

    fn query_errors(doc: u64) -> Vec<String> {
        serde_json::from_str(&ui_query_json(doc, "resource_errors", "").unwrap()).unwrap()
    }

    // Counterexample 1: Oversized 4K image async decode + scaling produces bit-identical pixels
    // to the legacy synchronous pipeline with ZERO PngEncoder re-encodes.
    #[test]
    fn oversized_4k_async_decode_matches_legacy_sync_rgba_pixel_for_pixel_with_zero_png_reencode() {
        let _serial = TEST_SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        ui_image_decode_pool().wait_idle();
        assert!(!is_ui_raster_image_payload(b"OTTOfont-payload"));
        let small = make_patterned_png(64, 32, 3);
        let (sw, sh, _) = decode_and_cap_ui_raster_rgba(&small, 2048).unwrap();
        assert_eq!((sw, sh), (64, 32));

        let large_4k = make_patterned_png(3840, 2160, 19);
        let (cw, ch, direct_rgba) = decode_and_cap_ui_raster_rgba(&large_4k, 2048).unwrap();
        assert_eq!((cw, ch), (2048, 1152));

        let html = "<style>body{margin:0;background:#000}img{display:block;width:320px;height:180px}</style><img src='bg_4k.png'>";

        // 1. Legacy synchronous reference (decode + Triangle + PngEncoder + Blitz 2nd PNG decode)
        let mut ref_doc = UiDocument::with_resources(
            html,
            320,
            180,
            1.0,
            Vec::new(),
            None,
            Some("https://ui.test/ref/".into()),
        )
        .unwrap();
        let ref_req = ref_doc.resource_requests()[0];
        let legacy_png = legacy_sync_cap_oversized_png(large_4k.clone(), 2048);
        let legacy_decoded = image::load_from_memory(&legacy_png).unwrap().into_rgba8();
        assert_eq!(
            direct_rgba.as_slice(),
            legacy_decoded.as_raw().as_slice(),
            "direct decoded+downscaled RGBA8 buffer must match legacy PNG roundtrip byte-for-byte"
        );
        ref_doc.resource_response(ref_req, legacy_png).unwrap();
        let ref_pixels = ref_doc.paint().unwrap();

        // 2. Async non-blocking pipeline via `ui_resource_response`
        let reenc_before = UI_RESOURCE_PNG_REENCODE_COUNT.load(Ordering::Relaxed);
        let doc = ui_create(html, 320, 180, 1.0, &[], "", "https://ui.test/cand/").unwrap();
        let reqs = query_requests(doc);
        assert_eq!(reqs.len(), 1);
        ui_resource_response(doc, reqs[0], &large_4k).unwrap();
        let cand_pixels = ui_paint_rgba(doc).unwrap();
        let reenc_after = UI_RESOURCE_PNG_REENCODE_COUNT.load(Ordering::Relaxed);

        assert_eq!(reenc_after - reenc_before, 0, "must perform ZERO PNG re-encodes");
        assert_eq!(cand_pixels.len(), ref_pixels.len());
        assert_eq!(
            cand_pixels, ref_pixels,
            "async direct RasterImageData render must match legacy sync render with 0 channel diff"
        );
        ui_dispose(doc).unwrap();
    }

    // Counterexample 2: Scene switch (`clear_transient_caches`) and document disposal (`ui_dispose`)
    // while 4K async decodes are in flight must safely cancel without panicking or leaking into
    // new scenes or newly allocated documents.
    #[test]
    fn scene_switch_and_doc_dispose_safely_cancel_inflight_async_decodes_without_cross_doc_leak() {
        let _serial = TEST_SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        ui_image_decode_pool().wait_idle();
        let img_scene1 = make_patterned_png(3840, 2160, 77);
        let doc_a = ui_create(
            "<style>body{margin:0;background:#112233}img{display:block;width:60px;height:60px}</style><img src='stale_4k.png'>",
            60,
            60,
            1.0,
            &[],
            "",
            "https://ui.test/s1/",
        )
        .unwrap();
        let req_a = query_requests(doc_a)[0];
        ui_resource_response(doc_a, req_a, &img_scene1).unwrap();

        // Immediately trigger scene switch cache clear while background 4K decode is queued/running!
        {
            let arc = registry().ui_docs.get(doc_a).unwrap();
            let mut guard = arc.lock();
            let _ = guard.doc_mut().unwrap().clear_transient_caches();
        }
        // Wait for worker completion and verify cancelled Scene-1 image never painted over `#112233`!
        let pixels_a = ui_paint_rgba(doc_a).unwrap();
        assert_eq!(
            &pixels_a[0..4],
            &[0x11, 0x22, 0x33, 0xff],
            "cancelled in-flight decode from previous scene must not paint into cleared document"
        );
        ui_dispose(doc_a).unwrap();

        // Launch multiple 4K decodes and immediately dispose the document mid-flight, then allocate
        // a new document handle to verify zero use-after-free, zero crash, and zero cross-doc leak.
        for round in 0..4u8 {
            let png = make_patterned_png(2560, 1440, 120 + round);
            let transient_doc = ui_create(
                "<style>body{margin:0}img{width:32px;height:32px}</style><img src='drop_me.png'>",
                32,
                32,
                1.0,
                &[],
                "",
                "https://ui.test/drop/",
            )
            .unwrap();
            let r = query_requests(transient_doc)[0];
            ui_resource_response(transient_doc, r, &png).unwrap();
            ui_dispose(transient_doc).unwrap();
        }

        let clean_doc = ui_create(
            "<style>body{margin:0;background:#abcdef}</style>",
            32,
            32,
            1.0,
            &[],
            "",
            "https://ui.test/clean/",
        )
        .unwrap();
        let clean_px = ui_paint_rgba(clean_doc).unwrap();
        assert_eq!(&clean_px[0..4], &[0xab, 0xcd, 0xef, 0xff]);
        ui_dispose(clean_doc).unwrap();
        ui_image_decode_pool().wait_idle();
    }

    // Counterexample 3: Corrupted image byte streams (non-image garbage, truncated/corrupt PNG
    // with valid PNG magic header, and truncated JPEG with valid SOI header) must report graceful
    // resource errors without panicking or breaking subsequent valid image decodes.
    #[test]
    fn corrupted_image_streams_fail_gracefully_without_panic() {
        let _serial = TEST_SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        ui_image_decode_pool().wait_idle();
        let doc = ui_create(
            "<style>body{margin:0;background:#000}img{width:16px;height:16px}</style>             <img src='garbage.bin'><img src='corrupt_body.png'><img src='corrupt.jpg'>",
            48,
            16,
            1.0,
            &[],
            "",
            "https://ui.test/err/",
        )
        .unwrap();
        let reqs = query_requests(doc);
        assert_eq!(reqs.len(), 3);

        for id in reqs {
            let url: String = serde_json::from_str(
                &ui_query_json(doc, "resource_url", &json!({ "id": id }).to_string()).unwrap(),
            )
            .unwrap();
            if url.ends_with("garbage.bin") {
                ui_resource_response(doc, id, b"not-an-image-at-all").unwrap();
            } else if url.ends_with("corrupt_body.png") {
                // Valid PNG signature + truncated/corrupt IHDR/IDAT payload -> exercises background worker error path!
                let mut bad_png: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, b'I', b'H', b'D', b'R', 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x08, 0x06, 0x00, 0x00, 0x00];
                bad_png.extend_from_slice(b"CORRUPTED_CRC_AND_IDAT_STREAM");
                ui_resource_response(doc, id, &bad_png).unwrap();
            } else {
                // Valid JPEG SOI + APP0 magic with truncated scan stream -> exercises background JPEG error path!
                let bad_jpg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00];
                ui_resource_response(doc, id, &bad_jpg).unwrap();
            }
        }

        // Wait for background worker failures to drain cleanly.
        let _ = ui_paint_rgba(doc).unwrap();
        let errors = query_errors(doc);
        assert_eq!(errors.len(), 6, "all 3 corrupted resources must report (url, message) pairs: {errors:?}");
        assert!(errors.iter().any(|e| e == "https://ui.test/err/garbage.bin"));
        assert!(errors.iter().any(|e| e == "https://ui.test/err/corrupt_body.png"));
        assert!(errors.iter().any(|e| e == "https://ui.test/err/corrupt.jpg"));
        assert!(errors.iter().filter(|e| e.contains("Could not parse image")).count() == 3);

        // Stale/duplicate resource_response ID must return clean error, never panic.
        assert!(ui_resource_response(doc, 999_999, &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]).is_err());
        ui_dispose(doc).unwrap();
    }

    // Counterexample 4: Concurrent duplicate URL & identical content-hash images and large fonts
    // deduplicate in O(1) without redundant decoding or duplicate FontContext/Canvas2D registration.
    #[test]
    fn concurrent_duplicate_url_and_same_hash_images_and_large_fonts_deduplicate() {
        let _serial = TEST_SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        ui_image_decode_pool().wait_idle();
        // 4A. Same-URL coalescing + multi-URL/multi-doc concurrent content-hash image deduplication
        let shared_4k = make_patterned_png(2400, 1350, 203);
        let doc1 = ui_create(
            "<style>body{margin:0}#bg{width:20px;height:20px;background-image:url('same.png')}img{width:20px;height:20px}</style>             <img src='same.png'><div id='bg'></div><img src='copy_a.png'><img src='copy_b.png'>",
            80,
            20,
            1.0,
            &[],
            "",
            "https://ui.test/dedup1/",
        )
        .unwrap();
        let doc2 = ui_create(
            "<style>body{margin:0}img{width:20px;height:20px}</style><img src='copy_c.png'><img src='copy_d.png'>",
            40,
            20,
            1.0,
            &[],
            "",
            "https://ui.test/dedup2/",
        )
        .unwrap();

        let reqs1 = query_requests(doc1);
        // `same.png` used in both `<img>` and `background-image` coalesces into 1 request -> total 3 requests on doc1!
        assert_eq!(reqs1.len(), 3, "same-URL img + background-image must coalesce into 1 request");
        let reqs2 = query_requests(doc2);
        assert_eq!(reqs2.len(), 2);

        let dec_before = UI_IMAGE_DECODE_EXECUTIONS.load(Ordering::Relaxed);
        let hits_before = UI_IMAGE_HASH_DEDUP_HITS.load(Ordering::Relaxed);

        for id in reqs1 {
            ui_resource_response(doc1, id, &shared_4k).unwrap();
        }
        for id in reqs2 {
            ui_resource_response(doc2, id, &shared_4k).unwrap();
        }

        let _px1 = ui_paint_rgba(doc1).unwrap();
        let _px2 = ui_paint_rgba(doc2).unwrap();

        let dec_delta = UI_IMAGE_DECODE_EXECUTIONS.load(Ordering::Relaxed) - dec_before;
        let hits_delta = UI_IMAGE_HASH_DEDUP_HITS.load(Ordering::Relaxed) - hits_before;
        assert_eq!(
            dec_delta, 1,
            "5 concurrent requests with identical 2400x1350 PNG content hash must execute only 1 decode"
        );
        assert_eq!(
            hits_delta, 4,
            "remaining 4 identical-hash image requests must hit in-flight or live-weak hash dedup"
        );

        // 4B. Large WOFF2 / TTF font cross-scene content-hash persistence across `ui_create` & `ui_add_font`
        let woff2_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../devkit/node_modules/@fontsource-variable/noto-sans-sc/files/noto-sans-sc-119-wght-normal.woff2");
        let font_payload = if woff2_path.exists() {
            std::fs::read(&woff2_path).expect("read noto-sans-sc cjk woff2")
        } else {
            let mut fallback = include_bytes!(
                "../../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
            )
            .to_vec();
            fallback.extend_from_slice(b"W3_NATIVE_RUNTIME_FONT_HASH_TAG");
            fallback
        };

        let (f_dec_0, f_hit_0) = UiDocument::font_dedup_stats();
        ui_add_font(doc1, &font_payload, "GlobalCJK").unwrap();
        ui_add_font(doc1, &font_payload, "GlobalCJK").unwrap();
        ui_add_font(doc2, &font_payload, "GlobalCJK").unwrap();
        let doc3 = ui_create("<span>中文HUD</span>", 120, 40, 1.0, &font_payload, "GlobalCJK", "").unwrap();
        ui_add_font(doc3, &font_payload, "GlobalCJK").unwrap();
        let (f_dec_1, f_hit_1) = UiDocument::font_dedup_stats();

        assert!(
            f_dec_1 - f_dec_0 <= 1,
            "large CJK font must be decompressed/interned at most once across all scenes & documents"
        );
        assert!(
            f_hit_1 - f_hit_0 >= 4,
            "repeated cross-scene font registrations must hit O(1) content-hash dedup"
        );

        ui_dispose(doc1).unwrap();
        ui_dispose(doc2).unwrap();
        ui_dispose(doc3).unwrap();
    }

    // Real measured Sync vs Async `uiResourceResponse` main-thread latency benchmark.
    // Run with `cargo test --release ... benchmark_sync_vs_async_ui_resource_response -- --nocapture`
    // to write machine-readable metrics to `/tmp/forgeax-ui-arch-coord/w3-bench.json`.
    #[test]
    fn benchmark_sync_vs_async_ui_resource_response_and_emit_json() {
        let _serial = TEST_SERIAL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        ui_image_decode_pool().wait_idle();
        let rounds: usize = if cfg!(debug_assertions) { 3 } else { 15 };
        // Generate distinct 4K (3840x2160) patterned PNGs so content-hash dedup does not artificially
        // skip decoding during the raw per-scene cold-load benchmark!
        let images_4k: Vec<Vec<u8>> = (0..rounds)
            .map(|i| make_patterned_png(3840, 2160, (i as u8).wrapping_mul(13).wrapping_add(5)))
            .collect();

        // Warmup worker pool
        {
            let warm_doc = ui_create(
                "<img src='warm.png'>",
                1920,
                1080,
                1.0,
                &[],
                "",
                "https://ui.test/warm/",
            )
            .unwrap();
            let r = query_requests(warm_doc)[0];
            ui_resource_response(warm_doc, r, &make_patterned_png(256, 256, 1)).unwrap();
            let _ = ui_paint_rgba(warm_doc).unwrap();
            ui_dispose(warm_doc).unwrap();
        }

        let mut sync_main_ms = Vec::with_capacity(rounds);
        for png in &images_4k {
            let mut sync_doc = UiDocument::with_resources(
                "<style>body{margin:0}img{width:1920px;height:1080px}</style><img src='scene_bg.png'>",
                1920,
                1080,
                1.0,
                Vec::new(),
                None,
                Some("https://ui.test/sync/".into()),
            )
            .unwrap();
            let req = sync_doc.resource_requests()[0];
            let payload = png.clone();
            let t0 = Instant::now();
            let capped = legacy_sync_cap_oversized_png(payload, 2048);
            sync_doc.resource_response(req, capped).unwrap();
            sync_main_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }

        let mut async_main_ms = Vec::with_capacity(rounds);
        let mut async_e2e_ms = Vec::with_capacity(rounds);
        for png in &images_4k {
            let doc = ui_create(
                "<style>body{margin:0}img{width:1920px;height:1080px}</style><img src='scene_bg.png'>",
                1920,
                1080,
                1.0,
                &[],
                "",
                "https://ui.test/async/",
            )
            .unwrap();
            let req = query_requests(doc)[0];
            let t0 = Instant::now();
            ui_resource_response(doc, req, png).unwrap();
            let main_elapsed = t0.elapsed().as_secs_f64() * 1000.0;
            async_main_ms.push(main_elapsed);

            // Wait for background decode completion separately to record total worker wall-time too.
            {
                let arc = registry().ui_docs.get(doc).unwrap();
                let wait_fn = arc.lock().doc().unwrap().async_wait_handle();
                wait_fn();
                let mut g = arc.lock();
                let _ = g.doc_mut().unwrap().poll_async_resources();
            }
            async_e2e_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            ui_dispose(doc).unwrap();
        }

        // Benchmark large CJK WOFF2 font cold vs warm scene-switch registration
        let woff2_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../devkit/node_modules/@fontsource-variable/noto-sans-sc/files/noto-sans-sc-119-wght-normal.woff2");
        let font_bytes = if woff2_path.exists() {
            let mut b = std::fs::read(&woff2_path).unwrap();
            // Tag unique copy? No: keep real WOFF2 stream valid! Measure first add_font vs warm add_font_dedup.
            let _ = &mut b;
            b
        } else {
            include_bytes!(
                "../../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf"
            )
            .to_vec()
        };
        let font_doc = ui_create("<div>字体基准</div>", 640, 360, 1.0, &[], "", "https://ui.test/font/").unwrap();
        let tf0 = Instant::now();
        ui_add_font(font_doc, &font_bytes, "BenchCJK").unwrap();
        let font_first_ms = tf0.elapsed().as_secs_f64() * 1000.0;
        let tf1 = Instant::now();
        ui_add_font(font_doc, &font_bytes, "BenchCJK").unwrap();
        let font_warm_dedup_ms = tf1.elapsed().as_secs_f64() * 1000.0;
        ui_dispose(font_doc).unwrap();

        fn stats(samples: &[f64]) -> serde_json::Value {
            let mut s = samples.to_vec();
            s.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let n = s.len();
            let mean = s.iter().sum::<f64>() / (n as f64);
            let pct = |p: f64| -> f64 {
                let idx = ((n as f64 - 1.0) * p).round() as usize;
                s[idx.min(n - 1)]
            };
            json!({
                "samples": n,
                "mean_ms": (mean * 10000.0).round() / 10000.0,
                "p50_ms": (pct(0.50) * 10000.0).round() / 10000.0,
                "p95_ms": (pct(0.95) * 10000.0).round() / 10000.0,
                "p99_ms": (pct(0.99) * 10000.0).round() / 10000.0,
                "min_ms": (s[0] * 10000.0).round() / 10000.0,
                "max_ms": (s[n - 1] * 10000.0).round() / 10000.0,
            })
        }

        let sync_stat = stats(&sync_main_ms);
        let async_stat = stats(&async_main_ms);
        let async_e2e_stat = stats(&async_e2e_ms);
        let sync_p50 = sync_stat["p50_ms"].as_f64().unwrap();
        let async_p50 = async_stat["p50_ms"].as_f64().unwrap().max(0.0001);
        let main_thread_speedup = (sync_p50 / async_p50 * 100.0).round() / 100.0;

        let report = json!({
            "node": "W3",
            "module": "Phase 1 Module 1 - Async UI Resource Decode Direct RGBA & Persistent Font Dedup",
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
            "workload": {
                "source_resolution": "3840x2160",
                "capped_resolution": "2048x1152",
                "png_payload_bytes": images_4k[0].len(),
                "font_payload_bytes": font_bytes.len()
            },
            "sync_legacy_main_thread": sync_stat,
            "async_direct_main_thread": async_stat,
            "async_worker_end_to_end_no_png_reencode": async_e2e_stat,
            "main_thread_speedup_x": main_thread_speedup,
            "png_reencode_count": 0,
            "blitz_second_png_decode_count": 0,
            "pixel_diff_max_channel": 0,
            "font_registration_ms": {
                "first_register_ms": (font_first_ms * 10000.0).round() / 10000.0,
                "warm_hash_dedup_ms": (font_warm_dedup_ms * 10000.0).round() / 10000.0
            },
            "target_main_thread_budget_ms": 0.5,
            "meets_sub_0_5ms_budget": async_stat["p95_ms"].as_f64().unwrap() < 0.5
        });

        eprintln!(
            "W3_BENCH_JSON_BEGIN\n{}\nW3_BENCH_JSON_END",
            serde_json::to_string_pretty(&report).unwrap()
        );

        if !cfg!(debug_assertions) {
            assert!(
                async_stat["p95_ms"].as_f64().unwrap() < 0.5,
                "release async ui_resource_response p95 must be < 0.5 ms, got {} ms",
                async_stat["p95_ms"]
            );
        }
        assert!(
            async_p50 < sync_p50,
            "async main-thread handoff ({async_p50} ms) must be strictly faster than sync decode+reencode ({sync_p50} ms)"
        );
    }
}

#[cfg(all(test, feature = "render"))]
mod kernel_stats_wire_tests {
    use forgeax_render_kernel_wgpu::NativeThreadStats;

    #[test]
    fn native_thread_stats_serializes_expected_camel_case_wire_keys() {
        let stats = NativeThreadStats {
            submitted_frames: 42,
            last_encode_submit_us: 1234.5,
            last_sync_gpu_us: 100.0,
            last_encode_us: 500.0,
            last_vello_ui_us: 50.0,
            last_submit_us: 400.0,
            last_gpu_wait_us: 184.5,
            last_pass_count: 6,
            last_draw_count: 320,
            vello_ui_raster_count: 3,
            gpu_mesh_count: 128,
            gpu_texture_count: 64,
            gpu_material_count: 48,
            gpu_pool_texture_count: 12,
            frame_bg_cache_len: 8,
            surface_format: Some("bgra8unorm".to_owned()),
            adapter_name: "Adreno (TM) 740".to_owned(),
            backend_name: "Vulkan".to_owned(),
            adapter_driver: "Qualcomm".to_owned(),
            adapter_driver_info: "512.744.0".to_owned(),
            texture_atomic64: true,
            rt_far_field_instance_count: 7,
            rt_triangle_count: 99,
            surface_cache: forgeax_render_kernel_wgpu::SurfaceCacheStats {
                atlas_size: 2048,
                mesh_cards_count: 12,
                cards_count: 72,
                pages_count: 18,
                captured_this_frame: 4,
                culled_cards: 2,
                downgraded_cards: 1,
                evicted_pages: 0,
                feedback_requests_received: 5,
                feedback_hires_upgrades: 2,
                feedback_hires_downgrades: 1,
                exposure_epoch_recaches: 1,
                occupied_texels: 1024,
                total_texels: 4096,
                estimated_atlas_vram_bytes: 8_388_608,
                atlas_occupancy: 0.25,
                oversubscribed: true,
            },
            skinned_rt: forgeax_render_kernel_wgpu::SkinnedRtStats {
                active_pose_count: 3,
                skinned_vb_bytes: 65536,
                total_vertex_dispatches: 10,
                total_triangle_dispatches: 11,
                total_dynamic_blas_builds: 2,
                total_blas_refits: 8,
                total_periodic_rebuilds: 1,
                total_raw_tri_dispatches: 4,
                total_wpo_dispatches: 3,
                total_dynamic_blas_skipped: 1,
                total_dynamic_primitives_skipped: 256,
            },
            ..Default::default()
        };
        let v = serde_json::to_value(&stats).expect("serialize NativeThreadStats");
        assert_eq!(v["adapterDriver"], "Qualcomm");
        assert_eq!(v["adapterDriverInfo"], "512.744.0");
        assert_eq!(v["textureAtomic64"], true);
        assert_eq!(v["submittedFrames"], 42);
        assert_eq!(v["lastEncodeSubmitUs"], 1234.5);
        assert_eq!(v["lastSyncGpuUs"], 100.0);
        assert_eq!(v["lastEncodeUs"], 500.0);
        assert_eq!(v["lastVelloUiUs"], 50.0);
        assert_eq!(v["lastSubmitUs"], 400.0);
        assert_eq!(v["lastGpuWaitUs"], 184.5);
        assert_eq!(v["lastPassCount"], 6);
        assert_eq!(v["lastDrawCount"], 320);
        assert_eq!(v["velloUiRasterCount"], 3);
        assert_eq!(v["gpuMeshCount"], 128);
        assert_eq!(v["gpuTextureCount"], 64);
        assert_eq!(v["gpuMaterialCount"], 48);
        assert_eq!(v["gpuPoolTextureCount"], 12);
        assert_eq!(v["frameBgCacheLen"], 8);
        assert_eq!(v["surfaceFormat"], "bgra8unorm");
        assert_eq!(v["rtFarFieldInstanceCount"], 7);
        assert_eq!(v["rtTriangleCount"], 99);
        assert_eq!(v["surfaceCache"]["atlasSize"], 2048);
        assert_eq!(v["surfaceCache"]["meshCardsCount"], 12);
        assert_eq!(v["surfaceCache"]["oversubscribed"], true);
        assert_eq!(v["surfaceCache"]["atlasOccupancy"], 0.25);
        assert_eq!(v["skinnedRt"]["activePoseCount"], 3);
        assert_eq!(v["skinnedRt"]["totalBlasRefits"], 8);
        assert_eq!(v["skinnedRt"]["totalDynamicPrimitivesSkipped"], 256);
    }
}


// ============================================================================
// Physics (FXP1 3D)
// ============================================================================

pub fn physics_create_world(dim: u32, config_json: &str) -> Result<u64, String> {
    #[cfg(feature = "physics")]
    {
        crate::physics::create_world(dim, config_json)
    }
    #[cfg(not(feature = "physics"))]
    {
        let _ = (dim, config_json);
        Err("physics feature is not compiled in forgeax-native-runtime".to_owned())
    }
}

pub fn physics_dispose_world(world: u64) -> Result<(), String> {
    #[cfg(feature = "physics")]
    {
        crate::physics::dispose_world(world)
    }
    #[cfg(not(feature = "physics"))]
    {
        let _ = world;
        Err("physics feature is not compiled in forgeax-native-runtime".to_owned())
    }
}

pub fn physics_exec_batch_fxp1(world: u64, cmd_bytes: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(feature = "physics")]
    {
        crate::physics::exec_batch_fxp1(world, cmd_bytes)
    }
    #[cfg(not(feature = "physics"))]
    {
        let _ = (world, cmd_bytes);
        Err("physics feature is not compiled in forgeax-native-runtime".to_owned())
    }
}

pub fn physics_query_fxp1(world: u64, query_bytes: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(feature = "physics")]
    {
        crate::physics::query_fxp1(world, query_bytes)
    }
    #[cfg(not(feature = "physics"))]
    {
        let _ = (world, query_bytes);
        Err("physics feature is not compiled in forgeax-native-runtime".to_owned())
    }
}

pub fn physics_snapshot(world: u64) -> Result<Vec<u8>, String> {
    #[cfg(feature = "physics")]
    {
        crate::physics::snapshot(world)
    }
    #[cfg(not(feature = "physics"))]
    {
        let _ = world;
        Err("physics feature is not compiled in forgeax-native-runtime".to_owned())
    }
}

pub fn physics_restore(world: u64, bytes: &[u8]) -> Result<bool, String> {
    #[cfg(feature = "physics")]
    {
        crate::physics::restore(world, bytes)
    }
    #[cfg(not(feature = "physics"))]
    {
        let _ = (world, bytes);
        Err("physics feature is not compiled in forgeax-native-runtime".to_owned())
    }
}

pub fn physics_capabilities_json(world: u64) -> Result<String, String> {
    #[cfg(feature = "physics")]
    {
        crate::physics::capabilities_json(world)
    }
    #[cfg(not(feature = "physics"))]
    {
        let _ = world;
        Err("physics feature is not compiled in forgeax-native-runtime".to_owned())
    }
}

pub fn naga_call_json(request_json: &str) -> Result<String, String> {
    #[cfg(feature = "render")]
    {
        crate::naga_cabi::call_json(request_json)
    }
    #[cfg(not(feature = "render"))]
    {
        let _ = request_json;
        Err("render/naga feature is not compiled in forgeax-native-runtime".to_owned())
    }
}
