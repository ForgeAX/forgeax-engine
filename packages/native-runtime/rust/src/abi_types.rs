//! Pure C-ABI value types, zero-copy `Arc<Vec<u8>>` owned byte handoff, and thread-local error state.

use std::cell::RefCell;
use std::ffi::c_void;
use std::slice;
use std::sync::Arc;

pub const FORGEAX_OK: i32 = 0;
pub const FORGEAX_ERR: i32 = -1;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ForgeaxByteSlice {
    pub ptr: *const u8,
    pub len: usize,
}

impl ForgeaxByteSlice {
    pub unsafe fn as_slice<'a>(self) -> &'a [u8] {
        if self.ptr.is_null() || self.len == 0 {
            &[]
        } else {
            unsafe { slice::from_raw_parts(self.ptr, self.len) }
        }
    }

    pub unsafe fn as_str<'a>(self) -> Result<&'a str, String> {
        let bytes = unsafe { self.as_slice() };
        std::str::from_utf8(bytes).map_err(|e| format!("invalid UTF-8 across C-ABI: {e}"))
    }
}

enum OwnedBytesReleaser {
    #[allow(dead_code)]
    Vec(Arc<Vec<u8>>),
    External {
        ptr: *mut u8,
        len: usize,
        free_fn: unsafe extern "C" fn(*mut u8, usize, *mut c_void),
        free_ctx: *mut c_void,
    },
}

// Safety: extension free callbacks are required by `forgeax_ext_abi.h` to be thread-safe
// (V8 ArrayBuffer BackingStore deleters may run on background GC threads).
unsafe impl Send for OwnedBytesReleaser {}
unsafe impl Sync for OwnedBytesReleaser {}

impl Drop for OwnedBytesReleaser {
    fn drop(&mut self) {
        if let Self::External {
            ptr,
            len,
            free_fn,
            free_ctx,
        } = *self
        {
            unsafe { free_fn(ptr, len, free_ctx) };
        }
    }
}

/// Zero-copy owned byte buffer backed by either an `Arc<Vec<u8>>` or an external extension
/// buffer with its own thread-safe deleter.
/// Safe to pass to V8 `ArrayBuffer::NewBackingStore` whose deleter may run on any GC thread:
/// the deleter invokes `forgeax_native_bytes_release(release_ctx)` which drops the releaser.
#[repr(C)]
pub struct ForgeaxOwnedBytes {
    pub ptr: *mut u8,
    pub len: usize,
    pub release_ctx: *mut c_void,
}

impl ForgeaxOwnedBytes {
    pub fn empty() -> Self {
        Self {
            ptr: std::ptr::null_mut(),
            len: 0,
            release_ctx: std::ptr::null_mut(),
        }
    }

    pub fn from_vec(bytes: Vec<u8>) -> Self {
        if bytes.is_empty() {
            return Self::empty();
        }
        Self::from_arc(Arc::new(bytes))
    }

    pub fn from_arc(arc: Arc<Vec<u8>>) -> Self {
        let len = arc.len();
        if len == 0 {
            return Self::empty();
        }
        let ptr = arc.as_ptr() as *mut u8;
        let releaser = Box::new(OwnedBytesReleaser::Vec(arc));
        let release_ctx = Box::into_raw(releaser) as *mut c_void;
        Self {
            ptr,
            len,
            release_ctx,
        }
    }

    pub fn from_external(
        ptr: *mut u8,
        len: usize,
        free_fn: unsafe extern "C" fn(*mut u8, usize, *mut c_void),
        free_ctx: *mut c_void,
    ) -> Self {
        if ptr.is_null() || len == 0 {
            return Self::empty();
        }
        let releaser = Box::new(OwnedBytesReleaser::External {
            ptr,
            len,
            free_fn,
            free_ctx,
        });
        let release_ctx = Box::into_raw(releaser) as *mut c_void;
        Self {
            ptr,
            len,
            release_ctx,
        }
    }

    pub fn from_string(text: String) -> Self {
        Self::from_vec(text.into_bytes())
    }
}

thread_local! {
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

pub fn clear_last_error() {
    LAST_ERROR.with(|slot| slot.borrow_mut().clear());
}

pub fn set_last_error(message: String) {
    LAST_ERROR.with(|slot| {
        let mut guard = slot.borrow_mut();
        guard.clear();
        guard.push_str(&message);
    });
}

#[no_mangle]
pub extern "C" fn forgeax_native_last_error() -> ForgeaxByteSlice {
    LAST_ERROR.with(|slot| {
        let guard = slot.borrow();
        if guard.is_empty() {
            ForgeaxByteSlice {
                ptr: std::ptr::null(),
                len: 0,
            }
        } else {
            ForgeaxByteSlice {
                ptr: guard.as_ptr(),
                len: guard.len(),
            }
        }
    })
}

/// Drops the releaser backing a `ForgeaxOwnedBytes` returned across the C-ABI.
/// Thread-safe: safe to call from V8 background GC deleter threads.
#[no_mangle]
pub unsafe extern "C" fn forgeax_native_bytes_release(release_ctx: *mut c_void) {
    if !release_ctx.is_null() {
        let _ = unsafe { Box::from_raw(release_ctx as *mut OwnedBytesReleaser) };
    }
}
