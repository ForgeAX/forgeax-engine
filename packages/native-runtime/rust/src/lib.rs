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
pub mod config;
pub mod events;
pub mod ext_registry;
pub mod handle_table;
pub mod io_vfs;
pub mod registry;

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
}
