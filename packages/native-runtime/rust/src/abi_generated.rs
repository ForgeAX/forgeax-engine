// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.
// Run `node packages/native-runtime/codegen/generate.mjs` to regenerate.
// ABI_HASH: 0x31bb05006a874002

#![allow(clippy::too_many_arguments, clippy::missing_safety_doc)]

use crate::abi_impl;
use crate::abi_types::{clear_last_error, set_last_error, ForgeaxByteSlice, ForgeaxOwnedBytes, FORGEAX_ERR, FORGEAX_OK};
use std::panic::{catch_unwind, AssertUnwindSafe};

pub const FORGEAX_NATIVE_ABI_VERSION: u32 = 2;
pub const FORGEAX_NATIVE_ABI_HASH: u64 = 0x31bb05006a874002;

pub const HANDLE_TAG_KERNEL: u8 = 1;
pub const HANDLE_TAG_UIDOC: u8 = 2;
pub const HANDLE_TAG_CANVAS2D: u8 = 3;
pub const HANDLE_TAG_VIDEO: u8 = 4;
pub const HANDLE_TAG_XRSESSION: u8 = 5;
pub const HANDLE_TAG_XRUILAYER: u8 = 6;
pub const HANDLE_TAG_PHYSICSWORLD: u8 = 7;

pub const CANVAS2D_BATCH_MAGIC: [u8; 4] = *b"FXC2";
pub const CANVAS2D_BATCH_VERSION: u8 = 1;
pub const CANVAS2D_OP_SAVE: u8 = 1;
pub const CANVAS2D_OP_RESTORE: u8 = 2;
pub const CANVAS2D_OP_SET_TRANSFORM: u8 = 3;
pub const CANVAS2D_OP_RESET_TRANSFORM: u8 = 4;
pub const CANVAS2D_OP_TRANSFORM: u8 = 5;
pub const CANVAS2D_OP_TRANSLATE: u8 = 6;
pub const CANVAS2D_OP_ROTATE: u8 = 7;
pub const CANVAS2D_OP_SCALE: u8 = 8;
pub const CANVAS2D_OP_SET_GLOBAL_ALPHA: u8 = 9;
pub const CANVAS2D_OP_SET_GLOBAL_COMPOSITE_OPERATION: u8 = 10;
pub const CANVAS2D_OP_SET_FILL_COLOR: u8 = 11;
pub const CANVAS2D_OP_SET_STROKE_COLOR: u8 = 12;
pub const CANVAS2D_OP_SET_FILL_LINEAR_GRADIENT: u8 = 13;
pub const CANVAS2D_OP_SET_STROKE_LINEAR_GRADIENT: u8 = 14;
pub const CANVAS2D_OP_SET_FILL_RADIAL_GRADIENT: u8 = 15;
pub const CANVAS2D_OP_SET_STROKE_RADIAL_GRADIENT: u8 = 16;
pub const CANVAS2D_OP_SET_LINE_WIDTH: u8 = 17;
pub const CANVAS2D_OP_SET_LINE_CAP: u8 = 18;
pub const CANVAS2D_OP_SET_LINE_JOIN: u8 = 19;
pub const CANVAS2D_OP_SET_MITER_LIMIT: u8 = 20;
pub const CANVAS2D_OP_SET_LINE_DASH: u8 = 21;
pub const CANVAS2D_OP_SET_LINE_DASH_OFFSET: u8 = 22;
pub const CANVAS2D_OP_SET_FONT: u8 = 23;
pub const CANVAS2D_OP_SET_TEXT_ALIGN: u8 = 24;
pub const CANVAS2D_OP_SET_TEXT_BASELINE: u8 = 25;
pub const CANVAS2D_OP_BEGIN_PATH: u8 = 26;
pub const CANVAS2D_OP_PUSH_PATH: u8 = 27;
pub const CANVAS2D_OP_POP_PATH: u8 = 28;
pub const CANVAS2D_OP_CLOSE_PATH: u8 = 29;
pub const CANVAS2D_OP_MOVE_TO: u8 = 30;
pub const CANVAS2D_OP_LINE_TO: u8 = 31;
pub const CANVAS2D_OP_QUADRATIC_CURVE_TO: u8 = 32;
pub const CANVAS2D_OP_BEZIER_CURVE_TO: u8 = 33;
pub const CANVAS2D_OP_RECT: u8 = 34;
pub const CANVAS2D_OP_ROUND_RECT: u8 = 35;
pub const CANVAS2D_OP_ARC: u8 = 36;
pub const CANVAS2D_OP_ELLIPSE: u8 = 37;
pub const CANVAS2D_OP_ARC_TO: u8 = 38;
pub const CANVAS2D_OP_CLEAR_RECT: u8 = 39;
pub const CANVAS2D_OP_FILL_RECT: u8 = 40;
pub const CANVAS2D_OP_STROKE_RECT: u8 = 41;
pub const CANVAS2D_OP_FILL: u8 = 42;
pub const CANVAS2D_OP_STROKE: u8 = 43;
pub const CANVAS2D_OP_CLIP: u8 = 44;
pub const CANVAS2D_OP_FILL_TEXT: u8 = 45;
pub const CANVAS2D_OP_STROKE_TEXT: u8 = 46;
pub const CANVAS2D_OP_DRAW_IMAGE_CANVAS: u8 = 47;
pub const CANVAS2D_OP_DRAW_IMAGE_RGBA: u8 = 48;
pub const CANVAS2D_OP_RESIZE: u8 = 49;

pub const UI_BATCH_MAGIC: [u8; 4] = *b"FXU1";
pub const UI_BATCH_VERSION: u8 = 1;
pub const UI_OP_SET_ATTRIBUTE: u8 = 1;
pub const UI_OP_REMOVE_ATTRIBUTE: u8 = 2;
pub const UI_OP_INSERT: u8 = 3;
pub const UI_OP_REMOVE: u8 = 4;
pub const UI_OP_SET_TEXT_CONTENT: u8 = 5;
pub const UI_OP_SET_INNER_HTML: u8 = 6;
pub const UI_OP_SET_STYLE: u8 = 7;
pub const UI_OP_SET_VIEWPORT: u8 = 8;
pub const UI_OP_SET_SAFE_AREA_INSETS: u8 = 9;
pub const UI_OP_SET_REDUCED_MOTION: u8 = 10;
pub const UI_OP_SET_TIME: u8 = 11;
pub const UI_OP_FOCUS: u8 = 12;
pub const UI_OP_SET_HOVER: u8 = 13;
pub const UI_OP_SET_HOVER_AT: u8 = 14;
pub const UI_OP_SET_ACTIVE: u8 = 15;
pub const UI_OP_SCROLL_TO: u8 = 16;
pub const UI_OP_SET_SELECT_INDEX: u8 = 17;
pub const UI_OP_SET_OPTION_SELECTED: u8 = 18;
pub const UI_OP_SET_INPUT_CHECKED: u8 = 19;
pub const UI_OP_SET_INPUT_VALUE: u8 = 20;
pub const UI_OP_SET_INPUT_TEXT: u8 = 21;
pub const UI_OP_SET_INPUT_SELECTION: u8 = 22;
pub const UI_OP_SET_CANVAS_LAYER_PROMOTED: u8 = 23;
pub const UI_OP_SET_CANVAS_TEXTURE: u8 = 24;
pub const UI_OP_SYNC_CANVAS_NODE: u8 = 25;

pub const PHYSICS_BATCH_MAGIC: [u8; 4] = *b"FXP1";
pub const PHYSICS_BATCH_VERSION: u16 = 1;
pub const PHYSICS_OP_SET_WORLD_CONFIG: u16 = 1;
pub const PHYSICS_OP_UPSERT_RIGID_BODY: u16 = 2;
pub const PHYSICS_OP_REMOVE_RIGID_BODY: u16 = 3;
pub const PHYSICS_OP_SET_BODY_POSE_VEL_BATCH: u16 = 4;
pub const PHYSICS_OP_APPLY_FORCES_IMPULSES_BATCH: u16 = 5;
pub const PHYSICS_OP_UPSERT_SHARED_GEOMETRY: u16 = 6;
pub const PHYSICS_OP_UPDATE_VOXEL_REGION_DELTA: u16 = 7;
pub const PHYSICS_OP_RELEASE_SHARED_GEOMETRY: u16 = 8;
pub const PHYSICS_OP_UPSERT_COLLIDER: u16 = 9;
pub const PHYSICS_OP_REMOVE_COLLIDER: u16 = 10;
pub const PHYSICS_OP_UPSERT_JOINT: u16 = 11;
pub const PHYSICS_OP_UPDATE_JOINT_DRIVE: u16 = 12;
pub const PHYSICS_OP_REMOVE_JOINT: u16 = 13;
pub const PHYSICS_OP_UPSERT_DEFORMABLE: u16 = 14;
pub const PHYSICS_OP_UPDATE_DEFORMABLE_PARAMS: u16 = 15;
pub const PHYSICS_OP_REMOVE_DEFORMABLE: u16 = 16;
pub const PHYSICS_OP_UPSERT_KCC: u16 = 17;
pub const PHYSICS_OP_REMOVE_KCC: u16 = 18;
pub const PHYSICS_OP_STEP: u16 = 19;

pub const EVENT_BATCH_MAGIC: [u8; 4] = *b"FXE1";
pub const EVENT_BATCH_VERSION: u8 = 1;
pub const EVENT_KIND_OTHER: u8 = 0;
pub const EVENT_KIND_CLOSE_REQUESTED: u8 = 1;
pub const EVENT_KIND_RESIZED: u8 = 2;
pub const EVENT_KIND_SCALE_CHANGED: u8 = 3;
pub const EVENT_KIND_REDRAW: u8 = 4;
pub const EVENT_KIND_FOCUS: u8 = 5;
pub const EVENT_KIND_VISIBILITY: u8 = 6;
pub const EVENT_KIND_KEY_DOWN: u8 = 7;
pub const EVENT_KIND_KEY_UP: u8 = 8;
pub const EVENT_KIND_POINTER_MOVE: u8 = 9;
pub const EVENT_KIND_POINTER_DOWN: u8 = 10;
pub const EVENT_KIND_POINTER_UP: u8 = 11;
pub const EVENT_KIND_POINTER_WHEEL: u8 = 12;
pub const EVENT_KIND_POINTER_PINCH: u8 = 13;
pub const EVENT_KIND_POINTER_LEAVE: u8 = 14;
pub const EVENT_KIND_POINTER_RELATIVE: u8 = 15;
pub const EVENT_KIND_IME_PREEDIT: u8 = 16;
pub const EVENT_KIND_IME_COMMIT: u8 = 17;
pub const EVENT_KIND_IME_CANCEL: u8 = 18;
pub const EVENT_FIELD_WIDTH: u32 = 1 << 0;
pub const EVENT_FIELD_HEIGHT: u32 = 1 << 1;
pub const EVENT_FIELD_SCALE_FACTOR: u32 = 1 << 2;
pub const EVENT_FIELD_FOCUSED: u32 = 1 << 3;
pub const EVENT_FIELD_VISIBLE: u32 = 1 << 4;
pub const EVENT_FIELD_CODE: u32 = 1 << 5;
pub const EVENT_FIELD_KEY: u32 = 1 << 6;
pub const EVENT_FIELD_TEXT: u32 = 1 << 7;
pub const EVENT_FIELD_REPEAT: u32 = 1 << 8;
pub const EVENT_FIELD_SHIFT_KEY: u32 = 1 << 9;
pub const EVENT_FIELD_CTRL_KEY: u32 = 1 << 10;
pub const EVENT_FIELD_ALT_KEY: u32 = 1 << 11;
pub const EVENT_FIELD_META_KEY: u32 = 1 << 12;
pub const EVENT_FIELD_X: u32 = 1 << 13;
pub const EVENT_FIELD_Y: u32 = 1 << 14;
pub const EVENT_FIELD_DX: u32 = 1 << 15;
pub const EVENT_FIELD_DY: u32 = 1 << 16;
pub const EVENT_FIELD_BUTTON: u32 = 1 << 17;
pub const EVENT_FIELD_GENERATION: u32 = 1 << 18;
pub const EVENT_FIELD_WHEEL_LINES: u32 = 1 << 19;
pub const EVENT_FIELD_MAGNIFICATION: u32 = 1 << 20;

/// Wire opcode of a window event kind; unknown kinds travel as `EVENT_KIND_OTHER` with their name.
pub fn event_kind_opcode(kind: &str) -> u8 {
    match kind {
        "close-requested" => 1,
        "resized" => 2,
        "scale-changed" => 3,
        "redraw" => 4,
        "focus" => 5,
        "visibility" => 6,
        "key-down" => 7,
        "key-up" => 8,
        "pointer-move" => 9,
        "pointer-down" => 10,
        "pointer-up" => 11,
        "pointer-wheel" => 12,
        "pointer-pinch" => 13,
        "pointer-leave" => 14,
        "pointer-relative" => 15,
        "ime-preedit" => 16,
        "ime-commit" => 17,
        "ime-cancel" => 18,
        _ => EVENT_KIND_OTHER,
    }
}

#[no_mangle]
pub extern "C" fn forgeax_native_abi_version() -> u32 {
    FORGEAX_NATIVE_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn forgeax_native_abi_hash() -> u64 {
    FORGEAX_NATIVE_ABI_HASH
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_runtime_version(out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::runtime_version()?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_runtime_features_json(out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::runtime_features_json()?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_runtime_configure(config_json: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::runtime_configure(unsafe { config_json.as_str()? })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create(max_in_flight: u32, window_options_json: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create(max_in_flight, unsafe { window_options_json.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create_offscreen(kernel: u64, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create_offscreen(kernel)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_import_offscreen_texture(kernel: u64, source: u64, texture: u32, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_import_offscreen_texture(kernel, source, texture)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_dispose(kernel: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_dispose(kernel)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_poll_window_events(kernel: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_poll_window_events(kernel)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_resize_window(kernel: u64, width: u32, height: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_resize_window(kernel, width, height)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_window_facts_json(kernel: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_window_facts_json(kernel)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_set_window_fullscreen(kernel: u64, enabled: u8, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_set_window_fullscreen(kernel, enabled != 0)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_request_redraw(kernel: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_request_redraw(kernel)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_set_pointer_lock(kernel: u64, locked: u8, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_set_pointer_lock(kernel, locked != 0)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_set_ime_area(kernel: u64, has_area: u8, x: f64, y: f64, w: f64, h: f64, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_set_ime_area(kernel, has_area != 0, x, y, w, h)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create_mesh(kernel: u64, desc_json: ForgeaxByteSlice, vertex_bytes: ForgeaxByteSlice, index_bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create_mesh(kernel, unsafe { desc_json.as_str()? }, unsafe { vertex_bytes.as_slice() }, unsafe { index_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_set_mesh_external_vertex_buffer(kernel: u64, id: u32, buffer_id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_set_mesh_external_vertex_buffer(kernel, id, buffer_id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_update_mesh_vertices(kernel: u64, id: u32, bytes: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_update_mesh_vertices(kernel, id, unsafe { bytes.as_slice() })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_update_mesh_indices(kernel: u64, id: u32, bytes: ForgeaxByteSlice, byte_offset: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_update_mesh_indices(kernel, id, unsafe { bytes.as_slice() }, byte_offset)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_update_mesh_submeshes(kernel: u64, id: u32, submeshes_json: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_update_mesh_submeshes(kernel, id, unsafe { submeshes_json.as_str()? })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_destroy_mesh(kernel: u64, id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_destroy_mesh(kernel, id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create_texture(kernel: u64, desc_json: ForgeaxByteSlice, initial_bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create_texture(kernel, unsafe { desc_json.as_str()? }, unsafe { initial_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_destroy_texture(kernel: u64, id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_destroy_texture(kernel, id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create_dynamic_texture(kernel: u64, width: u32, height: u32, format_code: u32, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create_dynamic_texture(kernel, width, height, format_code)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_upload_dynamic_texture(kernel: u64, id: u32, revision: u32, width: u32, height: u32, bytes: ForgeaxByteSlice, async_upload: u8, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_upload_dynamic_texture(kernel, id, revision, width, height, unsafe { bytes.as_slice() }, async_upload != 0)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_destroy_dynamic_texture(kernel: u64, id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_destroy_dynamic_texture(kernel, id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create_buffer(kernel: u64, desc_json: ForgeaxByteSlice, initial_bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create_buffer(kernel, unsafe { desc_json.as_str()? }, unsafe { initial_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_write_buffer(kernel: u64, id: u32, offset: u32, bytes: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_write_buffer(kernel, id, offset, unsafe { bytes.as_slice() })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_destroy_buffer(kernel: u64, id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_destroy_buffer(kernel, id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create_sampler(kernel: u64, desc_json: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create_sampler(kernel, unsafe { desc_json.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_destroy_sampler(kernel: u64, id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_destroy_sampler(kernel, id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_register_shader_program(kernel: u64, desc_json: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_register_shader_program(kernel, unsafe { desc_json.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_destroy_shader_program(kernel: u64, id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_destroy_shader_program(kernel, id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_create_material(kernel: u64, desc_json: ForgeaxByteSlice, param_bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_create_material(kernel, unsafe { desc_json.as_str()? }, unsafe { param_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_update_material_params(kernel: u64, id: u32, param_bytes: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_update_material_params(kernel, id, unsafe { param_bytes.as_slice() })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_destroy_material(kernel: u64, id: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_destroy_material(kernel, id)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_set_skin_joints(kernel: u64, slot_offset: u32, joint_bytes: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_set_skin_joints(kernel, slot_offset, unsafe { joint_bytes.as_slice() })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_supports_scene_4bgl(kernel: u64, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_supports_scene_4bgl(kernel)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_commit_scene_delta(kernel: u64, bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_commit_scene_delta(kernel, unsafe { bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_begin_frame(kernel: u64, frame_id: u64, width: u32, height: u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_begin_frame(kernel, frame_id, width, height)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_cull_json(kernel: u64, view_proj_bytes: ForgeaxByteSlice, cam_x: f64, cam_y: f64, cam_z: f64, layer_mask: u32, flags: u32, lod_bias: f64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_cull_json(kernel, unsafe { view_proj_bytes.as_slice() }, cam_x, cam_y, cam_z, layer_mask, flags, lod_bias)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_submit_frame_sync_json(kernel: u64, cmd_bytes: ForgeaxByteSlice, uniform_bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_submit_frame_sync_json(kernel, unsafe { cmd_bytes.as_slice() }, unsafe { uniform_bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_enqueue_frame(kernel: u64, frame_id: u64, width: u32, height: u32, culls_bytes: ForgeaxByteSlice, cmd_bytes: ForgeaxByteSlice, uniform_bytes: ForgeaxByteSlice, delta_bytes: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_enqueue_frame(kernel, frame_id, width, height, unsafe { culls_bytes.as_slice() }, unsafe { cmd_bytes.as_slice() }, unsafe { uniform_bytes.as_slice() }, unsafe { delta_bytes.as_slice() })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_finish_frame_json(kernel: u64, wait: u8, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_finish_frame_json(kernel, wait != 0)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_submit_pipelined_frame_async(kernel: u64, frame_id: u64, width: u32, height: u32, delta_bytes: ForgeaxByteSlice, culls_bytes: ForgeaxByteSlice, cmd_bytes: ForgeaxByteSlice, uniform_bytes: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_submit_pipelined_frame_async(kernel, frame_id, width, height, unsafe { delta_bytes.as_slice() }, unsafe { culls_bytes.as_slice() }, unsafe { cmd_bytes.as_slice() }, unsafe { uniform_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_readback_pool_texture(kernel: u64, slot_id: u32, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_readback_pool_texture(kernel, slot_id)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_readback_buffer(kernel: u64, buf_id: u32, offset: u32, size: u32, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_readback_buffer(kernel, buf_id, offset, size)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_begin_read_buffer(kernel: u64, buf_id: u32, size: u32, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_begin_read_buffer(kernel, buf_id, size)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_poll_read_buffer(kernel: u64, ticket_id: u32, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_poll_read_buffer(kernel, ticket_id)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_readback_ticket(kernel: u64, ticket_id: u32, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_readback_ticket(kernel, ticket_id)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_flush(kernel: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_flush(kernel)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_trim_pool_textures(kernel: u64, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_trim_pool_textures(kernel)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_recover_device(kernel: u64, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_recover_device(kernel)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_stats_json(kernel: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_stats_json(kernel)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_set_pass_labels(kernel: u64, labels_json: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::kernel_set_pass_labels(kernel, unsafe { labels_json.as_str()? })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_enable_pass_timing(kernel: u64, max_passes: u32, max_frames: u32, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_enable_pass_timing(kernel, max_passes, max_frames)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_take_pass_timing_json(kernel: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_take_pass_timing_json(kernel)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_arm_rhi_capture(kernel: u64, options_json: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_arm_rhi_capture(kernel, unsafe { options_json.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_kernel_take_rhi_capture(kernel: u64, capture_id: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::kernel_take_rhi_capture(kernel, capture_id)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_rhi_replay_open(tape_bytes: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::rhi_replay_open(unsafe { tape_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_rhi_replay_info_json(session: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::rhi_replay_info_json(session)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_rhi_replay_read_resources(session: u64, request_json: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::rhi_replay_read_resources(session, unsafe { request_json.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_rhi_replay_time_frame(session: u64, options_json: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::rhi_replay_time_frame(session, unsafe { options_json.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_rhi_replay_close(session: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::rhi_replay_close(session)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_create(width: u32, height: u32, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::canvas2d_create(width, height)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_dispose(canvas: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::canvas2d_dispose(canvas)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_flush_commands(canvas: u64, cmd_bytes: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::canvas2d_flush_commands(canvas, unsafe { cmd_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_measure_text(canvas: u64, text: ForgeaxByteSlice, out_value: *mut f64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::canvas2d_measure_text(canvas, unsafe { text.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_get_image_data(canvas: u64, sx: i32, sy: i32, sw: u32, sh: u32, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::canvas2d_get_image_data(canvas, sx, sy, sw, sh)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_put_image_data(canvas: u64, rgba: ForgeaxByteSlice, w: u32, h: u32, dx: i32, dy: i32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::canvas2d_put_image_data(canvas, unsafe { rgba.as_slice() }, w, h, dx, dy)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_encode_png_data_url(canvas: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::canvas2d_encode_png_data_url(canvas)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_canvas2d_upload_to_kernel(canvas: u64, kernel: u64, tex_id: u32, revision: u32, last_uploaded_rev: u64, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::canvas2d_upload_to_kernel(canvas, kernel, tex_id, revision, last_uploaded_rev)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_create(html: ForgeaxByteSlice, width: u32, height: u32, scale: f64, font_bytes: ForgeaxByteSlice, font_family: ForgeaxByteSlice, base_url: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_create(unsafe { html.as_str()? }, width, height, scale, unsafe { font_bytes.as_slice() }, unsafe { font_family.as_str()? }, unsafe { base_url.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_dispose(doc: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::ui_dispose(doc)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_add_font(doc: u64, font_bytes: ForgeaxByteSlice, family_name: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::ui_add_font(doc, unsafe { font_bytes.as_slice() }, unsafe { family_name.as_str()? })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_resource_response(doc: u64, id: u32, bytes: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::ui_resource_response(doc, id, unsafe { bytes.as_slice() })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_batch_geometry(doc: u64, node_ids_bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_batch_geometry(doc, unsafe { node_ids_bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_layout_version(doc: u64, out_value: *mut f64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_layout_version(doc)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_rect(doc: u64, id: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_rect(doc, id)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_scroll_metrics(doc: u64, id: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_scroll_metrics(doc, id)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_hit(doc: u64, x: f64, y: f64, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_hit(doc, x, y)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_focused(doc: u64, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_focused(doc)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_active_modal(doc: u64, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_active_modal(doc)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_can_focus(doc: u64, id: u64, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_can_focus(doc, id)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_touch_pan_axes(doc: u64, id: u64, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_touch_pan_axes(doc, id)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_has_detached_candidates(doc: u64, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_has_detached_candidates(doc)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_collect_detached(doc: u64, retained_ids_bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_collect_detached(doc, unsafe { retained_ids_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_query_selector_all(doc: u64, scope: u64, selector: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_query_selector_all(doc, scope, unsafe { selector.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_matches_selector(doc: u64, id: u64, selector: ForgeaxByteSlice, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_matches_selector(doc, id, unsafe { selector.as_str()? })?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_needs_clock_tick(doc: u64, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_needs_clock_tick(doc)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_next_animation_wake_ms(doc: u64, out_value: *mut f64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_next_animation_wake_ms(doc)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_apply_mutations(doc: u64, mutation_bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_apply_mutations(doc, unsafe { mutation_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_query_json(doc: u64, op: ForgeaxByteSlice, args_json: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_query_json(doc, unsafe { op.as_str()? }, unsafe { args_json.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_paint_rgba(doc: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_paint_rgba(doc)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_paint_into_kernel(doc: u64, kernel: u64, tex_id: u32, revision: u32, backdrop: u8, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_paint_into_kernel(doc, kernel, tex_id, revision, backdrop != 0)?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_paint_profile_json(doc: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ui_paint_profile_json(doc)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ui_reset_gpu_image_cache(doc: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::ui_reset_gpu_image_cache(doc)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_codec_decode_image_rgba(bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::codec_decode_image_rgba(unsafe { bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_codec_transcode_ktx2_sync(bytes: ForgeaxByteSlice, target_format: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::codec_transcode_ktx2_sync(unsafe { bytes.as_slice() }, unsafe { target_format.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_codec_unpack_native_ktx2_sync(bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::codec_unpack_native_ktx2_sync(unsafe { bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_codec_zstd_decompress_sync(bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::codec_zstd_decompress_sync(unsafe { bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_codec_decode_meshopt_sync(count: u32, stride: u32, source: ForgeaxByteSlice, mode: ForgeaxByteSlice, filter: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::codec_decode_meshopt_sync(count, stride, unsafe { source.as_slice() }, unsafe { mode.as_str()? }, unsafe { filter.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_codec_decode_draco_sync(bytes: ForgeaxByteSlice, config_json: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::codec_decode_draco_sync(unsafe { bytes.as_slice() }, unsafe { config_json.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_video_open(path: ForgeaxByteSlice, looping: u8, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::video_open(unsafe { path.as_str()? }, looping != 0)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_video_poll(video: u64, time_ms: f64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::video_poll(video, time_ms)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_video_poll_into_texture(video: u64, time_ms: f64, kernel: u64, tex_id: u32, revision: u32, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::video_poll_into_texture(video, time_ms, kernel, tex_id, revision)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_video_close(video: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::video_close(video)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_mount_asset_root(path: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::io_mount_asset_root(unsafe { path.as_str()? })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_mount_data_root(path: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::io_mount_data_root(unsafe { path.as_str()? })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_read_asset(rel_path: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::io_read_asset(unsafe { rel_path.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_asset_exists(rel_path: ForgeaxByteSlice, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::io_asset_exists(unsafe { rel_path.as_str()? })?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_read_data(rel_path: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::io_read_data(unsafe { rel_path.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_write_data_atomic(rel_path: ForgeaxByteSlice, bytes: ForgeaxByteSlice) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::io_write_data_atomic(unsafe { rel_path.as_str()? }, unsafe { bytes.as_slice() })?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_delete_data(rel_path: ForgeaxByteSlice, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::io_delete_data(unsafe { rel_path.as_str()? })?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_list_data_json(rel_dir: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::io_list_data_json(unsafe { rel_dir.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_gzip_compress(bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::io_gzip_compress(unsafe { bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_io_gzip_decompress(bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::io_gzip_decompress(unsafe { bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ext_load_library(path: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ext_load_library(unsafe { path.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ext_list_json(out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ext_list_json()?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ext_has(name: ForgeaxByteSlice, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ext_has(unsafe { name.as_str()? })?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ext_invoke(name: ForgeaxByteSlice, method: ForgeaxByteSlice, payload: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ext_invoke(unsafe { name.as_str()? }, unsafe { method.as_str()? }, unsafe { payload.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_ext_unregister(name: ForgeaxByteSlice, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::ext_unregister(unsafe { name.as_str()? })?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_probe_capabilities_json(out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_probe_capabilities_json()?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_session_create(config_json: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_session_create(unsafe { config_json.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_session_dispose(session: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::xr_session_dispose(session)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_wait_and_poll_frame_fxr1(session: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_wait_and_poll_frame_fxr1(session)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_submit_frame_fxs1(session: u64, submit_bytes: ForgeaxByteSlice, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_submit_frame_fxs1(session, unsafe { submit_bytes.as_slice() })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_set_reference_space(session: u64, space_kind: u32, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_set_reference_space(session, space_kind)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_set_passthrough(session: u64, enabled: u8, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_set_passthrough(session, enabled != 0)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_trigger_haptics(session: u64, hand: u32, amplitude: f64, duration_ns: u64, frequency_hz: f64, out_value: *mut u32) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_trigger_haptics(session, hand, amplitude, duration_ns, frequency_hz)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_ui_layer_create(session: u64, width: u32, height: u32, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::xr_ui_layer_create(session, width, height)?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_xr_ui_layer_destroy(session: u64, layer: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::xr_ui_layer_destroy(session, layer)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_physics_create_world(dim: u32, config_json: ForgeaxByteSlice, out_value: *mut u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::physics_create_world(dim, unsafe { config_json.as_str()? })?;
        unsafe { *out_value = value; }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_physics_dispose_world(world: u64) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        abi_impl::physics_dispose_world(world)?;
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_physics_exec_batch_fxp1(world: u64, cmd_bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::physics_exec_batch_fxp1(world, unsafe { cmd_bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_physics_query_fxp1(world: u64, query_bytes: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::physics_query_fxp1(world, unsafe { query_bytes.as_slice() })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_physics_snapshot(world: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::physics_snapshot(world)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_physics_restore(world: u64, bytes: ForgeaxByteSlice, out_value: *mut u8) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::physics_restore(world, unsafe { bytes.as_slice() })?;
        unsafe { *out_value = u8::from(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_physics_capabilities_json(world: u64, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::physics_capabilities_json(world)?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}

#[no_mangle]
pub unsafe extern "C" fn forgeax_naga_call_json(request_json: ForgeaxByteSlice, out_value: *mut ForgeaxOwnedBytes) -> i32 {
    clear_last_error();
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
        if out_value.is_null() {
            return Err("out_value pointer must not be null".to_owned());
        }
        let value = abi_impl::naga_call_json(unsafe { request_json.as_str()? })?;
        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }
        Ok(())
    }));
    match result {
        Ok(Ok(())) => FORGEAX_OK,
        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }
        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }
    }
}
