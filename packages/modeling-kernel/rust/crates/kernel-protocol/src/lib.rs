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
#[cfg(feature = "brep")]
use forgeax_modeling_kernel::brep::ops::OpCounts;
#[cfg(feature = "brep")]
use forgeax_modeling_kernel::brep::query::pieces::Piece;
#[cfg(feature = "brep")]
use forgeax_modeling_kernel::brep::types::BrepShape;
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::mesh::EditMesh;
#[cfg(feature = "rpc-mesh")]
use forgeax_modeling_kernel::query::interference::PartSet;
#[cfg(feature = "rpc-mesh")]
use forgeax_modeling_kernel::query::tri_bvh::TriangleBvh;

use crate::exec::{exec_fxm1, exec_fxm1_parallel, SessionState};
use crate::rpc::dispatch_rpc;
use crate::surface_rpc::exec_surface_generate_pbr;
use crate::wire::{BinReader, BinWriter, FXM1_VERSION};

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

/// Extensible arena entry for a retained [`BrepShape`] and optional derived analytic pieces.
#[cfg(feature = "brep")]
pub struct BrepEntry {
    pub shape: BrepShape,
    pub pieces: Option<Vec<Piece>>,
}

/// Retained modeling session & unified generational handle store.
///
/// Serves as the single authority for `EditMesh`, `BrepShape`, `TriangleBvh`, `PartSet`,
/// and `OwnedSurfaceLocator` handles across both the Native Extension SPI (`"forgeax.modeling"`)
/// and WebAssembly (`modeling-kernel-wasm`).
pub struct ProtocolRuntime {
    sessions: Arena<SessionState>,
    pub meshes: Arena<EditMesh>,
    #[cfg(feature = "nurbs")]
    pub(crate) nurbs_locators: Arena<crate::rpc::nurbs::OwnedSurfaceLocator>,
    #[cfg(feature = "brep")]
    pub brep_shapes: Arena<BrepEntry>,
    #[cfg(feature = "brep")]
    pub brep_ops_accum: OpCounts,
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
            sessions: Arena::new(),
            meshes: Arena::new(),
            #[cfg(feature = "nurbs")]
            nurbs_locators: Arena::new(),
            #[cfg(feature = "brep")]
            brep_shapes: Arena::new(),
            #[cfg(feature = "brep")]
            brep_ops_accum: OpCounts::default(),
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

    pub fn create_session(&mut self) -> u64 {
        self.sessions.insert(SessionState::new()).0
    }

    pub fn destroy_session(&mut self, handle: u64) -> bool {
        self.sessions.remove(Handle(handle)).is_some()
    }

    pub fn live_session_count(&self) -> usize {
        self.sessions.live_count()
    }

    pub fn reset(&mut self) {
        self.sessions = Arena::new();
        self.meshes = Arena::new();
        #[cfg(feature = "nurbs")]
        {
            self.nurbs_locators = Arena::new();
        }
        #[cfg(feature = "brep")]
        {
            self.brep_shapes = Arena::new();
            self.brep_ops_accum = OpCounts::default();
        }
        #[cfg(feature = "rpc-mesh")]
        {
            self.tri_bvhs = Arena::new();
            self.part_sets = Arena::new();
        }
        #[cfg(feature = "bake")]
        {
            self.bake_sessions = Arena::new();
        }
    }

    pub fn session_mut(&mut self, handle: u64) -> Result<&mut SessionState, KernelError> {
        self.sessions
            .get_mut(Handle(handle))
            .ok_or_else(KernelError::invalid_handle)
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
/// - `"info"` -> UTF-8 JSON `{ protocol, version, features, liveSessions, parallel }`
/// - `"session.create"` -> `[handle: u64 LE]`
/// - `"session.destroy"` -> input `[handle: u64 LE]`, output `[removed: u32 LE]`
/// - `"fxm1.exec"` -> `FXM1` command batch stream -> `FXR1` receipt
/// - `"fxm1.exec_parallel"` -> `FXP1` multi-batch envelope -> `FXP1` receipt envelope
/// - `"fxm1.reset"` -> clears all retained sessions
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    method: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match method {
        "info" => {
            let parallel = !cfg!(target_arch = "wasm32");
            let json = format!(
                "{{\"protocol\":\"FXM1\",\"version\":{},\"features\":{},\"liveSessions\":{},\"parallel\":{}}}",
                FXM1_VERSION,
                feature_mask(),
                rt.live_session_count(),
                parallel
            );
            Ok(json.into_bytes())
        }
        "session.create" => {
            let handle = rt.create_session();
            let mut w = BinWriter::with_capacity(8);
            w.push_u64(handle);
            Ok(w.finish())
        }
        "session.destroy" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let removed = u32::from(rt.destroy_session(handle));
            let mut w = BinWriter::with_capacity(4);
            w.push_u32(removed);
            Ok(w.finish())
        }
        "fxm1.exec" => exec_fxm1(rt, payload),
        "fxm1.exec_parallel" => exec_fxm1_parallel(payload),
        "surface.generate_pbr" => exec_surface_generate_pbr(payload),
        "fxm1.reset" => {
            rt.reset();
            Ok(Vec::new())
        }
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
        assert_eq!(rt.live_session_count(), 0);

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
    fn retained_session_lifecycle_and_reset() {
        let mut rt = ProtocolRuntime::new();
        let h_bytes = dispatch(&mut rt, "session.create", &[]).unwrap();
        let handle = u64::from_le_bytes(h_bytes.try_into().unwrap());
        assert_ne!(handle, 0);
        assert_eq!(rt.live_session_count(), 1);

        let batch = build_sample_batch(handle, [1.0, 1.0, 1.0]);
        let receipt = dispatch(&mut rt, "fxm1.exec", &batch).unwrap();
        let mut r = BinReader::new(&receipt);
        assert_eq!(r.read_u32().unwrap(), FXR1_MAGIC);
        assert_eq!(r.read_u32().unwrap(), FXM1_VERSION);
        assert_eq!(r.read_u64().unwrap(), handle);

        let destroyed = dispatch(&mut rt, "session.destroy", &handle.to_le_bytes()).unwrap();
        assert_eq!(u32::from_le_bytes(destroyed.try_into().unwrap()), 1);
        assert_eq!(rt.live_session_count(), 0);
    }
}
