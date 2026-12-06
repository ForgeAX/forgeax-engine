//! Lightweight Game Native Extension Registry SPI (Layer 1/2).
//!
//! Keeps `forgeax-native-runtime` 100% free of game-specific business logic while enabling
//! games to register native modules via:
//! - Static registration (`forgeax_ext_register`) on iOS, Android, and Desktop.
//! - Dynamic library loading (`ext_load_library` -> symbol `forgeax_ext_init`) on Desktop & Android.
//!
//! Binary payloads cross the boundary zero-copy on input (`&[u8]` slice directly from JS TypedArray /
//! ArrayBuffer) and zero-copy on output when the extension supplies an `out_free` deleter.

use crate::abi_types::{set_last_error, ForgeaxOwnedBytes, FORGEAX_ERR, FORGEAX_OK};
use parking_lot::RwLock;
use std::collections::BTreeMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::{Arc, OnceLock};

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

type ForgeaxExtInitFn = unsafe extern "C" fn() -> *const ForgeaxExtDescriptor;

struct RegisteredExtension {
    invoke: ForgeaxExtInvokeFn,
    on_unload: Option<unsafe extern "C" fn()>,
    // Keep dynamically opened library handle alive for the lifetime of the registration
    // (not dlclosed while V8 ArrayBuffers backed by extension deleters may still exist).
    _lib_handle: usize,
}

static EXT_REGISTRY: OnceLock<RwLock<BTreeMap<String, Arc<RegisteredExtension>>>> = OnceLock::new();

fn ext_map() -> &'static RwLock<BTreeMap<String, Arc<RegisteredExtension>>> {
    EXT_REGISTRY.get_or_init(|| RwLock::new(BTreeMap::new()))
}

fn register_descriptor(
    desc_ptr: *const ForgeaxExtDescriptor,
    lib_handle: usize,
) -> Result<String, String> {
    if desc_ptr.is_null() {
        return Err("ext_register: descriptor pointer is null".to_owned());
    }
    let desc = unsafe { &*desc_ptr };
    if desc.abi_version != FORGEAX_EXT_ABI_VERSION {
        return Err(format!(
            "ext_register: abi_version mismatch (got {}, expected {})",
            desc.abi_version, FORGEAX_EXT_ABI_VERSION
        ));
    }
    if desc.name.is_null() {
        return Err("ext_register: extension name pointer is null".to_owned());
    }
    let name = unsafe { CStr::from_ptr(desc.name) }
        .to_str()
        .map_err(|e| format!("ext_register: invalid UTF-8 name: {e}"))?
        .trim()
        .to_owned();
    if name.is_empty() {
        return Err("ext_register: extension name must not be empty".to_owned());
    }
    let invoke = desc
        .invoke
        .ok_or_else(|| format!("ext_register({name}): invoke callback must not be null"))?;

    let entry = Arc::new(RegisteredExtension {
        invoke,
        on_unload: desc.on_unload,
        _lib_handle: lib_handle,
    });
    let prev = ext_map().write().insert(name.clone(), entry);
    if let Some(old) = prev {
        if let Some(unload) = old.on_unload {
            unsafe { unload() };
        }
    }
    Ok(name)
}

/// Static C-ABI registration entrypoint (iOS static lib, Android JNI_OnLoad, or custom host).
#[no_mangle]
pub extern "C" fn forgeax_ext_register(desc: *const ForgeaxExtDescriptor) -> i32 {
    match register_descriptor(desc, 0) {
        Ok(_) => FORGEAX_OK,
        Err(msg) => {
            set_last_error(msg);
            FORGEAX_ERR
        }
    }
}

/// Static C-ABI unregister helper.
#[no_mangle]
pub extern "C" fn forgeax_ext_unregister_c(name_utf8: *const c_char) -> i32 {
    if name_utf8.is_null() {
        return 0;
    }
    let Ok(name) = (unsafe { CStr::from_ptr(name_utf8) }).to_str() else {
        return 0;
    };
    if unregister_extension(name) {
        1
    } else {
        0
    }
}

pub fn unregister_extension(name: &str) -> bool {
    let removed = ext_map().write().remove(name);
    if let Some(old) = removed {
        if let Some(unload) = old.on_unload {
            unsafe { unload() };
        }
        true
    } else {
        false
    }
}

pub fn has_extension(name: &str) -> bool {
    ext_map().read().contains_key(name)
}

pub fn list_extensions_json() -> String {
    let names: Vec<String> = ext_map().read().keys().cloned().collect();
    serde_json::to_string(&names).unwrap_or_else(|_| "[]".to_owned())
}

/// Invokes a registered native extension method with zero-copy binary input and
/// zero-copy binary output (when the extension provides an `out_free` deleter).
pub fn invoke_extension(
    name: &str,
    method: &str,
    payload: &[u8],
) -> Result<ForgeaxOwnedBytes, String> {
    let ext = ext_map()
        .read()
        .get(name)
        .cloned()
        .ok_or_else(|| format!("ext_invoke: extension '{name}' is not registered"))?;

    let mut out_ptr: *mut u8 = std::ptr::null_mut();
    let mut out_len: usize = 0;
    let mut out_free: Option<ForgeaxExtFreeFn> = None;
    let mut out_free_ctx: *mut c_void = std::ptr::null_mut();
    let mut err_buf = [0u8; 512];

    let rc = unsafe {
        (ext.invoke)(
            method.as_ptr() as *const c_char,
            method.len(),
            if payload.is_empty() {
                std::ptr::null()
            } else {
                payload.as_ptr()
            },
            payload.len(),
            &mut out_ptr,
            &mut out_len,
            &mut out_free,
            &mut out_free_ctx,
            err_buf.as_mut_ptr() as *mut c_char,
            err_buf.len(),
        )
    };

    if rc != 0 {
        let nul_pos = err_buf.iter().position(|&b| b == 0).unwrap_or(err_buf.len());
        let detail = String::from_utf8_lossy(&err_buf[..nul_pos]).trim().to_owned();
        if detail.is_empty() {
            return Err(format!("ext_invoke({name}.{method}) failed with code {rc}"));
        }
        return Err(format!("ext_invoke({name}.{method}): {detail}"));
    }

    if out_ptr.is_null() || out_len == 0 {
        return Ok(ForgeaxOwnedBytes::empty());
    }

    if let Some(free_fn) = out_free {
        Ok(ForgeaxOwnedBytes::from_external(
            out_ptr,
            out_len,
            free_fn,
            out_free_ctx,
        ))
    } else {
        // Extension returned a borrowed static/thread-local slice without a deleter: copy safely.
        let copy = unsafe { std::slice::from_raw_parts(out_ptr, out_len) }.to_vec();
        Ok(ForgeaxOwnedBytes::from_vec(copy))
    }
}

/// Loads a dynamic extension library (`.dylib`, `.so`, `.dll`) and calls its exported
/// `forgeax_ext_init()` symbol to register the extension.
#[cfg(all(unix, not(target_os = "ios")))]
pub fn load_extension_library(path: &str) -> Result<String, String> {
    const RTLD_NOW: i32 = 2;
    extern "C" {
        fn dlopen(filename: *const c_char, flag: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlerror() -> *const c_char;
    }
    let cpath =
        CString::new(path).map_err(|_| "ext_load_library: path contains NUL byte".to_owned())?;
    let handle = unsafe { dlopen(cpath.as_ptr(), RTLD_NOW) };
    if handle.is_null() {
        let err_ptr = unsafe { dlerror() };
        let msg = if err_ptr.is_null() {
            "dlopen failed".to_owned()
        } else {
            unsafe { CStr::from_ptr(err_ptr) }.to_string_lossy().into_owned()
        };
        return Err(format!("ext_load_library({path}): {msg}"));
    }
    let csym = CString::new("forgeax_ext_init").unwrap();
    let sym = unsafe { dlsym(handle, csym.as_ptr()) };
    if sym.is_null() {
        return Err(format!(
            "ext_load_library({path}): missing exported symbol 'forgeax_ext_init'"
        ));
    }
    let init_fn: ForgeaxExtInitFn = unsafe { std::mem::transmute(sym) };
    let desc = unsafe { init_fn() };
    register_descriptor(desc, handle as usize)
}

#[cfg(target_os = "windows")]
pub fn load_extension_library(path: &str) -> Result<String, String> {
    extern "system" {
        fn LoadLibraryA(lpLibFileName: *const c_char) -> *mut c_void;
        fn GetProcAddress(hModule: *mut c_void, lpProcName: *const c_char) -> *mut c_void;
    }
    let cpath =
        CString::new(path).map_err(|_| "ext_load_library: path contains NUL byte".to_owned())?;
    let handle = unsafe { LoadLibraryA(cpath.as_ptr()) };
    if handle.is_null() {
        return Err(format!("ext_load_library({path}): LoadLibraryA failed"));
    }
    let csym = CString::new("forgeax_ext_init").unwrap();
    let sym = unsafe { GetProcAddress(handle, csym.as_ptr()) };
    if sym.is_null() {
        return Err(format!(
            "ext_load_library({path}): missing exported symbol 'forgeax_ext_init'"
        ));
    }
    let init_fn: ForgeaxExtInitFn = unsafe { std::mem::transmute(sym) };
    let desc = unsafe { init_fn() };
    register_descriptor(desc, handle as usize)
}

#[cfg(target_os = "ios")]
pub fn load_extension_library(path: &str) -> Result<String, String> {
    Err(format!(
        "ext_load_library({path}): dynamic library loading is unsupported on iOS; use static forgeax_ext_register()"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static FREE_COUNT: AtomicUsize = AtomicUsize::new(0);

    unsafe extern "C" fn test_free(ptr: *mut u8, len: usize, _ctx: *mut c_void) {
        if !ptr.is_null() && len > 0 {
            let _ = unsafe { Vec::from_raw_parts(ptr, len, len) };
            FREE_COUNT.fetch_add(1, Ordering::SeqCst);
        }
    }

    unsafe extern "C" fn test_invoke(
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
        let method = std::str::from_utf8(unsafe {
            std::slice::from_raw_parts(method_utf8 as *const u8, method_len)
        })
        .unwrap_or("");
        if method != "xor" {
            let msg = b"unknown method\0";
            let n = msg.len().min(err_cap);
            unsafe {
                std::ptr::copy_nonoverlapping(msg.as_ptr(), err_buf as *mut u8, n);
            }
            return -1;
        }
        let input = if input_ptr.is_null() || input_len == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(input_ptr, input_len) }
        };
        let mut out: Vec<u8> = input.iter().map(|b| b ^ 0x55).collect();
        let len = out.len();
        let ptr = out.as_mut_ptr();
        std::mem::forget(out);
        unsafe {
            *out_ptr = ptr;
            *out_len = len;
            *out_free = Some(test_free);
            *out_free_ctx = std::ptr::null_mut();
        }
        0
    }

    #[test]
    fn static_register_invoke_zero_copy_release_and_unregister() {
        let name = CString::new("test_game_ext").unwrap();
        let desc = ForgeaxExtDescriptor {
            abi_version: FORGEAX_EXT_ABI_VERSION,
            name: name.as_ptr(),
            invoke: Some(test_invoke),
            on_unload: None,
        };
        assert_eq!(forgeax_ext_register(&desc), FORGEAX_OK);
        assert!(has_extension("test_game_ext"));
        assert!(list_extensions_json().contains("test_game_ext"));

        let before_frees = FREE_COUNT.load(Ordering::SeqCst);
        let owned = invoke_extension("test_game_ext", "xor", &[0x10, 0x20, 0x30]).unwrap();
        assert_eq!(owned.len, 3);
        let bytes = unsafe { std::slice::from_raw_parts(owned.ptr, owned.len) };
        assert_eq!(bytes, &[0x45, 0x75, 0x65]);
        unsafe { crate::abi_types::forgeax_native_bytes_release(owned.release_ctx) };
        assert_eq!(FREE_COUNT.load(Ordering::SeqCst), before_frees + 1);

        let err = invoke_extension("test_game_ext", "bad", &[]).err().unwrap();
        assert!(err.contains("unknown method"));

        assert!(unregister_extension("test_game_ext"));
        assert!(!has_extension("test_game_ext"));
    }
}
