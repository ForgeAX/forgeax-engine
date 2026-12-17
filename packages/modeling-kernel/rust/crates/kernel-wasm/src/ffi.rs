/// Borrow an input in WASM linear memory. Empty ABI inputs may carry offset 0.
///
/// # Safety
/// Nonempty spans must be aligned, initialized, and readable for the borrow.
/// The caller keeps the allocation alive and excludes overlapping writes.
#[inline]
pub(crate) unsafe fn input_slice<'a, T>(ptr: u32, len: usize) -> &'a [T] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const T, len)
    }
}

/// Borrow writable WASM scratch storage.
///
/// # Safety
/// Nonempty spans must be aligned, initialized, writable, and exclusively
/// borrowed for the returned lifetime. The caller keeps the allocation alive.
#[inline]
pub(crate) unsafe fn output_slice<'a, T>(ptr: u32, len: usize) -> &'a mut [T] {
    if len == 0 {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(ptr as *mut T, len)
    }
}
