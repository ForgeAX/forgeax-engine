//! Pure-Rust implementations backing all schema-generated C-ABI functions in `abi_generated.rs`.
//! Zero dependency on `napi` or `v8.h`.

#![allow(clippy::too_many_arguments)]

use crate::io_vfs;
use crate::registry::registry;
use serde::{Deserialize, Serialize};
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
use crate::batch::canvas2d_batch::execute_canvas2d_batch;
#[cfg(feature = "canvas2d")]
use crate::registry::CanvasEntry;
#[cfg(any(feature = "canvas2d", feature = "ui"))]
use base64::{engine::general_purpose::STANDARD, Engine as _};
#[cfg(feature = "canvas2d")]
use forgeax_ui_blitz::Canvas2D;
#[cfg(feature = "canvas2d")]
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};

#[cfg(feature = "ui")]
use crate::batch::ui_batch::{execute_ui_mutations, sync_canvas_snapshot_into_doc};
#[cfg(feature = "ui")]
use crate::registry::{UiEntry, VELLO_POOL_SLOTS};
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
        "ui": cfg!(feature = "ui"),
        "canvas2d": cfg!(feature = "canvas2d"),
        "codec": cfg!(feature = "codec"),
        "video": cfg!(feature = "video"),
        "window": cfg!(feature = "window"),
        "io": cfg!(feature = "io"),
        "napiBinding": cfg!(feature = "napi-binding"),
    });
    Ok(features.to_string())
}

// ============================================================================
// Render Kernel
// ============================================================================

#[cfg(feature = "render")]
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

#[cfg(feature = "render")]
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
pub fn kernel_create(max_in_flight: u32, window_options_json: &str) -> Result<u64, String> {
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
    let cmds = bytes_to_u32_vec(cmd_bytes)?;
    let r = registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .submit_frame_sync(cmds, uniform_bytes.to_vec())
        .map_err(|e| e.to_string())?;
    let payload = json!({
        "frameId": r.frame_id,
        "sceneRevision": r.scene_revision,
        "submittedPassCount": r.submitted_pass_count,
        "mergedPassCount": r.merged_pass_count,
        "submittedDrawCount": r.submitted_draw_count,
        "submittedIndirectCount": r.submitted_indirect_count,
        "pendingPipelineCount": r.pending_pipeline_count,
        "firstMissingObjectId": r.first_missing_object_id,
        "firstMissingSubmesh": r.first_missing_submesh,
        "poolTextureCount": r.pool_texture_count,
        "poolAllocations": r.pool_allocations,
        "poolReuses": r.pool_reuses,
        "executedPasses": r.executed_passes,
        "planUs": r.plan_us,
        "encodeSubmitUs": r.encode_submit_us,
        "resolvedPhysicalCommands": r.resolved_physical_commands,
        "submittedBitmap": r.submitted_bitmap,
    });
    Ok(payload.to_string())
}

#[cfg(not(feature = "render"))]
pub fn kernel_submit_frame_sync_json(_: u64, _: &[u8], _: &[u8]) -> Result<String, String> {
    Err("render feature disabled".to_owned())
}

#[cfg(feature = "render")]
pub fn kernel_submit_pipelined_frame_async(
    kernel: u64,
    frame_id: u64,
    width: u32,
    height: u32,
    delta_bytes: &[u8],
    culls_json: &str,
    cmd_bytes: &[u8],
    uniform_bytes: &[u8],
) -> Result<u64, String> {
    let js_culls: Vec<CullItemJson> = if culls_json.is_empty() || culls_json == "[]" {
        Vec::new()
    } else {
        serde_json::from_str(culls_json).map_err(|e| format!("invalid culls json: {e}"))?
    };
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
    _: &str,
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

// ============================================================================
// Canvas2D (Batched FXC2)
// ============================================================================

#[cfg(feature = "canvas2d")]
pub fn canvas2d_create(width: u32, height: u32) -> Result<u64, String> {
    Ok(registry().canvases.insert(CanvasEntry {
        inner: Canvas2D::new(width, height),
    }))
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_create(_: u32, _: u32) -> Result<u64, String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_dispose(canvas: u64) -> Result<(), String> {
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
    let mut dst = dst_arc.lock();
    execute_canvas2d_batch(&mut dst.inner, cmd_bytes, |src_handle, f| {
        if src_handle == canvas {
            return Err("drawImageCanvas self-draw handle recursion is unsupported".to_owned());
        }
        let src_arc = registry().canvases.get(src_handle)?;
        let mut src = src_arc.lock();
        f(&mut src.inner);
        Ok(())
    })
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_flush_commands(_: u64, _: &[u8]) -> Result<u64, String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_measure_text(canvas: u64, text: &str) -> Result<f64, String> {
    Ok(registry().canvases.get(canvas)?.lock().inner.measure_text(text))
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
    Ok(registry()
        .canvases
        .get(canvas)?
        .lock()
        .inner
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
    registry()
        .canvases
        .get(canvas)?
        .lock()
        .inner
        .put_image_data(rgba, w, h, dx, dy);
    Ok(())
}

#[cfg(not(feature = "canvas2d"))]
pub fn canvas2d_put_image_data(_: u64, _: &[u8], _: u32, _: u32, _: i32, _: i32) -> Result<(), String> {
    Err("canvas2d feature disabled".to_owned())
}

#[cfg(feature = "canvas2d")]
pub fn canvas2d_encode_png_data_url(canvas: u64) -> Result<String, String> {
    let (width, height, _, pixels) = registry()
        .canvases
        .get(canvas)?
        .lock()
        .inner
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
    let canvas_arc = registry().canvases.get(canvas)?;
    let mut c = canvas_arc.lock();
    let cur_rev = c.inner.revision();
    if cur_rev == last_uploaded_rev {
        return Ok(last_uploaded_rev);
    }
    let (w, h, snap_rev, bytes) = c.inner.snapshot_premultiplied_rgba();
    drop(c);
    registry()
        .kernels
        .get(kernel)?
        .lock()
        .rt()?
        .upload_dynamic_texture_async(tex_id, revision, w, h, bytes)
        .map_err(|e| e.to_string())?;
    Ok(snap_rev)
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
    let bytes = font_bytes.to_vec();
    if !bytes.is_empty() {
        forgeax_ui_blitz::register_canvas_font(bytes.clone());
    }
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
        UiDocument::with_resources(html, width, height, scale as f32, bytes, family, base)?
    } else {
        UiDocument::new(html, width, height, scale as f32, bytes)?
    };
    Ok(registry().ui_docs.insert(UiEntry::new(doc)))
}

#[cfg(not(feature = "ui"))]
pub fn ui_create(_: &str, _: u32, _: u32, _: f64, _: &[u8], _: &str, _: &str) -> Result<u64, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_dispose(doc: u64) -> Result<(), String> {
    if let Ok(entry) = registry().ui_docs.remove(doc) {
        entry.lock().free();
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
    registry()
        .ui_docs
        .get(doc)?
        .lock()
        .doc_mut()?
        .add_font(font_bytes.to_vec(), family)
}

#[cfg(not(feature = "ui"))]
pub fn ui_add_font(_: u64, _: &[u8], _: &str) -> Result<(), String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
fn deliver_ui_resource_response(
    guard: &mut UiEntry,
    id: u32,
    mut bytes: Vec<u8>,
) -> Result<(), String> {
    #[cfg(any(feature = "canvas2d", feature = "codec"))]
    {
        let max_dim = guard
            .doc()
            .map(|d| d.viewport_width().max(d.viewport_height()).max(2048))
            .unwrap_or(2048);
        bytes = cap_oversized_ui_raster_image(bytes, max_dim);
    }
    guard.doc_mut()?.resource_response(id, bytes)
}

#[cfg(feature = "ui")]
pub fn ui_resource_response(doc: u64, id: u32, bytes: &[u8]) -> Result<(), String> {
    let arc = registry().ui_docs.get(doc)?;
    let mut guard = arc.lock();
    deliver_ui_resource_response(&mut guard, id, bytes.to_vec())
}

#[cfg(not(feature = "ui"))]
pub fn ui_resource_response(_: u64, _: u32, _: &[u8]) -> Result<(), String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_apply_mutations(doc: u64, mutation_bytes: &[u8]) -> Result<u32, String> {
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
    execute_ui_mutations(ui_doc, canvas_revisions, mutation_bytes, |node_id, canvas_handle, revs, d| {
        #[cfg(feature = "canvas2d")]
        {
            let c_arc = registry().canvases.get(canvas_handle)?;
            let mut c = c_arc.lock();
            let rev = c.inner.revision();
            sync_canvas_snapshot_into_doc(
                node_id,
                rev,
                || c.inner.snapshot_straight_rgba_arc(),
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
}

#[cfg(not(feature = "ui"))]
pub fn ui_apply_mutations(_: u64, _: &[u8]) -> Result<u32, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(all(feature = "ui", any(feature = "canvas2d", feature = "codec")))]
fn cap_oversized_ui_raster_image(bytes: Vec<u8>, max_dim: u32) -> Vec<u8> {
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
    let Ok(decoded) = image::ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()
        .and_then(|r| r.decode().map_err(std::io::Error::other))
    else {
        return bytes;
    };
    let resized = decoded.resize(limit, limit, image::imageops::FilterType::Triangle);
    let rgba = resized.to_rgba8();
    let mut encoded = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new_with_quality(
        &mut encoded,
        image::codecs::png::CompressionType::Fast,
        image::codecs::png::FilterType::Sub,
    );
    if encoder
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            image::ExtendedColorType::Rgba8,
        )
        .is_ok()
    {
        encoded.shrink_to_fit();
        encoded
    } else {
        bytes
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
    let mut guard = arc.lock();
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
        "layout_version" => json!(guard.doc()?.layout_version()),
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
        "focused" => json!(guard.doc()?.focused().to_string()),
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
        "resource_response" => {
            let id = args.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
            let b64 = get_str("bytesBase64")?;
            let mut bytes = STANDARD
                .decode(b64)
                .map_err(|e| format!("invalid resource_response base64: {e}"))?;
            bytes.shrink_to_fit();
            deliver_ui_resource_response(&mut guard, id, bytes)?;
            json!(null)
        }
        "resource_failed" => {
            let id = args.get("id").and_then(Value::as_u64).unwrap_or(0) as u32;
            let msg = get_str("message")?.to_owned();
            guard.doc_mut()?.resource_failed(id, msg)?;
            json!(null)
        }
        "resource_errors" => json!(guard.doc_mut()?.resource_errors()),
        "paint_backend" => json!(if guard.use_cpu_fallback { "vello_cpu" } else { "vello_gpu" }),
        other => return Err(format!("unsupported ui_query op: {other}")),
    };
    Ok(res.to_string())
}

#[cfg(not(feature = "ui"))]
pub fn ui_query_json(_: u64, _: &str, _: &str) -> Result<String, String> {
    Err("ui feature disabled".to_owned())
}

#[cfg(feature = "ui")]
pub fn ui_paint_rgba(doc: u64) -> Result<Vec<u8>, String> {
    registry().ui_docs.get(doc)?.lock().doc_mut()?.paint()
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
    let k = kernel_arc.lock();

    if !ui.doc()?.is_dirty() {
        return Ok(false);
    }
    let width = ui.doc()?.viewport_width();
    let height = ui.doc()?.viewport_height();

    if !ui.use_cpu_fallback {
        if !ui.vello_initialized {
            let pool = k
                .rt()?
                .init_vello_gpu_pool(width, height, VELLO_POOL_SLOTS)
                .map_err(|e| e.to_string())?;
            ui.vello_pool = pool;
            ui.vello_initialized = true;
        }
        ui.drain_recycled();
        let Some((mut scene, mut resources)) = ui.vello_pool.pop() else {
            return Ok(false);
        };
        let painted = ui.doc_mut()?.paint_vello_gpu(&mut scene, &mut resources, backdrop);
        match painted {
            Ok(Some(images)) => {
                #[cfg(all(feature = "window", not(any(target_os = "android", target_os = "ios"))))]
                if let Some(win_checked) = k.window.as_ref() {
                    win_checked.get()?.set_ui_cursor(ui.doc()?.resolved_cursor());
                }
                let ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)> = images
                    .bitmaps
                    .into_iter()
                    .map(|im| (im.id, im.blob_id, im.width, im.height, im.rgba))
                    .collect();
                let backdrop_blur_rects: Vec<forgeax_render_kernel_wgpu::UiBackdropBlurRect> =
                    images
                        .backdrop_blur_rects
                        .into_iter()
                        .map(|r| forgeax_render_kernel_wgpu::UiBackdropBlurRect {
                            x0: r.x0,
                            y0: r.y0,
                            x1: r.x1,
                            y1: r.y1,
                            clip_x0: r.clip_x0,
                            clip_y0: r.clip_y0,
                            clip_x1: r.clip_x1,
                            clip_y1: r.clip_y1,
                            radii: r.radii,
                            std_deviation: r.std_deviation,
                            opacity: r.opacity,
                            color_matrix_rows: r.color_matrix_rows,
                        })
                        .collect();
                k.rt()?
                    .queue_vello_gpu_ui(
                        tex_id,
                        revision,
                        width,
                        height,
                        scene,
                        resources,
                        ext_images,
                        images.canvas_textures,
                        backdrop_blur_rects,
                        ui.recycle_tx.clone(),
                    )
                    .map_err(|e| e.to_string())?;
                return Ok(true);
            }
            Ok(None) => {
                ui.vello_pool.push((scene, resources));
                return Ok(false);
            }
            Err(e) => {
                ui.vello_pool.push((scene, resources));
                return Err(e);
            }
        }
    }

    let bytes = ui.doc_mut()?.paint()?;
    if bytes.is_empty() {
        return Ok(false);
    }
    k.rt()?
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
    let guard = arc.lock();
    let p = guard.doc()?.last_paint_profile();
    Ok(json!({
        "resolveUs": p.resolve_us,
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

#[cfg(feature = "codec")]
pub fn codec_decode_image_rgba(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory(bytes)
        .map_err(|e| format!("codec_decode_image_rgba failed: {e}"))?;
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();
    let raw = rgba.into_raw();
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

#[cfg(all(test, feature = "ui", any(feature = "canvas2d", feature = "codec")))]
mod ui_image_cap_tests {
    use super::cap_oversized_ui_raster_image;
    use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};

    fn make_png(w: u32, h: u32) -> Vec<u8> {
        let pixels = vec![128u8; (w * h * 4) as usize];
        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(&pixels, w, h, ExtendedColorType::Rgba8)
            .expect("encode png");
        out
    }

    #[test]
    fn caps_oversized_ui_raster_images_and_preserves_normal_or_non_image_bytes() {
        let small = make_png(64, 32);
        assert_eq!(cap_oversized_ui_raster_image(small.clone(), 2048), small);

        let non_image = b"OTTOfont-payload".to_vec();
        assert_eq!(
            cap_oversized_ui_raster_image(non_image.clone(), 2048),
            non_image
        );

        let large = make_png(3840, 2160);
        let capped = cap_oversized_ui_raster_image(large, 2048);
        let (cw, ch) = image::ImageReader::new(std::io::Cursor::new(&capped))
            .with_guessed_format()
            .unwrap()
            .into_dimensions()
            .unwrap();
        assert_eq!(cw, 2048);
        assert_eq!(ch, 1152);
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
            rt_triangle_count: 99,
            ..Default::default()
        };
        let v = serde_json::to_value(&stats).expect("serialize NativeThreadStats");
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
        assert_eq!(v["rtTriangleCount"], 99);
    }
}
