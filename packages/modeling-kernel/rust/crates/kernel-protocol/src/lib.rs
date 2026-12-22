//! Platform-independent `FXM1` command batch protocol and generational session runtime
//! over `forgeax-modeling-kernel`.
//!
//! Designed to be mounted identically across:
//! - ForgeAX Layer 1 Game Native Extension Registry SPI (`kernel-native-ext`, `"forgeax.modeling"`)
//! - WebAssembly (`mk_protocol_invoke` in `forgeax-modeling-kernel-wasm`)
//! - Embedded Rust hosts & tests

pub mod exec;
pub mod rpc;
pub mod surface_rpc;
pub mod wire;

use forgeax_modeling_kernel::arena::{Arena, Handle};
#[cfg(feature = "bake")]
use forgeax_modeling_kernel::bake::full::FullBakeSession;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::mesh::EditMesh;
#[cfg(feature = "rpc-mesh")]
use forgeax_modeling_kernel::query::interference::PartSet;
#[cfg(feature = "rpc-mesh")]
use forgeax_modeling_kernel::query::tri_bvh::TriangleBvh;

use crate::exec::{exec_fxm1, exec_fxm1_parallel};
use crate::rpc::{compiled_rpc_routes, dispatch_rpc};
use crate::surface_rpc::exec_surface_generate_pbr;
use crate::wire::FXM1_VERSION;

/// Extension identifier registered in ForgeAX `NativeExtensionRegistry`.
pub const EXTENSION_NAME: &str = "forgeax.modeling";

/// Compiled kernel feature bitmask returned by `"info"`.
pub fn feature_mask() -> u32 {
    let mut mask = 0u32;
    if cfg!(feature = "runtime-poly") {
        mask |= 1 << 0;
    }
    if cfg!(feature = "runtime-cad") {
        mask |= 1 << 1;
    }
    if cfg!(feature = "full") {
        mask |= 1 << 2;
    }
    mask
}

/// Active Cargo feature flags compiled into this protocol build, derived directly from `#[cfg]`.
pub fn compiled_features() -> Vec<&'static str> {
    let mut features = Vec::new();
    if cfg!(feature = "runtime-poly") {
        features.push("runtime-poly");
    }
    if cfg!(feature = "rpc-mesh") {
        features.push("rpc-mesh");
    }
    if cfg!(feature = "nurbs") {
        features.push("nurbs");
    }
    if cfg!(feature = "freeform") {
        features.push("freeform");
    }
    if cfg!(feature = "quad") {
        features.push("quad");
    }
    if cfg!(feature = "bake") {
        features.push("bake");
    }
    if cfg!(feature = "drawing") {
        features.push("drawing");
    }
    if cfg!(feature = "runtime-cad") {
        features.push("runtime-cad");
    }
    if cfg!(feature = "full") {
        features.push("full");
    }
    features
}

/// Unified generational handle store owned by the protocol runtime.
///
/// Serves as the single authority for `EditMesh`, `TriangleBvh`, `PartSet`,
/// `OwnedSurfaceLocator`, and `FullBakeSession` handles across both the Native Extension SPI
/// (`"forgeax.modeling"`) and WebAssembly (`modeling-kernel-wasm`).
pub struct ProtocolRuntime {
    pub meshes: Arena<EditMesh>,
    #[cfg(feature = "nurbs")]
    pub(crate) nurbs_locators: Arena<crate::rpc::nurbs::OwnedSurfaceLocator>,
    #[cfg(feature = "rpc-mesh")]
    pub tri_bvhs: Arena<TriangleBvh>,
    #[cfg(feature = "rpc-mesh")]
    pub part_sets: Arena<PartSet>,
    #[cfg(feature = "bake")]
    pub bake_sessions: Arena<FullBakeSession>,
}

impl ProtocolRuntime {
    pub fn new() -> Self {
        Self {
            meshes: Arena::new(),
            #[cfg(feature = "nurbs")]
            nurbs_locators: Arena::new(),
            #[cfg(feature = "rpc-mesh")]
            tri_bvhs: Arena::new(),
            #[cfg(feature = "rpc-mesh")]
            part_sets: Arena::new(),
            #[cfg(feature = "bake")]
            bake_sessions: Arena::new(),
        }
    }

    #[inline]
    pub fn mesh(&self, handle: u64) -> Result<&EditMesh, KernelError> {
        self.meshes
            .get(Handle(handle))
            .ok_or_else(KernelError::invalid_handle)
    }

    #[inline]
    pub fn mesh_mut(&mut self, handle: u64) -> Result<&mut EditMesh, KernelError> {
        self.meshes
            .get_mut(Handle(handle))
            .ok_or_else(KernelError::invalid_handle)
    }

    /// Total live retained handles across every arena owned by `ProtocolRuntime`.
    pub fn live_handle_count(&self) -> usize {
        #[allow(unused_mut)]
        let mut total = self.meshes.live_count();
        #[cfg(feature = "nurbs")]
        {
            total += self.nurbs_locators.live_count();
        }
        #[cfg(feature = "rpc-mesh")]
        {
            total += self.tri_bvhs.live_count() + self.part_sets.live_count();
        }
        #[cfg(feature = "bake")]
        {
            total += self.bake_sessions.live_count();
        }
        total
    }

    pub fn reset(&mut self) {
        self.meshes.clear();
        #[cfg(feature = "nurbs")]
        {
            self.nurbs_locators.clear();
        }
        #[cfg(feature = "rpc-mesh")]
        {
            self.tri_bvhs.clear();
            self.part_sets.clear();
        }
        #[cfg(feature = "bake")]
        {
            self.bake_sessions.clear();
        }
    }
}

impl Default for ProtocolRuntime {
    fn default() -> Self {
        Self::new()
    }
}

/// Dispatch one platform-independent protocol method (`method`, `payload`) -> binary response.
///
/// Supported methods:
/// - `"info"` -> UTF-8 JSON `{ protocol, version, features, compiledFeatures, liveHandles, parallel, rpcRoutes }`
/// - `"fxm1.exec"` -> standalone `FXM1` command batch stream (`session_handle == 0`) -> `FXR1` receipt
/// - `"fxm1.exec_parallel"` -> `FXP1` multi-batch envelope -> `FXP1` receipt envelope
/// - `"surface.generate_pbr"` -> procedural PBR texture generator
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    method: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match method {
        "info" => {
            let parallel = !cfg!(target_arch = "wasm32");
            let routes: String = compiled_rpc_routes()
                .iter()
                .map(|r| format!("\"{r}\""))
                .collect::<Vec<_>>()
                .join(",");
            let features: String = compiled_features()
                .iter()
                .map(|f| format!("\"{f}\""))
                .collect::<Vec<_>>()
                .join(",");
            let json = format!(
                "{{\"protocol\":\"FXM1\",\"version\":{},\"features\":{},\"compiledFeatures\":[{}],\"liveHandles\":{},\"parallel\":{},\"rpcRoutes\":[{}]}}",
                FXM1_VERSION,
                feature_mask(),
                features,
                rt.live_handle_count(),
                parallel,
                routes
            );
            Ok(json.into_bytes())
        }
        "fxm1.exec" => exec_fxm1(payload),
        "fxm1.exec_parallel" => exec_fxm1_parallel(payload),
        "surface.generate_pbr" => exec_surface_generate_pbr(payload),
        m if m.starts_with("rpc.") => dispatch_rpc(rt, m, payload),
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown modeling protocol method '{method}'"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::*;
    use forgeax_modeling_kernel::query::export_mesh::EXPORT_PACKET_MAGIC;

    fn push_op(w: &mut BinWriter, opcode: u16, op_payload: &[u8]) {
        w.push_bytes(&opcode.to_le_bytes());
        w.push_bytes(&0u16.to_le_bytes());
        w.push_u32(op_payload.len() as u32);
        w.push_bytes(op_payload);
    }

    fn push_str(w: &mut BinWriter, s: &str) {
        w.push_u32(s.len() as u32);
        w.push_bytes(s.as_bytes());
    }

    fn build_sample_batch(session_handle: u64, size: [f64; 3]) -> Vec<u8> {
        let mut w = BinWriter::with_capacity(256);
        w.push_u32(FXM1_MAGIC);
        w.push_u32(FXM1_VERSION);
        w.push_u64(session_handle);
        w.push_u32(6); // 6 ops

        // 1. box
        let mut box_p = BinWriter::with_capacity(80);
        for v in size {
            box_p.push_bytes(&v.to_le_bytes());
        }
        for s in [1u32, 1, 1] {
            box_p.push_u32(s);
        }
        for c in [0.0f64, 0.0, 0.0] {
            box_p.push_bytes(&c.to_le_bytes());
        }
        push_str(&mut box_p, "body");
        push_str(&mut box_p, "metal");
        push_op(&mut w, OP_BOX, &box_p.finish());

        // 2. inset all faces (per-face)
        let mut inset_p = BinWriter::with_capacity(24);
        inset_p.push_bytes(&0.05f64.to_le_bytes());
        inset_p.push_bytes(&[1u8]); // PerFace
        push_str(&mut inset_p, "panel");
        push_op(&mut w, OP_INSET, &inset_p.finish());

        // 3. auto UV
        let mut uv_p = BinWriter::with_capacity(32);
        uv_p.push_bytes(&45.0f64.to_le_bytes());
        uv_p.push_bytes(&[1u8]);
        uv_p.push_u32(512);
        uv_p.push_bytes(&2.0f64.to_le_bytes());
        uv_p.push_bytes(&[1u8, 0u8]); // allow_rotate=true, uv0
        push_op(&mut w, OP_UV_AUTO, &uv_p.finish());

        // 4. export FMEX
        push_op(
            &mut w,
            OP_EXPORT_FMEX,
            br#"{"key":"crate","normals":{"mode":"weighted"}}"#,
        );

        // 5. export FXEM
        push_op(&mut w, OP_EXPORT_FXEM, &[]);

        // 6. stats
        push_op(&mut w, OP_MESH_STATS, &[]);

        w.finish()
    }

    #[test]
    fn ephemeral_fxm1_batch_builds_and_exports_fmex_and_fxem() {
        let mut rt = ProtocolRuntime::new();
        let batch = build_sample_batch(0, [1.0, 0.8, 0.6]);
        let receipt = dispatch(&mut rt, "fxm1.exec", &batch).unwrap();
        assert_eq!(rt.live_handle_count(), 0);

        let mut r = BinReader::new(&receipt);
        assert_eq!(r.read_u32().unwrap(), FXR1_MAGIC);
        assert_eq!(r.read_u32().unwrap(), FXM1_VERSION);
        assert_eq!(r.read_u64().unwrap(), 0);
        let faces = r.read_u32().unwrap();
        let verts = r.read_u32().unwrap();
        let blobs = r.read_u32().unwrap();
        assert!(faces >= 30);
        assert!(verts >= 24);
        assert_eq!(blobs, 3);

        let k0 = r.read_u32().unwrap();
        let b0 = r.read_blob().unwrap();
        assert_eq!(k0, BLOB_FMEX);
        assert_eq!(
            u32::from_le_bytes(b0[0..4].try_into().unwrap()),
            EXPORT_PACKET_MAGIC
        );

        let k1 = r.read_u32().unwrap();
        let b1 = r.read_blob().unwrap();
        assert_eq!(k1, BLOB_FXEM);
        assert!(b1.len() > 64);

        let k2 = r.read_u32().unwrap();
        let b2 = r.read_blob().unwrap();
        assert_eq!(k2, BLOB_STATS_JSON);
        let stats = std::str::from_utf8(b2).unwrap();
        assert!(stats.contains("\"closed\":true"));
    }

    #[test]
    fn parallel_fxp1_batch_matches_sequential_byte_for_byte() {
        let mut rt = ProtocolRuntime::new();
        let batches: Vec<Vec<u8>> = (1..=8)
            .map(|i| build_sample_batch(0, [i as f64 * 0.25, 0.5, 0.5]))
            .collect();

        let mut env = BinWriter::with_capacity(2048);
        env.push_u32(FXP1_MAGIC);
        env.push_u32(FXM1_VERSION);
        env.push_u32(batches.len() as u32);
        for b in &batches {
            env.push_u32(b.len() as u32);
            env.push_bytes(b);
        }

        let parallel_out = dispatch(&mut rt, "fxm1.exec_parallel", &env.finish()).unwrap();
        let mut r = BinReader::new(&parallel_out);
        assert_eq!(r.read_u32().unwrap(), FXP1_MAGIC);
        assert_eq!(r.read_u32().unwrap(), FXM1_VERSION);
        assert_eq!(r.read_u32().unwrap(), batches.len() as u32);

        for b in &batches {
            let par_receipt = r.read_blob().unwrap();
            let seq_receipt = dispatch(&mut rt, "fxm1.exec", b).unwrap();
            assert_eq!(par_receipt, seq_receipt.as_slice());
        }
    }

    #[test]
    fn rejects_removed_session_and_reset_methods_and_nonzero_session_handles() {
        let mut rt = ProtocolRuntime::new();
        for (method, payload) in [
            ("session.create", &[][..]),
            ("session.destroy", &1u64.to_le_bytes()[..]),
            ("fxm1.reset", &[][..]),
        ] {
            let err = dispatch(&mut rt, method, payload).unwrap_err();
            assert_eq!(err.code, KernelErrorCode::CapabilityUnavailable);
            assert!(err.reason.contains("unknown modeling protocol method"));
        }

        let nonzero_batch = build_sample_batch(1, [1.0, 1.0, 1.0]);
        let err_exec = dispatch(&mut rt, "fxm1.exec", &nonzero_batch).unwrap_err();
        assert_eq!(err_exec.code, KernelErrorCode::Precondition);

        let mut env = BinWriter::with_capacity(512);
        env.push_u32(FXP1_MAGIC);
        env.push_u32(FXM1_VERSION);
        env.push_u32(1);
        env.push_u32(nonzero_batch.len() as u32);
        env.push_bytes(&nonzero_batch);
        let err_par = dispatch(&mut rt, "fxm1.exec_parallel", &env.finish()).unwrap_err();
        assert_eq!(err_par.code, KernelErrorCode::Precondition);

        let info = String::from_utf8(dispatch(&mut rt, "info", &[]).unwrap()).unwrap();
        assert!(!info.contains("liveSessions"));
        assert!(info.contains("\"liveHandles\":0"));
    }

    #[test]
    fn internal_reset_advances_generations_and_raw_fxm1_reset_leaves_live_meshes_intact() {
        let mut rt = ProtocolRuntime::new();
        let h1 = rt.meshes.insert(EditMesh::new()).0;
        assert_eq!(rt.live_handle_count(), 1);
        let info_before = String::from_utf8(dispatch(&mut rt, "info", &[]).unwrap()).unwrap();
        assert!(info_before.contains("\"liveHandles\":1"));

        // Raw legacy fxm1.reset is rejected as an unknown method without harming live meshes.
        let rejected = dispatch(&mut rt, "fxm1.reset", &[]).unwrap_err();
        assert_eq!(rejected.code, KernelErrorCode::CapabilityUnavailable);
        assert!(rt.mesh(h1).is_ok());

        // Internal runtime clear (used on native extension unload) advances generations so stale handles never alias.
        rt.reset();
        assert_eq!(rt.live_handle_count(), 0);
        let h2 = rt.meshes.insert(EditMesh::new()).0;
        assert_ne!(h1, h2);
        assert_eq!(
            rt.mesh(h1).err().expect("stale handle must fail").code,
            KernelErrorCode::InvalidHandle
        );
        assert!(rt.meshes.remove(Handle(h1)).is_none());
        assert!(rt.mesh(h2).is_ok());
        assert!(rt.meshes.remove(Handle(h2)).is_some());
    }
}
