//! ForgeAX Game Native Extension Registry SPI (`forgeax_ext_abi.h`) carrier for
//! `forgeax-modeling-kernel`.
//!
//! Mounts `"forgeax.modeling"` into `packages/native-runtime`'s `NativeExtensionRegistry` via:
//! - Dynamic library loading (`ext_load_library` -> symbol `forgeax_ext_init`) on Desktop & Android.
//! - Static registration (`forgeax_ext_register(forgeax_ext_init())`) on iOS, Android, & Desktop.
//!
//! Zero edits to `packages/native-runtime/schema/native-abi.schema.json`:
//! - Input payloads are borrowed zero-copy slices from the host TypedArray / ArrayBuffer.
//! - Output payloads transfer ownership zero-copy via `out_free` (`free_boxed_bytes`) directly
//!   into the host V8 `ArrayBuffer` backing store.
//! - Stateless `fxm1.exec` and `fxm1.exec_parallel` execute without holding the runtime mutex so
//!   multi-asset runtime procedural builds scale across OS cores without blocking retained handles.

use std::ffi::{c_char, c_void};
use std::sync::{Mutex, OnceLock};

use forgeax_modeling_kernel_protocol::exec::{exec_fxm1, exec_fxm1_parallel};
use forgeax_modeling_kernel_protocol::{dispatch, ProtocolRuntime};

/// Must match `FORGEAX_EXT_ABI_VERSION` in `packages/native-runtime/include/forgeax_ext_abi.h`.
pub const FORGEAX_EXT_ABI_VERSION: u32 = 1;

pub type ForgeaxExtFreeFn = unsafe extern "C" fn(*mut u8, usize, *mut c_void);

pub type ForgeaxExtInvokeFn = unsafe extern "C" fn(
    method_utf8: *const c_char,
    method_len: usize,
    input_ptr: *const u8,
    input_len: usize,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
    out_free: *mut Option<ForgeaxExtFreeFn>,
    out_free_ctx: *mut *mut c_void,
    err_buf: *mut c_char,
    err_cap: usize,
) -> i32;

#[repr(C)]
pub struct ForgeaxExtDescriptor {
    pub abi_version: u32,
    pub name: *const c_char,
    pub invoke: Option<ForgeaxExtInvokeFn>,
    pub on_unload: Option<unsafe extern "C" fn()>,
}

// SAFETY: `ForgeaxExtDescriptor` holds only a `'static` NUL-terminated ASCII string pointer
// and stateless `extern "C"` function pointers.
unsafe impl Sync for ForgeaxExtDescriptor {}

static EXT_NAME: &[u8] = b"forgeax.modeling\0";

static RUNTIME: OnceLock<Mutex<ProtocolRuntime>> = OnceLock::new();

fn runtime() -> &'static Mutex<ProtocolRuntime> {
    RUNTIME.get_or_init(|| Mutex::new(ProtocolRuntime::new()))
}

/// Thread-safe custom deleter handed to V8's `ArrayBuffer` BackingStore.
unsafe extern "C" fn free_boxed_bytes(ptr: *mut u8, len: usize, _ctx: *mut c_void) {
    if !ptr.is_null() && len > 0 {
        let _ = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    }
}

fn write_error(err_buf: *mut c_char, err_cap: usize, msg: &str) {
    if err_buf.is_null() || err_cap == 0 {
        return;
    }
    let bytes = msg.as_bytes();
    let n = bytes.len().min(err_cap - 1);
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), err_buf as *mut u8, n);
        *(err_buf as *mut u8).add(n) = 0;
    }
}

unsafe extern "C" fn modeling_ext_invoke(
    method_utf8: *const c_char,
    method_len: usize,
    input_ptr: *const u8,
    input_len: usize,
    out_ptr: *mut *mut u8,
    out_len: *mut usize,
    out_free: *mut Option<ForgeaxExtFreeFn>,
    out_free_ctx: *mut *mut c_void,
    err_buf: *mut c_char,
    err_cap: usize,
) -> i32 {
    let result = std::panic::catch_unwind(|| -> Result<Vec<u8>, String> {
        if method_utf8.is_null() || method_len == 0 {
            return Err("method name must not be empty".to_owned());
        }
        let method_bytes = std::slice::from_raw_parts(method_utf8 as *const u8, method_len);
        let method = std::str::from_utf8(method_bytes)
            .map_err(|_| "method name is not valid UTF-8".to_owned())?;

        let input: &[u8] = if input_len == 0 {
            &[]
        } else if input_ptr.is_null() {
            return Err("input pointer is null with non-zero length".to_owned());
        } else {
            std::slice::from_raw_parts(input_ptr, input_len)
        };

        // Stateless FXM1 batches execute lock-free across OS threads.
        if method == "fxm1.exec" {
            return exec_fxm1(input).map_err(|e| format!("{}: {}", e.field, e.reason));
        }
        if method == "fxm1.exec_parallel" {
            return exec_fxm1_parallel(input).map_err(|e| format!("{}: {}", e.field, e.reason));
        }

        let mut guard = runtime()
            .lock()
            .map_err(|_| "modeling runtime mutex poisoned".to_owned())?;
        dispatch(&mut guard, method, input).map_err(|e| format!("{}: {}", e.field, e.reason))
    });

    match result {
        Ok(Ok(bytes)) => {
            if !out_ptr.is_null() && !out_len.is_null() {
                if bytes.is_empty() {
                    *out_ptr = std::ptr::null_mut();
                    *out_len = 0;
                    if !out_free.is_null() {
                        *out_free = None;
                    }
                    if !out_free_ctx.is_null() {
                        *out_free_ctx = std::ptr::null_mut();
                    }
                } else {
                    let boxed: Box<[u8]> = bytes.into_boxed_slice();
                    let len = boxed.len();
                    let raw = Box::into_raw(boxed) as *mut u8;
                    *out_ptr = raw;
                    *out_len = len;
                    if !out_free.is_null() {
                        *out_free = Some(free_boxed_bytes);
                    }
                    if !out_free_ctx.is_null() {
                        *out_free_ctx = std::ptr::null_mut();
                    }
                }
            }
            0
        }
        Ok(Err(msg)) => {
            write_error(err_buf, err_cap, &msg);
            -1
        }
        Err(_) => {
            write_error(err_buf, err_cap, "panic inside forgeax.modeling extension");
            -2
        }
    }
}

unsafe extern "C" fn modeling_ext_unload() {
    if let Ok(mut guard) = runtime().lock() {
        guard.reset();
    }
}

static DESCRIPTOR: ForgeaxExtDescriptor = ForgeaxExtDescriptor {
    abi_version: FORGEAX_EXT_ABI_VERSION,
    name: EXT_NAME.as_ptr() as *const c_char,
    invoke: Some(modeling_ext_invoke),
    on_unload: Some(modeling_ext_unload),
};

/// Dynamic library & static registration entrypoint (`forgeax_ext_abi.h`).
#[no_mangle]
pub extern "C" fn forgeax_ext_init() -> *const ForgeaxExtDescriptor {
    &DESCRIPTOR
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CStr;

    #[test]
    fn ext_descriptor_matches_forgeax_ext_abi_v1_and_roundtrips_info() {
        let desc = unsafe { &*forgeax_ext_init() };
        assert_eq!(desc.abi_version, FORGEAX_EXT_ABI_VERSION);
        let name = unsafe { CStr::from_ptr(desc.name) }.to_str().unwrap();
        assert_eq!(name, "forgeax.modeling");
        let invoke = desc.invoke.unwrap();

        let method = "info";
        let mut out_ptr: *mut u8 = std::ptr::null_mut();
        let mut out_len: usize = 0;
        let mut out_free: Option<ForgeaxExtFreeFn> = None;
        let mut out_ctx: *mut c_void = std::ptr::null_mut();
        let mut err = [0i8; 256];

        let rc = unsafe {
            invoke(
                method.as_ptr() as *const c_char,
                method.len(),
                std::ptr::null(),
                0,
                &mut out_ptr,
                &mut out_len,
                &mut out_free,
                &mut out_ctx,
                err.as_mut_ptr(),
                err.len(),
            )
        };
        assert_eq!(rc, 0);
        assert!(!out_ptr.is_null());
        assert!(out_len > 0);
        let json = unsafe { std::str::from_utf8(std::slice::from_raw_parts(out_ptr, out_len)) }
            .unwrap()
            .to_owned();
        assert!(json.contains("\"protocol\":\"FXM1\""));
        assert!(json.contains("\"parallel\":true"));

        if let Some(free_fn) = out_free {
            unsafe { free_fn(out_ptr, out_len, out_ctx) };
        }
    }
}
