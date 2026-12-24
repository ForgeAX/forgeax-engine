//! ForgeAX Layer 1 unified Rust native runtime aggregation crate (`packages/native-runtime`).
//!
//! Architectural boundary:
//! - Pure C-ABI (`abi_generated.rs` + `include/forgeax_native.h`) has ZERO dependency on `v8.h`
//!   or `napi`. Build with `--no-default-features --features c-abi-only` for Layer 2 V8 Host & iOS.
//! - Optional Phase 1 transitional `napi-binding` feature exposes drop-in Node-API exports plus
//!   `FXC2` Canvas2D batching, `FXU1` UI mutation batching, and unified `system-io` VFS.

pub mod abi_generated;
pub mod abi_impl;
pub mod abi_types;
pub mod batch;
#[cfg(feature = "canvas2d")]
pub mod canvas2d_worker;
pub mod config;
pub mod events;
pub mod ext_registry;
pub mod handle_table;
pub mod io_vfs;
#[cfg(feature = "render")]
pub mod naga_cabi;
#[cfg(feature = "physics")]
pub mod physics;
pub mod registry;
pub mod audio_aaudio;
pub mod audio_spatial;
pub mod xr_openxr_abi;
pub mod xr_openxr_session;
pub mod xr_runtime;

#[cfg(all(target_os = "android", feature = "openxr-vulkan"))]
pub mod xr_app_host;

#[cfg(all(target_os = "android", feature = "openxr-vulkan"))]
pub mod xr_kernel_scene;

#[cfg(all(target_os = "android", feature = "openxr-vulkan"))]
pub mod xr_android_smoke;
#[cfg(all(feature = "ui", feature = "render"))]
pub mod ui_raster_worker;
#[cfg(all(feature = "ui", feature = "render", feature = "canvas2d"))]
pub mod ui_golden_oracle;
#[cfg(all(feature = "ui", feature = "render", feature = "canvas2d"))]
pub mod ui_oracle_benchmarks;

#[cfg(all(feature = "window", not(any(target_os = "android", target_os = "ios"))))]
#[path = "window_desktop.rs"]
pub mod window;

#[cfg(all(feature = "window", any(target_os = "android", target_os = "ios")))]
#[path = "window_mobile.rs"]
pub mod window;

#[cfg(feature = "napi-binding")]
pub mod napi_compat;

#[cfg(test)]
mod tests {
    use crate::abi_generated::*;
    use crate::abi_types::{forgeax_native_last_error, ForgeaxByteSlice, ForgeaxOwnedBytes, FORGEAX_OK};

    #[test]
    fn c_abi_hash_and_version_and_io_roundtrip() {
        assert_eq!(forgeax_native_abi_version(), FORGEAX_NATIVE_ABI_VERSION);
        assert_eq!(forgeax_native_abi_hash(), FORGEAX_NATIVE_ABI_HASH);

        let mut ver = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        let rc = unsafe { forgeax_runtime_version(&mut ver) };
        assert_eq!(rc, FORGEAX_OK);
        let ver_str = unsafe {
            std::str::from_utf8(std::slice::from_raw_parts(ver.ptr, ver.len)).unwrap()
        };
        assert!(ver_str.starts_with("forgeax-native-runtime/"));
        unsafe { crate::abi_types::forgeax_native_bytes_release(ver.release_ctx) };

        // Test gzip roundtrip across generated C-ABI
        let sample = b"ForgeAX Layer 1 pure C-ABI gzip test payload!";
        let slice = ForgeaxByteSlice {
            ptr: sample.as_ptr(),
            len: sample.len(),
        };
        let mut compressed = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        assert_eq!(unsafe { forgeax_io_gzip_compress(slice, &mut compressed) }, FORGEAX_OK);
        assert!(compressed.len > 0);

        let comp_slice = ForgeaxByteSlice {
            ptr: compressed.ptr,
            len: compressed.len,
        };
        let mut decompressed = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        assert_eq!(
            unsafe { forgeax_io_gzip_decompress(comp_slice, &mut decompressed) },
            FORGEAX_OK
        );
        let roundtrip = unsafe { std::slice::from_raw_parts(decompressed.ptr, decompressed.len) };
        assert_eq!(roundtrip, sample);

        unsafe {
            crate::abi_types::forgeax_native_bytes_release(compressed.release_ctx);
            crate::abi_types::forgeax_native_bytes_release(decompressed.release_ctx);
        }

        // Invalid handle should fail cleanly with readable last_error
        let bad_rc = unsafe {
            let mut out_rev = 0u64;
            forgeax_canvas2d_flush_commands(
                0xdead_beef,
                ForgeaxByteSlice {
                    ptr: std::ptr::null(),
                    len: 0,
                },
                &mut out_rev,
            )
        };
        assert_ne!(bad_rc, FORGEAX_OK);
        let err = forgeax_native_last_error();
        assert!(err.len > 0);
    }

    #[cfg(feature = "canvas2d")]
    #[test]
    fn c_abi_canvas2d_batch_fxc2_executes_cleanly() {
        let mut handle = 0u64;
        assert_eq!(unsafe { forgeax_canvas2d_create(64, 64, &mut handle) }, FORGEAX_OK);
        assert_ne!(handle, 0);

        // Encode FXC2 batch: 2 ops -> SET_FILL_COLOR("#ff0000"), FILL_RECT(0, 0, 16, 16)
        let mut buf = Vec::new();
        buf.extend_from_slice(&CANVAS2D_BATCH_MAGIC);
        buf.push(CANVAS2D_BATCH_VERSION);
        buf.extend_from_slice(&2u32.to_le_bytes());
        // Op 1: SET_FILL_COLOR
        buf.push(CANVAS2D_OP_SET_FILL_COLOR);
        let color = b"#ff0000";
        buf.extend_from_slice(&(color.len() as u32).to_le_bytes());
        buf.extend_from_slice(color);
        // Op 2: FILL_RECT
        buf.push(CANVAS2D_OP_FILL_RECT);
        for v in [0.0f64, 0.0, 16.0, 16.0] {
            buf.extend_from_slice(&v.to_le_bytes());
        }

        let mut rev = 0u64;
        let rc = unsafe {
            forgeax_canvas2d_flush_commands(
                handle,
                ForgeaxByteSlice {
                    ptr: buf.as_ptr(),
                    len: buf.len(),
                },
                &mut rev,
            )
        };
        assert_eq!(rc, FORGEAX_OK);
        assert!(rev > 0);

        let mut img = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        assert_eq!(
            unsafe { forgeax_canvas2d_get_image_data(handle, 0, 0, 4, 4, &mut img) },
            FORGEAX_OK
        );
        let pixels = unsafe { std::slice::from_raw_parts(img.ptr, img.len) };
        assert_eq!(pixels.len(), 4 * 4 * 4);
        assert_eq!(pixels[0], 255); // R
        assert_eq!(pixels[1], 0);   // G
        assert_eq!(pixels[2], 0);   // B
        assert_eq!(pixels[3], 255); // A

        unsafe {
            crate::abi_types::forgeax_native_bytes_release(img.release_ctx);
            assert_eq!(forgeax_canvas2d_dispose(handle), FORGEAX_OK);
        }
    }

    #[test]
    fn c_abi_xr_fxr1_fxs1_roundtrip_and_token_fencing() {
        let cfg = br#"{"mode":"simulated"}"#;
        let mut session = 0u64;
        assert_eq!(
            unsafe {
                forgeax_xr_session_create(
                    ForgeaxByteSlice {
                        ptr: cfg.as_ptr(),
                        len: cfg.len(),
                    },
                    &mut session,
                )
            },
            FORGEAX_OK
        );
        assert_ne!(session, 0);

        // Poll FXR1 frame packet
        let mut frame = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        assert_eq!(
            unsafe { forgeax_xr_wait_and_poll_frame_fxr1(session, &mut frame) },
            FORGEAX_OK
        );
        let fxr1 = unsafe { std::slice::from_raw_parts(frame.ptr, frame.len) };
        assert_eq!(fxr1.len(), crate::xr_runtime::FXR1_TOTAL_BYTES);
        assert_eq!(
            u32::from_le_bytes(fxr1[0..4].try_into().unwrap()),
            crate::xr_runtime::FXR1_MAGIC
        );
        let token = u64::from_le_bytes(fxr1[8..16].try_into().unwrap());
        assert_eq!(token, 1);
        unsafe { crate::abi_types::forgeax_native_bytes_release(frame.release_ctx) };

        // Mismatched frameToken must fail closed
        let mut bad_submit = [0u8; crate::xr_runtime::FXS1_HEADER_BYTES];
        bad_submit[0..4].copy_from_slice(&crate::xr_runtime::FXS1_MAGIC.to_le_bytes());
        bad_submit[4..6].copy_from_slice(&crate::xr_runtime::FXS1_VERSION.to_le_bytes());
        bad_submit[8..16].copy_from_slice(&(token + 42).to_le_bytes());
        let mut rc_val = 0u32;
        assert_ne!(
            unsafe {
                forgeax_xr_submit_frame_fxs1(
                    session,
                    ForgeaxByteSlice {
                        ptr: bad_submit.as_ptr(),
                        len: bad_submit.len(),
                    },
                    &mut rc_val,
                )
            },
            FORGEAX_OK
        );

        // Matching frameToken succeeds
        let mut good_submit = [0u8; crate::xr_runtime::FXS1_HEADER_BYTES];
        good_submit[0..4].copy_from_slice(&crate::xr_runtime::FXS1_MAGIC.to_le_bytes());
        good_submit[4..6].copy_from_slice(&crate::xr_runtime::FXS1_VERSION.to_le_bytes());
        good_submit[8..16].copy_from_slice(&token.to_le_bytes());
        assert_eq!(
            unsafe {
                forgeax_xr_submit_frame_fxs1(
                    session,
                    ForgeaxByteSlice {
                        ptr: good_submit.as_ptr(),
                        len: good_submit.len(),
                    },
                    &mut rc_val,
                )
            },
            FORGEAX_OK
        );

        assert_eq!(unsafe { forgeax_xr_session_dispose(session) }, FORGEAX_OK);
    }

    #[cfg(feature = "ui")]
    #[test]
    fn c_abi_ui_typed_queries_roundtrip_without_json() {
        let html = b"<style>html,body{margin:0}#box{position:absolute;left:12px;top:24px;width:80px;height:40px;overflow:auto}</style><div id='box' class='card'><input id='inp'></div>";
        let empty = ForgeaxByteSlice {
            ptr: std::ptr::null(),
            len: 0,
        };
        let mut doc = 0u64;
        let rc = unsafe {
            forgeax_ui_create(
                ForgeaxByteSlice {
                    ptr: html.as_ptr(),
                    len: html.len(),
                },
                320,
                240,
                1.0,
                empty,
                empty,
                empty,
                &mut doc,
            )
        };
        assert_eq!(rc, FORGEAX_OK);
        assert_ne!(doc, 0);

        let mut lv = -1.0f64;
        assert_eq!(unsafe { forgeax_ui_layout_version(doc, &mut lv) }, FORGEAX_OK);
        assert!(lv >= 0.0);

        let mut needs_tick = 0u8;
        assert_eq!(unsafe { forgeax_ui_needs_clock_tick(doc, &mut needs_tick) }, FORGEAX_OK);
        assert_eq!(needs_tick, 1);
        let mut initial_rgba = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        assert_eq!(unsafe { forgeax_ui_paint_rgba(doc, &mut initial_rgba) }, FORGEAX_OK);
        unsafe { crate::abi_types::forgeax_native_bytes_release(initial_rgba.release_ctx) };
        assert_eq!(unsafe { forgeax_ui_needs_clock_tick(doc, &mut needs_tick) }, FORGEAX_OK);
        assert_eq!(needs_tick, 0);
        let mut next_wake = 0.0f64;
        assert_eq!(unsafe { forgeax_ui_next_animation_wake_ms(doc, &mut next_wake) }, FORGEAX_OK);
        assert!(next_wake.is_infinite() && next_wake.is_sign_positive());

        // Query #box via typed ui_query_selector_all (scope = root via hit or query).
        let sel = b"#box";
        let mut hit_id = 0u64;
        assert_eq!(unsafe { forgeax_ui_hit(doc, 85.0, 58.0, &mut hit_id) }, FORGEAX_OK);
        assert_ne!(hit_id, 0);

        let mut matched = 0u8;
        assert_eq!(
            unsafe {
                forgeax_ui_matches_selector(
                    doc,
                    hit_id,
                    ForgeaxByteSlice {
                        ptr: sel.as_ptr(),
                        len: sel.len(),
                    },
                    &mut matched,
                )
            },
            FORGEAX_OK
        );
        assert_eq!(matched, 1);

        let mut q_bytes = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        let inp_sel = b"#inp";
        assert_eq!(
            unsafe {
                forgeax_ui_query_selector_all(
                    doc,
                    hit_id,
                    ForgeaxByteSlice {
                        ptr: inp_sel.as_ptr(),
                        len: inp_sel.len(),
                    },
                    &mut q_bytes,
                )
            },
            FORGEAX_OK
        );
        assert_eq!(q_bytes.len, 8);
        let inp_id = u64::from_le_bytes(
            unsafe { std::slice::from_raw_parts(q_bytes.ptr, 8) }
                .try_into()
                .unwrap(),
        );
        unsafe { crate::abi_types::forgeax_native_bytes_release(q_bytes.release_ctx) };

        let mut rect_bytes = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        assert_eq!(unsafe { forgeax_ui_rect(doc, hit_id, &mut rect_bytes) }, FORGEAX_OK);
        assert_eq!(rect_bytes.len, 32);
        unsafe { crate::abi_types::forgeax_native_bytes_release(rect_bytes.release_ctx) };

        let mut scroll_bytes = ForgeaxOwnedBytes {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        };
        assert_eq!(
            unsafe { forgeax_ui_scroll_metrics(doc, hit_id, &mut scroll_bytes) },
            FORGEAX_OK
        );
        assert_eq!(scroll_bytes.len, 64);
        unsafe { crate::abi_types::forgeax_native_bytes_release(scroll_bytes.release_ctx) };

        let mut can_focus = 0u8;
        assert_eq!(unsafe { forgeax_ui_can_focus(doc, inp_id, &mut can_focus) }, FORGEAX_OK);
        assert_eq!(can_focus, 1);

        let mut focused = 999u64;
        assert_eq!(unsafe { forgeax_ui_focused(doc, &mut focused) }, FORGEAX_OK);
        assert_eq!(focused, 0);

        let mut modal = 999u64;
        assert_eq!(unsafe { forgeax_ui_active_modal(doc, &mut modal) }, FORGEAX_OK);
        assert_eq!(modal, 0);

        let mut axes = 0u32;
        assert_eq!(unsafe { forgeax_ui_touch_pan_axes(doc, hit_id, &mut axes) }, FORGEAX_OK);

        let mut has_det = 0u8;
        assert_eq!(
            unsafe { forgeax_ui_has_detached_candidates(doc, &mut has_det) },
            FORGEAX_OK
        );

        let retained_raw = hit_id.to_le_bytes();
        let mut swept = 0u32;
        assert_eq!(
            unsafe {
                forgeax_ui_collect_detached(
                    doc,
                    ForgeaxByteSlice {
                        ptr: retained_raw.as_ptr(),
                        len: retained_raw.len(),
                    },
                    &mut swept,
                )
            },
            FORGEAX_OK
        );

        assert_eq!(unsafe { forgeax_ui_dispose(doc) }, FORGEAX_OK);
    }
}
