//! Platform-independent binary RPC adapters migrated out of `modeling-kernel-wasm`.
//!
//! Every RPC method returns `[status: u8, ...payload]`:
//! - `status == 0`: success binary/JSON payload
//! - `status == 1`: structured domain error JSON (`BevelError` / `FontError` / `ModelingError`)
//!
//! Kernel/malformed-wire errors propagate as `Err(KernelError)`.

use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};

use crate::ProtocolRuntime;

#[cfg(feature = "font")]
pub mod font;
#[cfg(feature = "freeform")]
pub mod freeform_blend;
#[cfg(feature = "freeform")]
pub mod freeform_eval;
#[cfg(feature = "nurbs")]
pub mod nurbs;

/// Pack a `(status, blob)` domain reply into a single `[status: u8, ...blob]` wire buffer.
pub fn pack_rpc_reply(status: i32, blob: Vec<u8>) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + blob.len());
    out.push(status as u8);
    out.extend_from_slice(&blob);
    out
}

pub fn dispatch_rpc(
    rt: &mut ProtocolRuntime,
    method: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    #[cfg(feature = "font")]
    if let Some(sub) = method.strip_prefix("rpc.font.") {
        return font::dispatch(sub, payload);
    }

    #[cfg(feature = "freeform")]
    if let Some(sub) = method.strip_prefix("rpc.ff.") {
        return freeform_eval::dispatch(sub, payload);
    }

    #[cfg(feature = "freeform")]
    if let Some(sub) = method.strip_prefix("rpc.ff_bl.") {
        return freeform_blend::dispatch(sub, payload);
    }

    #[cfg(feature = "nurbs")]
    if let Some(sub) = method.strip_prefix("rpc.nurbs.") {
        return nurbs::dispatch(rt, sub, payload);
    }

    let _ = (rt, payload);
    Err(KernelError::new(
        KernelErrorCode::CapabilityUnavailable,
        "method",
        format!("RPC method '{method}' is unknown or disabled by kernel features"),
    ))
}
