//! Platform-independent binary RPC adapters migrated out of `modeling-kernel-wasm`.
//!
//! Domain RPC methods with structured validation errors return `[status: u8, ...payload]`:
//! - `status == 0`: success binary/JSON payload
//! - `status == 1`: structured domain error JSON (`BevelError` / `FontError` / `ModelingError`)
//!
//! Scalar/handle/raw-buffer RPC methods return raw little-endian bytes directly.
//! Kernel/malformed-wire errors propagate as `Err(KernelError)`.

use core::hint::black_box;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};

use crate::ProtocolRuntime;

#[cfg(feature = "rpc-mesh")]
pub mod analysis;
#[cfg(feature = "bake")]
pub mod bake_jobs;
#[cfg(feature = "runtime-poly")]
pub mod boolean_full_ops;
#[cfg(feature = "rpc-mesh")]
pub mod compute_jobs;
#[cfg(feature = "rpc-mesh")]
pub mod drawing_bvh_ops;
#[cfg(feature = "freeform")]
pub mod freeform_blend;
#[cfg(feature = "freeform")]
pub mod freeform_eval;
#[cfg(feature = "freeform")]
pub mod freeform_tess;
#[cfg(feature = "rpc-mesh")]
pub mod interference_motion_ops;
#[cfg(feature = "rpc-mesh")]
pub mod mesh_intersect;
#[cfg(feature = "rpc-mesh")]
pub mod mesh_ops;
#[cfg(feature = "nurbs")]
pub mod nurbs;
#[cfg(feature = "rpc-mesh")]
pub mod ops_ext_jobs;
#[cfg(feature = "quad")]
pub mod quad;
#[cfg(feature = "runtime-poly")]
pub mod query_export;
#[cfg(feature = "rpc-mesh")]
pub mod sweep_drawing_ops;
#[cfg(feature = "runtime-poly")]
pub mod texture_ops;
#[cfg(feature = "rpc-mesh")]
pub mod uv_jobs;
#[cfg(feature = "rpc-mesh")]
pub mod uv_trim_ops;

/// Pack a `(status, blob)` domain reply into a single `[status: u8, ...blob]` wire buffer.
pub fn pack_rpc_reply(status: i32, blob: Vec<u8>) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + blob.len());
    out.push(status as u8);
    out.extend_from_slice(&blob);
    out
}

type RpcHandler = fn(&mut ProtocolRuntime, &str, &[u8]) -> Result<Vec<u8>, KernelError>;

#[cfg(feature = "freeform")]
#[inline(never)]
fn dispatch_freeform_eval(
    _rt: &mut ProtocolRuntime,
    sub: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    freeform_eval::dispatch(sub, payload)
}

#[cfg(feature = "freeform")]
#[inline(never)]
fn dispatch_freeform_blend(
    _rt: &mut ProtocolRuntime,
    sub: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    freeform_blend::dispatch(sub, payload)
}

// Keep each RPC domain as an indirect table entry so neither LLVM LTO nor Binaryen `wasm-opt -Oz`
// fuses all 24 domain dispatchers into a single monolithic WASM function (which would cause V8
// Liftoff to eagerly compile ~800 KB of bytecode on the first RPC call).
static RPC_ROUTES: &[(&str, RpcHandler)] = &[
    #[cfg(feature = "freeform")]
    ("rpc.ff.", dispatch_freeform_eval),
    #[cfg(feature = "freeform")]
    ("rpc.ff_bl.", dispatch_freeform_blend),
    #[cfg(feature = "freeform")]
    ("rpc.ff_tess.", freeform_tess::dispatch),
    #[cfg(feature = "nurbs")]
    ("rpc.nurbs.", nurbs::dispatch),
    #[cfg(feature = "quad")]
    ("rpc.quad.", quad::dispatch),
    #[cfg(feature = "bake")]
    ("rpc.bake.", bake_jobs::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.compute.", compute_jobs::dispatch),
    #[cfg(feature = "runtime-poly")]
    ("rpc.query.", query_export::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.ops_job.", ops_ext_jobs::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.intersect.", mesh_intersect::dispatch),
    #[cfg(feature = "runtime-poly")]
    ("rpc.bool_full.", boolean_full_ops::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.mesh_ops.", mesh_ops::dispatch),
    #[cfg(feature = "runtime-poly")]
    ("rpc.tex.", texture_ops::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.uv_trim.", uv_trim_ops::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.uv_job.", uv_jobs::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.bvh_draw.", drawing_bvh_ops::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.sweep_draw.", sweep_drawing_ops::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.interf.", interference_motion_ops::dispatch),
    #[cfg(feature = "rpc-mesh")]
    ("rpc.analysis.", analysis::dispatch),
];

/// Compiled RPC route prefixes derived directly from the active feature gates.
pub fn compiled_rpc_routes() -> Vec<&'static str> {
    RPC_ROUTES.iter().map(|&(prefix, _)| prefix).collect()
}

#[inline(never)]
pub fn dispatch_rpc(
    rt: &mut ProtocolRuntime,
    method: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    for &(prefix, handler) in black_box(RPC_ROUTES) {
        if let Some(sub) = method.strip_prefix(prefix) {
            return black_box(handler)(rt, sub, payload);
        }
    }

    let _ = (rt, payload);
    let required = if method.starts_with("rpc.ff.")
        || method.starts_with("rpc.ff_bl.")
        || method.starts_with("rpc.ff_tess.")
    {
        Some("freeform")
    } else if method.starts_with("rpc.nurbs.") {
        Some("nurbs")
    } else if method.starts_with("rpc.quad.") {
        Some("quad")
    } else if method.starts_with("rpc.bake.") {
        Some("bake")
    } else if method.starts_with("rpc.compute.")
        || method.starts_with("rpc.ops_job.")
        || method.starts_with("rpc.intersect.")
        || method.starts_with("rpc.mesh_ops.")
        || method.starts_with("rpc.uv_trim.")
        || method.starts_with("rpc.uv_job.")
        || method.starts_with("rpc.bvh_draw.")
        || method.starts_with("rpc.sweep_draw.")
        || method.starts_with("rpc.interf.")
        || method.starts_with("rpc.analysis.")
    {
        Some("rpc-mesh")
    } else {
        None
    };
    let active = crate::compiled_features().join(", ");
    let message = match required {
        Some(feat) => format!(
            "RPC method '{method}' requires kernel feature '{feat}' (active features: [{active}]); load the full modeling kernel with loadModelingKernel()"
        ),
        None => format!(
            "RPC method '{method}' is unknown or disabled by kernel features (active features: [{active}])"
        ),
    };
    Err(KernelError::new(
        KernelErrorCode::CapabilityUnavailable,
        "method",
        message,
    ))
}
