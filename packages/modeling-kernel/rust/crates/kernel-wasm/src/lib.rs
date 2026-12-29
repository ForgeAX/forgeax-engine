//! Zero-copy C-ABI WASM carrier for `forgeax-modeling-kernel`.
//!
//! - `--no-default-features --features runtime-core`: lean handle-resident solid ABI
//!   (`modeling_kernel_core.wasm`, zero `kernel-protocol` / RPC / surface / legacy exports).
//! - `--no-default-features --features runtime-poly` / `full`: legacy C-ABI & `FXM1` protocol
//!   (`modeling_kernel_poly.wasm`, `modeling_kernel.wasm`).

mod ffi;

#[cfg(all(feature = "runtime-core", not(feature = "runtime-poly")))]
mod solid_abi;
#[cfg(all(feature = "runtime-core", not(feature = "runtime-poly")))]
pub use solid_abi::*;

#[cfg(feature = "runtime-poly")]
#[path = "legacy.rs"]
mod legacy;
#[cfg(feature = "runtime-poly")]
pub use legacy::*;
