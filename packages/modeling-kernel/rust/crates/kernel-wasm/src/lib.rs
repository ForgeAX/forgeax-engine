//! Zero-copy C-ABI WASM carrier for `forgeax-modeling-kernel`.
//!
//! Compiles a single unified runtime (`KernelRuntime` + `ProtocolRuntime` + `Solid` C-ABI)
//! for both:
//! - `--no-default-features --features full` (`modeling_kernel.wasm`, default carrier)
//! - `--no-default-features --features runtime-poly` (`modeling_kernel_poly.wasm`, slim published contract)

mod ffi;

#[cfg(feature = "runtime-poly")]
#[path = "legacy.rs"]
mod legacy;
#[cfg(feature = "runtime-poly")]
pub use legacy::*;
