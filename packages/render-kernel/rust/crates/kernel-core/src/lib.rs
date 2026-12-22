//! ForgeAX RenderKernel Core (backend-agnostic Rust core compiled to both wasm32 and native).

pub mod arena;
pub mod cull;
pub mod draw_list;
pub mod handles;
pub mod light_bvh;
pub mod planner;
pub mod pso;
pub mod scene;
pub mod slab;

use crate::arena::FrameBumpArena;
use crate::cull::{execute_cull, CullParams, CullRecord};
use crate::draw_list::DrawItem;
use crate::handles::HandleError;
use crate::planner::{plan_and_lower_frame, PlanError, PlanResultStats, TransientTexturePool};
use crate::pso::PsoTable;
use crate::scene::{
    DeltaError, DynamicTextureMeta, DynamicTextureUpdateOutcome, MaterialMeta, MeshMeta,
    RetainedRenderScene,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KernelCoreError {
    Handle(HandleError),
    Delta(DeltaError),
    Plan(PlanError),
    FrameNotActive,
    FrameAlreadyActive,
}

impl KernelCoreError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Handle(HandleError::Invalid)
            | Self::Delta(DeltaError::InvalidHandle(_))
            | Self::Plan(PlanError::InvalidCullHandle) => "kernel-handle-invalid",
            Self::Handle(HandleError::StaleGeneration) => "kernel-handle-stale-generation",
            Self::Handle(HandleError::AlreadyDestroyed) => "kernel-handle-already-destroyed",
            Self::Handle(HandleError::CapacityExceeded) => "kernel-budget-exceeded",
            Self::Delta(DeltaError::MalformedHeader | DeltaError::MalformedPayload) => {
                "kernel-delta-malformed"
            }
            Self::Delta(DeltaError::VersionMismatch) => "kernel-protocol-version-mismatch",
            Self::Delta(DeltaError::BaseMismatch) => "kernel-delta-base-mismatch",
            Self::Plan(PlanError::MalformedStream)
            | Self::FrameNotActive
            | Self::FrameAlreadyActive => "kernel-command-stream-malformed",
            Self::Plan(PlanError::PassResourceConflict) => "kernel-pass-resource-conflict",
            Self::Plan(PlanError::TempTextureOutOfScope) => "kernel-temp-texture-out-of-scope",
        }
    }
}

impl From<HandleError> for KernelCoreError {
    fn from(e: HandleError) -> Self {
        Self::Handle(e)
    }
}
impl From<DeltaError> for KernelCoreError {
    fn from(e: DeltaError) -> Self {
        Self::Delta(e)
    }
}
impl From<PlanError> for KernelCoreError {
    fn from(e: PlanError) -> Self {
        Self::Plan(e)
    }
}

/// Complete backend-agnostic RenderKernel state machine.
pub struct RenderKernelCore {
    pub scene: RetainedRenderScene,
    pub slabs: slab::SceneSlabs,
    pub pso_table: PsoTable,
    pub rt_pool: TransientTexturePool,
    pub arena: FrameBumpArena,
    pub culls: Vec<CullRecord>,
    pub resolved_phys_cmds: Vec<u32>,
    pub submitted_bitmap: Vec<u32>,
    pub draw_instance_rows: Vec<u32>,
    /// Instance-row slots of the last planned frame's occlusion candidates: base, count.
    pub occlusion_slots: [u32; 2],
    /// Indirect arguments and slot-to-draw table of the last planned frame's occluded draws.
    pub occlusion_draws: draw_list::OcclusionDraws,
    pub(crate) draw_items_scratch: Vec<DrawItem>,
    pub active_frame_id: Option<u64>,
    pub surface_width: u32,
    pub surface_height: u32,
    next_cull_id: u32,
}

impl Default for RenderKernelCore {
    fn default() -> Self {
        Self::new()
    }
}

impl RenderKernelCore {
    pub fn new() -> Self {
        Self {
            scene: RetainedRenderScene::new(),
            slabs: slab::SceneSlabs::new(),
            pso_table: PsoTable::new(),
            rt_pool: TransientTexturePool::new(),
            arena: FrameBumpArena::with_capacity(16384, 4096, 16384, 65536),
            culls: Vec::with_capacity(16),
            resolved_phys_cmds: Vec::with_capacity(8192),
            submitted_bitmap: Vec::with_capacity(128),
            draw_instance_rows: Vec::with_capacity(4096),
            occlusion_slots: [0, 0],
            occlusion_draws: draw_list::OcclusionDraws::default(),
            draw_items_scratch: Vec::with_capacity(2048),
            active_frame_id: None,
            surface_width: 1,
            surface_height: 1,
            next_cull_id: 1,
        }
    }

    pub fn register_mesh(&mut self, meta: MeshMeta) -> Result<u32, KernelCoreError> {
        Ok(self.scene.meshes.insert(meta)?)
    }

    pub fn register_mesh_with_id(&mut self, id: u32, meta: MeshMeta) -> Result<(), KernelCoreError> {
        Ok(self.scene.meshes.insert_at(id, meta)?)
    }

    pub fn update_mesh_submeshes(
        &mut self,
        id: u32,
        submeshes: Vec<scene::SubmeshRange>,
    ) -> Result<(), KernelCoreError> {
        let mesh = self.scene.meshes.get_mut(id)?;
        mesh.submeshes = submeshes;
        Ok(())
    }

    pub fn destroy_mesh(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.meshes.remove(id)?;
        Ok(())
    }

    pub fn destroy_mesh_reserved(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.meshes.remove_reserved(id)?;
        Ok(())
    }

    pub fn register_texture(&mut self, width: u32, height: u32, format: u8) -> Result<u32, KernelCoreError> {
        Ok(self.scene.textures.insert((width, height, format))?)
    }

    pub fn register_texture_with_id(
        &mut self,
        id: u32,
        width: u32,
        height: u32,
        format: u8,
    ) -> Result<(), KernelCoreError> {
        Ok(self.scene.textures.insert_at(id, (width, height, format))?)
    }

    pub fn destroy_texture(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.textures.remove(id)?;
        Ok(())
    }

    pub fn destroy_texture_reserved(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.textures.remove_reserved(id)?;
        Ok(())
    }

    pub fn register_dynamic_texture(
        &mut self,
        width: u32,
        height: u32,
        format: u8,
    ) -> Result<u32, KernelCoreError> {
        Ok(self.scene.dynamic_textures.insert(DynamicTextureMeta {
            width,
            height,
            format,
            revision: 0,
            view_generation: 1,
            in_place_updates: 0,
            reallocations: 0,
        })?)
    }

    pub fn update_dynamic_texture(
        &mut self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
    ) -> Result<bool, KernelCoreError> {
        Ok(self.scene.update_dynamic_texture(id, revision, width, height)?)
    }

    pub fn update_dynamic_texture_outcome(
        &mut self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
    ) -> Result<DynamicTextureUpdateOutcome, KernelCoreError> {
        Ok(self
            .scene
            .update_dynamic_texture_outcome(id, revision, width, height)?)
    }

    pub fn destroy_dynamic_texture(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.dynamic_textures.remove(id)?;
        Ok(())
    }

    pub fn register_buffer(&mut self, byte_size: u32) -> Result<u32, KernelCoreError> {
        Ok(self.scene.buffers.insert(byte_size)?)
    }

    pub fn register_buffer_with_id(&mut self, id: u32, byte_size: u32) -> Result<(), KernelCoreError> {
        Ok(self.scene.buffers.insert_at(id, byte_size)?)
    }

    pub fn validate_buffer(&self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.buffers.get(id)?;
        Ok(())
    }

    pub fn destroy_buffer(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.buffers.remove(id)?;
        Ok(())
    }

    pub fn destroy_buffer_reserved(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.buffers.remove_reserved(id)?;
        Ok(())
    }

    pub fn register_sampler(&mut self, hash: u32) -> Result<u32, KernelCoreError> {
        Ok(self.scene.samplers.insert(hash)?)
    }

    pub fn destroy_sampler(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.samplers.remove(id)?;
        Ok(())
    }

    pub fn register_shader(&mut self, layout_family_id: u32) -> Result<u32, KernelCoreError> {
        Ok(self.scene.shaders.insert(layout_family_id)?)
    }

    pub fn register_shader_with_id(
        &mut self,
        id: u32,
        layout_family_id: u32,
    ) -> Result<(), KernelCoreError> {
        Ok(self.scene.shaders.insert_at(id, layout_family_id)?)
    }

    pub fn destroy_shader(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.shaders.remove(id)?;
        Ok(())
    }

    pub fn destroy_shader_reserved(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.shaders.remove_reserved(id)?;
        Ok(())
    }

    pub fn register_material(&mut self, meta: MaterialMeta) -> Result<u32, KernelCoreError> {
        Ok(self.scene.materials.insert(meta)?)
    }

    pub fn register_material_with_id(
        &mut self,
        id: u32,
        meta: MaterialMeta,
    ) -> Result<(), KernelCoreError> {
        Ok(self.scene.materials.insert_at(id, meta)?)
    }

    pub fn destroy_material(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.materials.remove(id)?;
        Ok(())
    }

    pub fn destroy_material_reserved(&mut self, id: u32) -> Result<(), KernelCoreError> {
        self.scene.materials.remove_reserved(id)?;
        Ok(())
    }

    pub fn commit_scene_delta(&mut self, bytes: &[u8]) -> Result<u32, KernelCoreError> {
        Ok(self.scene.apply_scene_delta_with_slabs(&mut self.slabs, bytes)?)
    }

    /// Propagates dirty local TRS hierarchy rows inside `self.slabs` into `self.scene`
    /// (updating world transforms, world AABBs, and GPU dirty rows in one Rust pass).
    pub fn propagate_slabs_and_sync(&mut self) -> u32 {
        self.slabs.propagate_hierarchy_transforms(&mut self.scene)
    }

    /// Flushes directly-authored world transforms from `self.slabs.global_transforms` into `self.scene`.
    pub fn flush_direct_slabs(&mut self) -> u32 {
        self.slabs.flush_direct_global_transforms(&mut self.scene)
    }

    /// Computes skinning joints in Rust directly from `self.slabs.global_transforms` into `self.scene.skin_joints`.
    pub fn compute_skinned_joints(&mut self, bindings: &[slab::SkinBoneBinding]) -> u32 {
        self.slabs.compute_skinned_joints(bindings, &mut self.scene)
    }

    pub fn begin_frame(
        &mut self,
        frame_id: u64,
        surface_width: u32,
        surface_height: u32,
    ) -> Result<(), KernelCoreError> {
        if self.active_frame_id.is_some() {
            return Err(KernelCoreError::FrameAlreadyActive);
        }
        self.active_frame_id = Some(frame_id);
        self.surface_width = surface_width.max(1);
        self.surface_height = surface_height.max(1);
        self.arena.reset();
        self.culls.clear();
        self.next_cull_id = 1;
        Ok(())
    }

    /// Closes the active frame without planning or submitting it. The next `begin_frame`
    /// starts clean; a host uses this when it rejects a frame before its submit.
    pub fn abandon_frame(&mut self) {
        self.active_frame_id = None;
    }

    pub fn cull(&mut self, params: &CullParams) -> Result<&CullRecord, KernelCoreError> {
        if self.active_frame_id.is_none() {
            return Err(KernelCoreError::FrameNotActive);
        }
        let cull_id = self.next_cull_id;
        self.next_cull_id += 1;
        let rec = execute_cull(cull_id, &self.scene, params, &mut self.arena);
        self.culls.push(rec);
        Ok(self.culls.last().unwrap())
    }

    pub fn submit_frame(&mut self, input_cmds: &[u32]) -> Result<PlanResultStats, KernelCoreError> {
        let frame_id = self
            .active_frame_id
            .take()
            .ok_or(KernelCoreError::FrameNotActive)?;
        let stats = plan_and_lower_frame(
            frame_id,
            self.surface_width,
            self.surface_height,
            input_cmds,
            &self.scene,
            &self.culls,
            &mut self.pso_table,
            &mut self.rt_pool,
            &mut self.arena,
            &mut self.draw_items_scratch,
            &mut self.resolved_phys_cmds,
            &mut self.submitted_bitmap,
            &mut self.draw_instance_rows,
            &mut self.occlusion_draws,
        )?;
        self.occlusion_slots = stats.occlusion_slots;
        Ok(stats)
    }

    pub fn is_object_submitted(&self, row: usize) -> bool {
        let w = row >> 5;
        if w >= self.submitted_bitmap.len() {
            return false;
        }
        (self.submitted_bitmap[w] & (1u32 << (row & 31))) != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cull::{CULL_FLAG_COMPUTE_VISIBLE_BOUNDS, CULL_FLAG_CULL_LIGHTS};
    use crate::draw_list::{
        DRAW_FLAG_INSTANCING, DRAW_FLAG_SORT_BY_QUEUE, SORT_BACK_TO_FRONT, SORT_MATERIAL_PSO,
    };
    use crate::planner::{
        cmd_header, CMD_ACQUIRE_TEMP_TEX, CMD_BEGIN_RENDER_PASS, CMD_DRAW_RENDERERS,
        CMD_END_RENDER_PASS, PHYS_DRAW_INDEXED, PHYS_ENSURE_POOL_TEX, PHYS_SET_BIND_GROUP,
        TEMP_TEXTURE_TAG_BIT,
    };
    use crate::pso::{BGL_SLOT_VIEW, LAYOUT_FAMILY_SCENE_4BGL};
    use crate::scene::{
        DELTA_FLAG_BASELINE, OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE,
        OP_REMOVE_OBJECTS, OP_SET_TRANSFORMS, OP_UPSERT_OBJECTS, SCENE_DELTA_HEADER_BYTES,
        SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
    };

    fn push_u32(buf: &mut Vec<u8>, v: u32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    fn push_f32(buf: &mut Vec<u8>, v: f32) {
        buf.extend_from_slice(&v.to_le_bytes());
    }
    fn push_f64(buf: &mut Vec<u8>, v: f64) {
        buf.extend_from_slice(&v.to_le_bytes());
    }

    #[test]
    fn generational_handle_rejects_stale_and_double_destroy() {
        let mut core = RenderKernelCore::new();
        let h1 = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 36,
                vertex_count: 24,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        core.destroy_mesh(h1).unwrap();
        assert!(core.destroy_mesh(h1).is_err());
        let h2 = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 36,
                vertex_count: 24,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        assert_ne!(h1, h2);
        assert!(core.destroy_mesh(h1).is_err());
    }

    #[test]
    fn dynamic_texture_same_size_update_preserves_view_generation() {
        let mut core = RenderKernelCore::new();
        let dt = core.register_dynamic_texture(256, 256, 1).unwrap();
        assert_eq!(core.update_dynamic_texture(dt, 1, 256, 256).unwrap(), false);
        assert_eq!(core.update_dynamic_texture(dt, 2, 256, 256).unwrap(), false);
        let meta = core.scene.dynamic_textures.get(dt).unwrap();
        assert_eq!(meta.view_generation, 1);
        assert_eq!(meta.in_place_updates, 2);
        // Resize triggers view_generation bump
        assert_eq!(core.update_dynamic_texture(dt, 3, 512, 512).unwrap(), true);
        let meta = core.scene.dynamic_textures.get(dt).unwrap();
        assert_eq!(meta.view_generation, 2);
        assert_eq!(meta.reallocations, 1);
    }

    #[test]
    fn full_frame_delta_cull_instancing_and_rt_pooling() {
        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 36,
                vertex_count: 24,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        let shader = core.register_shader(1).unwrap();
        let mat = core
            .register_material(MaterialMeta {
                shader_program_id: shader,
                layout_family_id: 1,
                render_state_bits: 0x01,
                variant_flags: 0,
                queue: 1000,
                param_bytes: vec![0; 64],
                param_dirty: false,
                dynamic_tex_refs: vec![],
                bind_group_generation: 1,
            })
            .unwrap();

        // Build FXK1 baseline SceneDelta with 2 identical objects inside frustum + 1 outside
        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 3);
        for oid in 1u32..=3 {
            push_u32(&mut payload, oid);
            push_u32(&mut payload, mesh);
            push_u32(&mut payload, 1); // sub_start=0, sub_count=1
            push_u32(&mut payload, mat);
            push_u32(&mut payload, 0xFFFF_FFFF);
            push_u32(
                &mut payload,
                OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | OBJ_FLAG_FRUSTUM_CULLED,
            );
            push_u32(&mut payload, 0);
            push_u32(&mut payload, (1000u32 << 16) | oid);
            for v in [-0.5f32, -0.5, -0.5, 0.5, 0.5, 0.5] {
                push_f32(&mut payload, v);
            }
        }
        push_u32(&mut payload, OP_SET_TRANSFORMS as u32);
        push_u32(&mut payload, 3);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, 2);
        push_u32(&mut payload, 3);
        let mats = [
            [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.5, 1.0],
            [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.2, 0.0, 0.5, 1.0],
            [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 50.0, 0.0, 0.5, 1.0],
        ];
        for m in mats {
            for f in m {
                push_f32(&mut payload, f);
            }
        }

        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1); // epoch
        push_u32(&mut delta, 1); // revision
        push_u32(&mut delta, 0); // base
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 2); // op_count
        push_u32(&mut delta, payload.len() as u32);
        push_f64(&mut delta, 0.016);
        push_f64(&mut delta, 0.016);
        push_f64(&mut delta, 0.016);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, 0);
        delta.extend_from_slice(&payload);

        assert_eq!(core.commit_scene_delta(&delta).unwrap(), 1);
        core.begin_frame(1, 1280, 800).unwrap();

        // Identity VP: NDC x,y in [-1,1], z in [0,1]
        let vp = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let cull = core
            .cull(&CullParams {
                view_proj: vp,
                camera_pos: [0.0, 0.0, 0.0],
                layer_mask: 0xFFFF_FFFF,
                flags: CULL_FLAG_CULL_LIGHTS | CULL_FLAG_COMPUTE_VISIBLE_BOUNDS,
                lod_bias: 0.0,
            })
            .unwrap();
        assert_eq!(cull.candidate_count, 3);
        assert_eq!(cull.visible_opaque_count, 2);
        let cull_id = cull.cull_id;

        // Record temp RT + render pass + drawRenderers (instancing folds 2 identical objects into 1 draw!)
        let mut cmds = Vec::new();
        let temp_rt = TEMP_TEXTURE_TAG_BIT | 1;
        cmds.extend_from_slice(&[
            cmd_header(CMD_ACQUIRE_TEMP_TEX, 7),
            temp_rt,
            1 | (1 << 8),
            0,
            0,
            1 | (1 << 16),
            0x10,
        ]);
        cmds.extend_from_slice(&[
            cmd_header(CMD_BEGIN_RENDER_PASS, 11),
            1,
            1, // 1 color, no depth
            temp_rt,
            0,
            0,
            0, // clear
            0,
            0,
            0,
            0x3F80_0000,
        ]);
        cmds.extend_from_slice(&[
            cmd_header(CMD_DRAW_RENDERERS, 11),
            cull_id,
            ((DRAW_FLAG_INSTANCING as u32) << 16) | ((SORT_MATERIAL_PSO as u32) << 8),
            (2499u32 << 16) | 0,
            0xFFFF_FFFF,
            0,
            1392,
            0,
            0,
            0,
            1,
        ]);
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));

        let stats = core.submit_frame(&cmds).unwrap();
        assert_eq!(stats.submitted_pass_count, 1);
        assert_eq!(stats.submitted_draw_count, 1); // Folded 2 instances into 1 drawIndexed!
        assert_eq!(stats.pool_allocations, 1);
        assert!(core.resolved_phys_cmds.iter().any(|&w| (w & 0xFFFF) as u16 == PHYS_ENSURE_POOL_TEX));
        assert!(core.resolved_phys_cmds.iter().any(|&w| (w & 0xFFFF) as u16 == PHYS_DRAW_INDEXED));
    }

    #[test]
    fn transient_pool_recycles_swapchain_slots_on_resize_and_preserves_offscreen_isolation() {
        use crate::planner::{CMD_DEF_BINDING_SET, PHYS_RETIRE_POOL_TEX, TEMP_TEXTURE_TAG_BIT};

        let mut core = RenderKernelCore::new();
        let build_frame = |width: u32, height: u32, temp_count: u32, to_swapchain: bool| -> Vec<u32> {
            let mut cmds = Vec::new();
            for i in 0..temp_count {
                let tid = TEMP_TEXTURE_TAG_BIT | (i + 1);
                cmds.extend_from_slice(&[
                    cmd_header(CMD_ACQUIRE_TEMP_TEX, 7),
                    tid,
                    5 | (1 << 8), // rgba16float, 1x
                    width,
                    height,
                    1 | (1 << 16),
                    0x14, // RENDER_ATTACHMENT | TEXTURE_BINDING
                ]);
            }
            for i in 0..temp_count {
                let tid = TEMP_TEXTURE_TAG_BIT | (i + 1);
                // Keep all temps overlapping in pass 0 (separate attachments) so each gets its own slot.
                cmds.extend_from_slice(&[
                    cmd_header(CMD_BEGIN_RENDER_PASS, 11),
                    i,
                    1,
                    tid,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                ]);
                // Reference temp 0 in later passes so temp 0 stays live across all passes.
                if i > 0 {
                    cmds.extend_from_slice(&[
                        cmd_header(CMD_DEF_BINDING_SET, 6),
                        i,
                        1,
                        0, // kind=0 texture, binding=0
                        TEMP_TEXTURE_TAG_BIT | 1,
                        0,
                    ]);
                }
                cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));
            }
            if to_swapchain {
                cmds.extend_from_slice(&[
                    cmd_header(CMD_BEGIN_RENDER_PASS, 11),
                    99,
                    1,
                    crate::pso::SURFACE_SWAPCHAIN_HANDLE,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                ]);
                for i in 0..temp_count {
                    cmds.extend_from_slice(&[
                        cmd_header(CMD_DEF_BINDING_SET, 6),
                        100 + i,
                        1,
                        0,
                        TEMP_TEXTURE_TAG_BIT | (i + 1),
                        0,
                    ]);
                }
                cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));
            }
            cmds
        };

        let extract_pool_ops = |phys: &[u32]| -> (Vec<(u32, u32, u32)>, Vec<u32>) {
            let mut ensures = Vec::new();
            let mut retires = Vec::new();
            let mut c = 0usize;
            while c < phys.len() {
                let hdr = phys[c];
                let op = (hdr & 0xFFFF) as u16;
                let len = (hdr >> 16) as usize;
                if op == PHYS_ENSURE_POOL_TEX && len >= 7 {
                    ensures.push((phys[c + 1], phys[c + 3], phys[c + 4]));
                } else if op == PHYS_RETIRE_POOL_TEX && len >= 2 {
                    retires.push(phys[c + 1]);
                }
                c += len;
            }
            (ensures, retires)
        };

        // Frame 1: swapchain at 0.90 (1440x660) with 3 overlapping transient RTs -> slots [1, 2, 3].
        core.begin_frame(1, 1440, 660).unwrap();
        let s1 = core.submit_frame(&build_frame(1440, 660, 3, true)).unwrap();
        assert_eq!(s1.pool_allocations, 3);
        let (e1, r1) = extract_pool_ops(&core.resolved_phys_cmds);
        assert_eq!(e1, vec![(1, 1440, 660), (2, 1440, 660), (3, 1440, 660)]);
        assert!(r1.is_empty());

        // Frame 2: offscreen reflector at 512x256 -> gets slot [4], leaving swapchain [1,2,3] intact.
        core.begin_frame(2, 512, 256).unwrap();
        let s2 = core.submit_frame(&build_frame(512, 256, 1, false)).unwrap();
        assert_eq!(s2.pool_allocations, 1);
        let (e2, r2) = extract_pool_ops(&core.resolved_phys_cmds);
        assert_eq!(e2, vec![(4, 512, 256)]);
        assert!(r2.is_empty());

        // Frame 3: steady swapchain at 1440x660 -> exact hit on [1, 2, 3], zero allocs.
        core.begin_frame(3, 1440, 660).unwrap();
        let s3 = core.submit_frame(&build_frame(1440, 660, 3, true)).unwrap();
        assert_eq!(s3.pool_allocations, 0);
        assert_eq!(s3.pool_reuses, 3);

        // Frame 4: dynamic renderScale 0.90 -> 0.80 (1280x586) with 2 RTs:
        // must recycle 2 of [1,2,3] IN PLACE (NOT allocate slots 5,6!), immediately retire the
        // leftover 3rd swapchain slot, and NOT touch offscreen slot 4!
        core.begin_frame(4, 1280, 586).unwrap();
        let s4 = core.submit_frame(&build_frame(1280, 586, 2, true)).unwrap();
        assert_eq!(s4.pool_allocations, 2);
        let (e4, r4) = extract_pool_ops(&core.resolved_phys_cmds);
        assert_eq!(e4.len(), 2);
        assert!(e4.iter().all(|&(slot, w, h)| slot <= 3 && w == 1280 && h == 586));
        assert_eq!(r4.len(), 1);
        assert!(r4[0] <= 3 && !e4.iter().any(|&(slot, _, _)| slot == r4[0]));

        // Frame 5: offscreen reflector at 512x256 -> STILL hits exact slot [4] with zero thrash!
        core.begin_frame(5, 512, 256).unwrap();
        let s5 = core.submit_frame(&build_frame(512, 256, 1, false)).unwrap();
        assert_eq!(s5.pool_allocations, 0);
        assert_eq!(s5.pool_reuses, 1);
        let (e5, _) = extract_pool_ops(&core.resolved_phys_cmds);
        assert_eq!(e5, vec![(4, 512, 256)]);

        // Frame 6 & 7: heterogeneous offscreen passes (128x128 + 64x64) must allocate their own
        // persistent slots instead of cannibalizing & shrinking the 512x256 offscreen slot [4]
        // (which would trigger pre_reclaim_resizing_pool_textures + poll_device_sync() thrash).
        core.begin_frame(6, 128, 128).unwrap();
        let s6 = core.submit_frame(&build_frame(128, 128, 1, false)).unwrap();
        assert_eq!(s6.pool_allocations, 1);
        let (e6, r6) = extract_pool_ops(&core.resolved_phys_cmds);
        assert_eq!(e6.len(), 1);
        assert_ne!(e6[0].0, 4, "128x128 offscreen pass must not recycle 512x256 offscreen slot 4");
        assert!(r6.is_empty());
        let slot_128 = e6[0].0;

        core.begin_frame(7, 64, 64).unwrap();
        let s7 = core.submit_frame(&build_frame(64, 64, 1, false)).unwrap();
        assert_eq!(s7.pool_allocations, 1);
        let (e7, r7) = extract_pool_ops(&core.resolved_phys_cmds);
        assert_eq!(e7.len(), 1);
        assert_ne!(e7[0].0, 4);
        assert_ne!(e7[0].0, slot_128);
        assert!(r7.is_empty());
        let slot_64 = e7[0].0;

        // Frame 8..10: returning to 512x256, 128x128, and 64x64 hits exact slots with zero allocs.
        core.begin_frame(8, 512, 256).unwrap();
        let s8 = core.submit_frame(&build_frame(512, 256, 1, false)).unwrap();
        assert_eq!(s8.pool_allocations, 0);
        assert_eq!(extract_pool_ops(&core.resolved_phys_cmds).0, vec![(4, 512, 256)]);

        core.begin_frame(9, 128, 128).unwrap();
        let s9 = core.submit_frame(&build_frame(128, 128, 1, false)).unwrap();
        assert_eq!(s9.pool_allocations, 0);
        assert_eq!(extract_pool_ops(&core.resolved_phys_cmds).0, vec![(slot_128, 128, 128)]);

        core.begin_frame(10, 64, 64).unwrap();
        let s10 = core.submit_frame(&build_frame(64, 64, 1, false)).unwrap();
        assert_eq!(s10.pool_allocations, 0);
        assert_eq!(extract_pool_ops(&core.resolved_phys_cmds).0, vec![(slot_64, 64, 64)]);
    }

    #[test]
    fn dirty_rows_dedup_swap_remove_and_trim_idle_scratch() {
        let mut scene = RetainedRenderScene::new();
        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 3);
        for oid in [10u32, 20u32, 30u32] {
            push_u32(&mut payload, oid);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, 0xFFFF_FFFF);
            push_u32(&mut payload, OBJ_FLAG_VISIBLE);
            push_u32(&mut payload, 0);
            push_u32(&mut payload, oid);
            for v in [-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
                push_f32(&mut payload, v);
            }
        }

        let mut delta = Vec::new();
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, payload.len() as u32);
        push_f64(&mut delta, 0.016);
        push_f64(&mut delta, 0.016);
        push_f64(&mut delta, 0.016);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, 0);
        delta.extend_from_slice(&payload);
        assert_eq!(scene.apply_scene_delta(&delta).unwrap(), 1);
        // Simulate GPU sync draining delta 1 before applying delta 2.
        assert_eq!(scene.transform_dirty_rows, vec![0, 1, 2]);
        scene.clear_dirty_rows();

        // Repeat OP_SET_TRANSFORMS for row 2 (id=30), then remove id=10 (row 0 swap-removes row 2 -> row 0).
        // Verify dedup and out-of-bounds removed tail filtering in merged_dirty_ranges.
        let mut p2 = Vec::new();
        push_u32(&mut p2, OP_SET_TRANSFORMS as u32);
        push_u32(&mut p2, 2);
        push_u32(&mut p2, 30);
        push_u32(&mut p2, 30);
        for _ in 0..2 {
            for &v in &[
                1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 5.0, 0.0, 0.0, 1.0,
            ] {
                push_f32(&mut p2, v);
            }
        }
        push_u32(&mut p2, OP_REMOVE_OBJECTS as u32);
        push_u32(&mut p2, 1);
        push_u32(&mut p2, 10);

        let mut d2 = Vec::new();
        push_u32(&mut d2, SCENE_DELTA_MAGIC);
        push_u32(&mut d2, SCENE_DELTA_VERSION);
        push_u32(&mut d2, 1);
        push_u32(&mut d2, 2);
        push_u32(&mut d2, 1);
        push_u32(&mut d2, 0);
        push_u32(&mut d2, 2);
        push_u32(&mut d2, p2.len() as u32);
        push_f64(&mut d2, 0.032);
        push_f64(&mut d2, 0.016);
        push_f64(&mut d2, 0.032);
        push_u32(&mut d2, 0);
        push_u32(&mut d2, 0);
        d2.extend_from_slice(&p2);
        assert_eq!(scene.apply_scene_delta(&d2).unwrap(), 2);
        assert_eq!(scene.object_count(), 2);
        assert_eq!(scene.transform_dirty_rows, vec![2, 0]);

        let mut ranges = Vec::new();
        scene.merged_dirty_ranges(&mut ranges);
        assert_eq!(ranges.len(), 1);
        assert_eq!(ranges[0].start_row, 0);
        assert_eq!(ranges[0].row_count, 1);

        // Phase B slab contract: OP_SET_TRANSFORMS skips object_id=0 holes and unchanged 64-byte
        // matrices without marking transform_dirty_rows!
        scene.clear_dirty_rows();
        let mut p3 = Vec::new();
        push_u32(&mut p3, OP_SET_TRANSFORMS as u32);
        push_u32(&mut p3, 2);
        push_u32(&mut p3, 0); // free slab hole
        push_u32(&mut p3, 30); // unchanged matrix [5, 0, 0, 1]
        for _ in 0..2 {
            for &v in &[
                1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 5.0, 0.0, 0.0, 1.0,
            ] {
                push_f32(&mut p3, v);
            }
        }
        let mut d3 = Vec::new();
        push_u32(&mut d3, SCENE_DELTA_MAGIC);
        push_u32(&mut d3, SCENE_DELTA_VERSION);
        push_u32(&mut d3, 1);
        push_u32(&mut d3, 3);
        push_u32(&mut d3, 2);
        push_u32(&mut d3, 0);
        push_u32(&mut d3, 1);
        push_u32(&mut d3, p3.len() as u32);
        push_f64(&mut d3, 0.048);
        push_f64(&mut d3, 0.016);
        push_f64(&mut d3, 0.048);
        push_u32(&mut d3, 0);
        push_u32(&mut d3, 0);
        d3.extend_from_slice(&p3);
        assert_eq!(scene.apply_scene_delta(&d3).unwrap(), 3);
        assert!(scene.transform_dirty_rows.is_empty());

        scene.clear_objects();
        assert_eq!(scene.object_count(), 0);
        assert!(scene.transform_dirty_rows.is_empty());
    }

    #[test]
    fn consecutive_deltas_accumulate_dirty_rows_and_lights_until_drained() {
        let mut core = RenderKernelCore::new();
        let mesh_id = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 3,
                vertex_count: 3,
                is_uint32_index: false,
                topology: 3,
                submeshes: Vec::new(),
            })
            .unwrap();
        let shader_id = core.register_shader(1).unwrap();
        let mat_id = core
            .register_material(MaterialMeta {
                shader_program_id: shader_id,
                layout_family_id: 1,
                render_state_bits: 0,
                variant_flags: 0,
                queue: 1000,
                param_bytes: vec![0; 64],
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 1,
            })
            .unwrap();

        let make_delta = |rev: u32, base: u32, flags: u32, op_count: u32, payload: &[u8]| {
            let mut d = Vec::with_capacity(64 + payload.len());
            d.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes());
            d.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes());
            d.extend_from_slice(&1u32.to_le_bytes());
            d.extend_from_slice(&rev.to_le_bytes());
            d.extend_from_slice(&base.to_le_bytes());
            d.extend_from_slice(&flags.to_le_bytes());
            d.extend_from_slice(&op_count.to_le_bytes());
            d.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            d.extend_from_slice(&0.0f64.to_le_bytes());
            d.extend_from_slice(&0.0f64.to_le_bytes());
            d.extend_from_slice(&0.0f64.to_le_bytes());
            d.extend_from_slice(&0u32.to_le_bytes());
            d.extend_from_slice(&0u32.to_le_bytes());
            d.extend_from_slice(payload);
            d
        };

        // Delta 1: baseline with 2 objects + 1 light.
        let mut p1 = Vec::new();
        p1.extend_from_slice(&(OP_UPSERT_OBJECTS as u32).to_le_bytes());
        p1.extend_from_slice(&2u32.to_le_bytes());
        for id in [1u32, 2u32] {
            p1.extend_from_slice(&id.to_le_bytes());
            p1.extend_from_slice(&mesh_id.to_le_bytes());
            p1.extend_from_slice(&1u32.to_le_bytes());
            p1.extend_from_slice(&mat_id.to_le_bytes());
            p1.extend_from_slice(&1u32.to_le_bytes());
            p1.extend_from_slice(&OBJ_FLAG_VISIBLE.to_le_bytes());
            p1.extend_from_slice(&0u32.to_le_bytes());
            p1.extend_from_slice(&((1000u32 << 16) | id).to_le_bytes());
            for v in [-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
                p1.extend_from_slice(&v.to_le_bytes());
            }
        }
        let d1 = make_delta(1, 0, DELTA_FLAG_BASELINE, 1, &p1);
        core.commit_scene_delta(&d1).unwrap();
        assert!(core.scene.lights_dirty);
        assert_eq!(core.scene.transform_dirty_rows, vec![0, 1]);

        // Delta 2: move only object 2 without draining GPU first.
        let mut p2 = Vec::new();
        p2.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
        p2.extend_from_slice(&1u32.to_le_bytes());
        p2.extend_from_slice(&2u32.to_le_bytes());
        for v in [
            1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 3.0, 0.0, 0.0, 1.0,
        ] {
            p2.extend_from_slice(&v.to_le_bytes());
        }
        let d2 = make_delta(2, 1, 0, 1, &p2);
        core.commit_scene_delta(&d2).unwrap();

        // Both row 0 (from delta 1) and row 1 (from delta 1+2) plus lights_dirty remain pending!
        assert!(core.scene.lights_dirty);
        assert_eq!(core.scene.transform_dirty_rows, vec![0, 1]);

        // Verify 3-state DynamicTextureUpdateOutcome.
        let dt = core.register_dynamic_texture(32, 32, 1).unwrap();
        assert_eq!(
            core.update_dynamic_texture_outcome(dt, 1, 32, 32).unwrap(),
            DynamicTextureUpdateOutcome::UpdatedInPlace
        );
        assert_eq!(
            core.update_dynamic_texture_outcome(dt, 1, 32, 32).unwrap(),
            DynamicTextureUpdateOutcome::Unchanged
        );
        assert_eq!(
            core.update_dynamic_texture_outcome(dt, 2, 64, 64).unwrap(),
            DynamicTextureUpdateOutcome::Reallocated
        );

        // Verify validate_buffer distinguishes valid vs stale/invalid handles.
        let buf = core.register_buffer(64).unwrap();
        assert!(core.validate_buffer(buf).is_ok());
        assert!(matches!(
            core.validate_buffer(0),
            Err(KernelCoreError::Handle(HandleError::Invalid))
        ));
        core.destroy_buffer(buf).unwrap();
        assert!(matches!(
            core.validate_buffer(buf),
            Err(KernelCoreError::Handle(HandleError::StaleGeneration))
        ));
    }

    #[test]
    fn back_to_front_single_range_matches_per_bucket_queue_order_and_tiebreakers() {
        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 6,
                vertex_count: 4,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        let shader = core.register_shader(LAYOUT_FAMILY_SCENE_4BGL as u32).unwrap();
        let mat_a = core
            .register_material(MaterialMeta {
                shader_program_id: shader,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
                render_state_bits: 0x02,
                variant_flags: 0,
                queue: 3000,
                param_bytes: vec![0; 16],
                param_dirty: false,
                dynamic_tex_refs: vec![],
                bind_group_generation: 1,
            })
            .unwrap();
        let mat_b = core
            .register_material(MaterialMeta {
                shader_program_id: shader,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
                render_state_bits: 0x02,
                variant_flags: 0,
                queue: 3000,
                param_bytes: vec![1; 16],
                param_dirty: false,
                dynamic_tex_refs: vec![],
                bind_group_generation: 1,
            })
            .unwrap();

        // 6 transparent objects interleaved across queues 3000..=3002:
        // - queue 3002 (oid=1) is farthest (z=0.99) but MUST render last (queue dominates depth)
        // - queue 3000 has near (oid=2, z=0.2) and far (oid=5, z=0.9) -> far before near
        // - queue 3001 has 3 same-depth (z=0.5) objects testing entity_order + material_id tie-breakers
        let specs: &[(u32, u16, u16, u32, f32)] = &[
            (1, 3002, 1, mat_a, 0.99),
            (2, 3000, 1, mat_a, 0.20),
            (3, 3001, 20, mat_a, 0.50),
            (4, 3001, 10, mat_b, 0.50),
            (5, 3000, 1, mat_a, 0.90),
            (6, 3001, 10, mat_a, 0.50),
        ];

        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, specs.len() as u32);
        for &(oid, queue, entity_order, mat, _z) in specs {
            push_u32(&mut payload, oid);
            push_u32(&mut payload, mesh);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, mat);
            push_u32(&mut payload, 0xFFFF_FFFF);
            push_u32(&mut payload, OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED);
            push_u32(&mut payload, 0);
            push_u32(&mut payload, ((queue as u32) << 16) | (entity_order as u32));
            for v in [-0.25f32, -0.25, -0.25, 0.25, 0.25, 0.25] {
                push_f32(&mut payload, v);
            }
        }
        push_u32(&mut payload, OP_SET_TRANSFORMS as u32);
        push_u32(&mut payload, specs.len() as u32);
        for &(oid, _, _, _, _) in specs {
            push_u32(&mut payload, oid);
        }
        for &(_, _, _, _, z) in specs {
            for f in [
                1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, z, 1.0,
            ] {
                push_f32(&mut payload, f);
            }
        }

        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 2);
        push_u32(&mut delta, payload.len() as u32);
        push_f64(&mut delta, 0.016);
        push_f64(&mut delta, 0.016);
        push_f64(&mut delta, 0.016);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, 0);
        delta.extend_from_slice(&payload);
        assert_eq!(core.commit_scene_delta(&delta).unwrap(), 1);

        let vp = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let count_view_binds = |phys: &[u32]| -> usize {
            let mut n = 0usize;
            let mut i = 0usize;
            while i < phys.len() {
                let header = phys[i];
                let op = (header & 0xFFFF) as u16;
                let words = ((header >> 16) as usize).max(1);
                if op == PHYS_SET_BIND_GROUP && i + 1 < phys.len() && phys[i + 1] == BGL_SLOT_VIEW {
                    n += 1;
                }
                i += words;
            }
            n
        };

        let run_ranges = |core: &mut RenderKernelCore,
                          frame_id: u64,
                          ranges: &[(u16, u16)],
                          draw_flags: u16| {
            core.begin_frame(frame_id, 64, 64).unwrap();
            let cull_id = core
                .cull(&CullParams {
                    view_proj: vp,
                    camera_pos: [0.0, 0.0, 0.0],
                    layer_mask: 0xFFFF_FFFF,
                    flags: 0,
                    lod_bias: 0.0,
                })
                .unwrap()
                .cull_id;
            let temp_rt = TEMP_TEXTURE_TAG_BIT | 1;
            let mut cmds = Vec::new();
            cmds.extend_from_slice(&[
                cmd_header(CMD_ACQUIRE_TEMP_TEX, 7),
                temp_rt,
                1 | (1 << 8),
                0,
                0,
                1 | (1 << 16),
                0x10,
            ]);
            cmds.extend_from_slice(&[
                cmd_header(CMD_BEGIN_RENDER_PASS, 11),
                1,
                1,
                temp_rt,
                0,
                0,
                0,
                0,
                0,
                0,
                0x3F80_0000,
            ]);
            for &(qmin, qmax) in ranges {
                cmds.extend_from_slice(&[
                    cmd_header(CMD_DRAW_RENDERERS, 11),
                    cull_id,
                    ((draw_flags as u32) << 16) | ((SORT_BACK_TO_FRONT as u32) << 8),
                    ((qmax as u32) << 16) | (qmin as u32),
                    0xFFFF_FFFF,
                    0,
                    64,
                    0,
                    0,
                    0,
                    1,
                ]);
            }
            cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));
            let stats = core.submit_frame(&cmds).unwrap();
            let oids: Vec<u32> = core
                .draw_instance_rows
                .iter()
                .map(|&row| core.scene.object_ids[row as usize])
                .collect();
            let view_binds = count_view_binds(&core.resolved_phys_cmds);
            (stats.submitted_draw_count, oids, view_binds)
        };

        let (per_bucket_draws, per_bucket_oids, per_bucket_binds) = run_ranges(
            &mut core,
            1,
            &[(3000, 3000), (3001, 3001), (3002, 3002)],
            0,
        );
        let (collapsed_draws, collapsed_oids, collapsed_binds) =
            run_ranges(&mut core, 2, &[(3000, 3002)], DRAW_FLAG_SORT_BY_QUEUE);
        let (unified_draws, unified_oids, unified_binds) =
            run_ranges(&mut core, 3, &[(2501, 5000)], 0);

        // Expected strict bucketed order with DRAW_FLAG_SORT_BY_QUEUE:
        // queue 3000: oid=5 (z=0.90) -> oid=2 (z=0.20)
        // queue 3001: oid=6 (order=10, mat_a) -> oid=4 (order=10, mat_b) -> oid=3 (order=20, mat_a)
        // queue 3002: oid=1 (z=0.99)
        assert_eq!(per_bucket_oids, vec![5, 2, 6, 4, 3, 1]);
        assert_eq!(collapsed_oids, per_bucket_oids);
        assert_eq!(collapsed_draws, per_bucket_draws);
        assert_eq!(per_bucket_binds, 3);
        assert_eq!(collapsed_binds, 1);

        // Without DRAW_FLAG_SORT_BY_QUEUE, unified transparent pass sorts purely back-to-front by
        // depth across queues so e.g. custom-shadow transparent queues (3990+) still depth-sort
        // uniformly with default queue 3000 objects.
        assert_eq!(unified_oids, vec![1, 5, 6, 4, 3, 2]);
        assert_eq!(unified_draws, per_bucket_draws);
        assert_eq!(unified_binds, 1);
    }

    #[test]
    fn handle_pool_and_slot_table_reserved_lifecycle_and_recovery() {
        use crate::handles::{handle_generation, handle_slot, HandlePool, SlotTable};

        let mut pool = HandlePool::new();
        let mut table = SlotTable::<u32>::new();

        // Allocate -> insert_at -> lookup -> remove_reserved -> release -> reallocate bumps generation.
        let h1 = pool.allocate().unwrap();
        let h2 = pool.allocate().unwrap();
        assert_eq!(handle_slot(h1), 0);
        assert_eq!(handle_generation(h1), 1);
        assert_eq!(handle_slot(h2), 1);
        assert_eq!(pool.live_count(), 2);

        table.insert_at(h1, 100).unwrap();
        table.insert_at(h2, 200).unwrap();
        // Duplicate insert_at on an occupied slot fails cleanly.
        assert_eq!(table.insert_at(h1, 999), Err(HandleError::Invalid));
        assert_eq!(*table.get(h1).unwrap(), 100);

        // Before release, h1 slot is NOT reused even after remove_reserved.
        assert_eq!(table.remove_reserved(h1).unwrap(), 100);
        let h3 = pool.allocate().unwrap();
        assert_eq!(handle_slot(h3), 2);
        table.insert_at(h3, 300).unwrap();

        // Release h1 (simulating render thread finishing destroy) -> next allocate reuses slot 0 with gen=2.
        assert!(pool.release(h1));
        assert!(!pool.release(h1)); // double-release is harmless no-op
        let h1_reborn = pool.allocate().unwrap();
        assert_eq!(handle_slot(h1_reborn), 0);
        assert_eq!(handle_generation(h1_reborn), 2);
        assert_ne!(h1, h1_reborn);
        table.insert_at(h1_reborn, 101).unwrap();
        assert_eq!(table.get(h1), Err(HandleError::StaleGeneration));
        assert_eq!(*table.get(h1_reborn).unwrap(), 101);

        // Simulate failed async creation: allocated in pool, never inserted into table, later destroyed.
        let h_failed = pool.allocate().unwrap();
        assert!(table.remove_reserved(h_failed).is_err());
        assert!(pool.release(h_failed));
        let h_after_fail = pool.allocate().unwrap();
        assert_eq!(handle_slot(h_after_fail), handle_slot(h_failed));
        assert_eq!(
            handle_generation(h_after_fail),
            handle_generation(h_failed) + 1
        );

        // Simulate device recovery: reset bumps every slot generation so stale release is ignored.
        let pre_recovery = h1_reborn;
        pool.reset();
        table.clear();
        assert_eq!(pool.live_count(), 0);
        let post_recovery = pool.allocate().unwrap();
        assert_eq!(handle_slot(post_recovery), 0);
        assert_eq!(handle_generation(post_recovery), 3);
        table.insert_at(post_recovery, 777).unwrap();
        assert!(!pool.release(pre_recovery));
        assert_eq!(pool.live_count(), 1);
        assert_eq!(*table.get(post_recovery).unwrap(), 777);
    }

    #[test]
    fn op_set_instances_batches_without_row_explosion() {
        check_instance_batch(false, false, 1);
    }

    #[test]
    fn bounded_batch_preserves_per_view_visibility_inputs() {
        for tag in [crate::pso::PASS_TAG_FORWARD_OPAQUE, crate::pso::PASS_TAG_SHADOW_DEPTH,
                    crate::pso::PASS_TAG_DEPTH_PREPASS, crate::pso::PASS_TAG_GBUFFER] {
            check_instance_batch(true, true, tag);
        }
    }

    #[test]
    fn disabled_frustum_keeps_direct_batch_with_valid_bounds() {
        check_instance_batch(true, false, crate::pso::PASS_TAG_FORWARD_OPAQUE);
    }

    fn check_instance_batch(bounded: bool, culling: bool, tag: u8) {
        use crate::scene::{
            BATCH_INSTANCE_BIT, INSTANCE_FLAG_HAS_COLORS, INSTANCE_FLAG_WRITE_INDEX,
            OP_SET_INSTANCES,
        };
        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 36,
                vertex_count: 24,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        let mat = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
                queue: 2000,
                render_state_bits: 0,
                variant_flags: 0,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        // Upsert 2 objects: object 100 (InstancedMesh with 500 instances) + object 101 (single mesh).
        let inst_count = 500u32;
        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 2);
        for oid in [100u32, 101u32] {
            push_u32(&mut payload, oid);
            push_u32(&mut payload, mesh);
            push_u32(&mut payload, 1); // submesh_start=0, submesh_count=1
            push_u32(&mut payload, mat);
            push_u32(&mut payload, 1); // layer_mask
            push_u32(&mut payload, OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW | if culling { crate::scene::OBJ_FLAG_FRUSTUM_CULLED } else { 0 });
            push_u32(&mut payload, 0); // skin_slot
            push_u32(&mut payload, 2000 << 16); // queue=2000
            for &v in &[-10.0f32, -10.0, -10.0, 10.0, 10.0, 10.0] {
                push_f32(&mut payload, v);
            }
        }
        // Op 2: OP_SET_INSTANCES for object 100 with 500 local matrices + RGB colors.
        let flags = INSTANCE_FLAG_HAS_COLORS | INSTANCE_FLAG_WRITE_INDEX | if bounded { crate::scene::INSTANCE_FLAG_MEMBER_BOUNDS } else { 0 };
        let batch_bytes = 16 + (inst_count as usize) * 64 + (inst_count as usize) * 12 + if bounded { 24 } else { 0 };
        push_u32(&mut payload, (OP_SET_INSTANCES as u32) | ((flags as u32) << 16));
        push_u32(&mut payload, batch_bytes as u32);
        push_u32(&mut payload, 100);
        push_u32(&mut payload, inst_count);
        push_f32(&mut payload, 0.5);
        push_f32(&mut payload, 1.0);
        for i in 0..inst_count {
            let m = [
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, i as f32, 0.0, 0.0,
                1.0,
            ];
            for v in m {
                push_f32(&mut payload, v);
            }
        }
        for _ in 0..inst_count {
            push_f32(&mut payload, 0.2);
            push_f32(&mut payload, 0.8);
            push_f32(&mut payload, 0.3);
        }

        let bounds = [-1.0f32, -2.0, -3.0, 1.0, 2.0, 3.0];
        if bounded {
            for v in bounds { push_f32(&mut payload, v); }
        }
        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1); // epoch
        push_u32(&mut delta, 1); // rev
        push_u32(&mut delta, 0); // base_rev
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 2); // op_count
        push_u32(&mut delta, payload.len() as u32);
        delta.extend_from_slice(&[0u8; 32]);
        delta.extend_from_slice(&payload);

        core.commit_scene_delta(&delta).unwrap();
        assert_eq!(core.scene.object_count(), 2);
        assert_eq!(core.scene.total_batch_instances, inst_count);
        let batch = core.scene.instance_batches.get(&100).unwrap();
        assert_eq!(batch.count, inst_count);
        assert_eq!(batch.batch_row_offset, 0);
        assert_eq!(batch.colors.len(), inst_count as usize);

        core.begin_frame(1, 640, 360).unwrap();
        let identity_vp = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let cull = core
            .cull(&CullParams {
                view_proj: identity_vp,
                camera_pos: [0.0, 0.0, 5.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        let cull_id = cull.cull_id;
        assert_eq!(cull.visible_rows_len, 2);

        let mut cmds = Vec::new();
        cmds.push(cmd_header(CMD_BEGIN_RENDER_PASS, 11));
        cmds.push(1);
        cmds.push(1); // 1 color, no depth
        cmds.extend_from_slice(&[crate::pso::SURFACE_SWAPCHAIN_HANDLE, 0, 0, 0, 0, 0, 0, 0]);
        cmds.push(cmd_header(CMD_DRAW_RENDERERS, 11));
        cmds.push(cull_id); // cull_id
        cmds.push((1u32 << 16) | tag as u32); // instancing enabled
        cmds.push((2000u32 << 16) | 2000);
        cmds.push(((SORT_MATERIAL_PSO as u32) << 16) | (DRAW_FLAG_INSTANCING as u32));
        cmds.push(0); // view_uniform_off
        cmds.push(256); // view_uniform_len
        cmds.push(0); // extra_bindings
        cmds.push(0); // override_shader
        cmds.push(0); // view_slot_mode
        cmds.push(1); // pass_attachment_id
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));

        let stats = core.submit_frame(&cmds).unwrap();
        assert_eq!(stats.submitted_draw_count, 2);
        // Only the 1 single-instance object pushes into `draw_instance_rows`; the 500-instance
        // batch addresses the pre-filled identity region via `BATCH_INSTANCE_BIT | 0`.
        assert_eq!(core.draw_instance_rows.len(), 1);
        let mut found_batch_draw = false;
        let mut c = 0usize;
        while c < core.resolved_phys_cmds.len() {
            let hdr = core.resolved_phys_cmds[c];
            let op = (hdr & 0xFFFF) as u16;
            let len = (hdr >> 16) as usize;
            if op == PHYS_DRAW_INDEXED
                && core.resolved_phys_cmds[c + 2] == inst_count
                && core.resolved_phys_cmds[c + 5] == (BATCH_INSTANCE_BIT | 0)
            {
                assert_eq!(len, if bounded && culling { 36 } else { 6 });
                if bounded && culling {
                    assert_eq!(core.resolved_phys_cmds[c+6..c+12], bounds.map(f32::to_bits));
                    assert_eq!(core.resolved_phys_cmds[c+12..c+36], crate::cull::extract_frustum_planes(&identity_vp).into_iter().flatten().map(f32::to_bits).collect::<Vec<_>>());
                }
                found_batch_draw = true;
            }
            c += len;
        }
        assert!(found_batch_draw, "expected 500-instance batch draw with BATCH_INSTANCE_BIT");

        // An unflagged list publishes no occlusion candidates; flagged, its instance-row slots.
        assert_eq!(core.occlusion_slots, [0, 0]);
        core.begin_frame(2, 640, 360).unwrap();
        let cull = core
            .cull(&CullParams {
                view_proj: identity_vp,
                camera_pos: [0.0, 0.0, 5.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        cmds[12] = cull.cull_id;
        cmds[13] = (((DRAW_FLAG_INSTANCING | crate::draw_list::DRAW_FLAG_OCCLUSION_CANDIDATES)
            as u32)
            << 16)
            | 1;
        core.submit_frame(&cmds).unwrap();
        assert_eq!(core.occlusion_slots, [0, 1]);
        assert!(core.occlusion_draws.args.is_empty());

        // Asked to draw them indirectly: the single-object draw becomes an occluded draw with
        // its own argument record, and the instance batch stays a direct draw.
        core.begin_frame(3, 640, 360).unwrap();
        let cull = core
            .cull(&CullParams {
                view_proj: identity_vp,
                camera_pos: [0.0, 0.0, 5.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        cmds[12] = cull.cull_id;
        cmds[13] = (((DRAW_FLAG_INSTANCING
            | crate::draw_list::DRAW_FLAG_OCCLUSION_CANDIDATES
            | crate::draw_list::DRAW_FLAG_OCCLUSION_INDIRECT) as u32)
            << 16)
            | 1;
        core.submit_frame(&cmds).unwrap();
        assert_eq!(core.occlusion_slots, [0, 1]);
        assert_eq!(core.occlusion_draws.slot_draw, vec![0]);
        // One draw's record and the rejected-row counter's.
        assert_eq!(core.occlusion_draws.args.len(), 10);
        assert_eq!(&core.occlusion_draws.args[5..], &[0; 5]);
        assert_eq!(core.occlusion_draws.args[1], 0, "instance count starts at 0");
        assert_eq!(core.occlusion_draws.args[4], 0, "first instance is the slot base");
        let ops = |core: &RenderKernelCore| {
            let mut found = Vec::new();
            let mut c = 0usize;
            while c < core.resolved_phys_cmds.len() {
                let hdr = core.resolved_phys_cmds[c];
                found.push((hdr & 0xFFFF) as u16);
                c += (hdr >> 16) as usize;
            }
            found
        };
        let found = ops(&core);
        let count = |op: u16| found.iter().filter(|&&o| o == op).count();
        assert_eq!(count(crate::planner::PHYS_DRAW_OCCLUDED), 1);
        assert_eq!(count(PHYS_DRAW_INDEXED), 1, "the batch draw stays direct");
        // Source 1 before the occluded draw, 0 before the batch draw or at the list's end.
        assert!(count(crate::planner::PHYS_SET_ROWS_SOURCE) >= 2);

        // A retest replays the occluded draw (phase 1) and none of the direct draws.
        core.begin_frame(4, 640, 360).unwrap();
        let cull = core
            .cull(&CullParams {
                view_proj: identity_vp,
                camera_pos: [0.0, 0.0, 5.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        cmds[12] = cull.cull_id;
        let end = cmds.pop().unwrap();
        cmds.push(cmd_header(crate::planner::CMD_DRAW_OCCLUSION_RETEST, 1));
        cmds.push(end);
        core.submit_frame(&cmds).unwrap();
        let found = ops(&core);
        let count = |op: u16| found.iter().filter(|&&o| o == op).count();
        assert_eq!(count(crate::planner::PHYS_DRAW_OCCLUDED), 2);
        assert_eq!(count(PHYS_DRAW_INDEXED), 1);
        let phases: Vec<u32> = {
            let mut phases = Vec::new();
            let mut c = 0usize;
            while c < core.resolved_phys_cmds.len() {
                let hdr = core.resolved_phys_cmds[c];
                if (hdr & 0xFFFF) as u16 == crate::planner::PHYS_DRAW_OCCLUDED {
                    phases.push(core.resolved_phys_cmds[c + 2]);
                }
                c += (hdr >> 16) as usize;
            }
            phases
        };
        assert_eq!(phases, vec![0, 1]);

        // Removing parent object 100 frees its instance batch and resets total_batch_instances.
        let mut rm_payload = Vec::new();
        push_u32(&mut rm_payload, OP_REMOVE_OBJECTS as u32);
        push_u32(&mut rm_payload, 1);
        push_u32(&mut rm_payload, 100);
        let mut rm_delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + rm_payload.len());
        push_u32(&mut rm_delta, SCENE_DELTA_MAGIC);
        push_u32(&mut rm_delta, SCENE_DELTA_VERSION);
        push_u32(&mut rm_delta, 1);
        push_u32(&mut rm_delta, 2);
        push_u32(&mut rm_delta, 1);
        push_u32(&mut rm_delta, 0);
        push_u32(&mut rm_delta, 1);
        push_u32(&mut rm_delta, rm_payload.len() as u32);
        rm_delta.extend_from_slice(&[0u8; 32]);
        rm_delta.extend_from_slice(&rm_payload);
        core.commit_scene_delta(&rm_delta).unwrap();
        assert!(core.scene.instance_batches.is_empty());
        assert_eq!(core.scene.total_batch_instances, 0);
    }

    #[test]
    fn instance_batch_slot_allocator_keeps_surviving_batches_stable_and_clean() {
        use crate::scene::{
            DELTA_FLAG_BASELINE, OBJ_FLAG_VISIBLE, OP_REMOVE_OBJECTS, OP_SET_INSTANCES,
            OP_UPSERT_OBJECTS, SCENE_DELTA_HEADER_BYTES, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
        };

        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 36,
                vertex_count: 24,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        let mat = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
                queue: 2000,
                render_state_bits: 0,
                variant_flags: 0,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        let push_u32 = |buf: &mut Vec<u8>, v: u32| buf.extend_from_slice(&v.to_le_bytes());
        let push_f32 = |buf: &mut Vec<u8>, v: f32| buf.extend_from_slice(&v.to_le_bytes());
        let build_delta = |rev: u32, baseline: bool, op_count: u32, payload: &[u8]| -> Vec<u8> {
            let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
            push_u32(&mut delta, SCENE_DELTA_MAGIC);
            push_u32(&mut delta, SCENE_DELTA_VERSION);
            push_u32(&mut delta, 1);
            push_u32(&mut delta, rev);
            push_u32(&mut delta, rev - 1);
            push_u32(&mut delta, if baseline { DELTA_FLAG_BASELINE } else { 0 });
            push_u32(&mut delta, op_count);
            push_u32(&mut delta, payload.len() as u32);
            delta.extend_from_slice(&[0u8; 32]);
            delta.extend_from_slice(payload);
            delta
        };
        let push_upsert = |payload: &mut Vec<u8>, object_id: u32| {
            push_u32(payload, OP_UPSERT_OBJECTS as u32);
            push_u32(payload, 1);
            push_u32(payload, object_id);
            push_u32(payload, mesh);
            push_u32(payload, 1u32 << 16);
            push_u32(payload, mat);
            push_u32(payload, 1);
            push_u32(payload, OBJ_FLAG_VISIBLE);
            push_u32(payload, 0);
            push_u32(payload, 2000);
            for v in [-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
                push_f32(payload, v);
            }
        };
        let push_instances = |payload: &mut Vec<u8>, object_id: u32, count: u32| {
            let body_len = 16 + (count as usize) * 64;
            push_u32(payload, OP_SET_INSTANCES as u32);
            push_u32(payload, body_len as u32);
            push_u32(payload, object_id);
            push_u32(payload, count);
            push_f32(payload, 0.0);
            push_f32(payload, 0.0);
            for _ in 0..count {
                for v in [
                    1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0,
                    1.0,
                ] {
                    push_f32(payload, v);
                }
            }
        };

        // Frame 1: create low-ID dynamic batch (10: 50 rows) + large static batch (20: 1000 rows).
        let mut p1 = Vec::new();
        push_upsert(&mut p1, 10);
        push_upsert(&mut p1, 20);
        push_instances(&mut p1, 10, 50);
        push_instances(&mut p1, 20, 1000);
        core.commit_scene_delta(&build_delta(1, true, 4, &p1)).unwrap();

        let off_static = core.scene.instance_batches.get(&20).unwrap().batch_row_offset;
        assert_eq!(off_static, 50);
        assert_eq!(core.scene.total_batch_instances, 1050);

        // Simulate GPU upload clearing dirty flags.
        for b in core.scene.instance_batches.values_mut() {
            b.dirty = false;
        }

        // Frame 2: remove low-ID batch 10. Static batch 20 MUST NOT move or become dirty!
        let mut p2 = Vec::new();
        push_u32(&mut p2, OP_REMOVE_OBJECTS as u32);
        push_u32(&mut p2, 1);
        push_u32(&mut p2, 10);
        core.commit_scene_delta(&build_delta(2, false, 1, &p2)).unwrap();

        let static_batch = core.scene.instance_batches.get(&20).unwrap();
        assert_eq!(static_batch.batch_row_offset, off_static);
        assert!(
            !static_batch.dirty,
            "removing another batch must not shift or dirty surviving static batches"
        );

        // Frame 3: re-add batch 10 with 40 instances — reuses the freed [0..50) slot without
        // moving static batch 20 or growing total_batch_instances.
        let mut p3 = Vec::new();
        push_upsert(&mut p3, 10);
        push_instances(&mut p3, 10, 40);
        core.commit_scene_delta(&build_delta(3, false, 2, &p3)).unwrap();

        assert_eq!(core.scene.instance_batches.get(&10).unwrap().batch_row_offset, 0);
        assert_eq!(core.scene.total_batch_instances, 1050);
        let static_batch = core.scene.instance_batches.get(&20).unwrap();
        assert_eq!(static_batch.batch_row_offset, off_static);
        assert!(!static_batch.dirty);

        // Frame 4: shrink batch 10 in-place (40 -> 20) — still keeps static batch 20 clean.
        let mut p4 = Vec::new();
        push_instances(&mut p4, 10, 20);
        core.commit_scene_delta(&build_delta(4, false, 1, &p4)).unwrap();

        assert_eq!(core.scene.instance_batches.get(&10).unwrap().batch_row_offset, 0);
        let static_batch = core.scene.instance_batches.get(&20).unwrap();
        assert_eq!(static_batch.batch_row_offset, off_static);
        assert!(!static_batch.dirty);

        // Frame 5: remove both batches -> total_batch_instances returns cleanly to 0.
        let mut p5 = Vec::new();
        push_u32(&mut p5, OP_REMOVE_OBJECTS as u32);
        push_u32(&mut p5, 2);
        push_u32(&mut p5, 10);
        push_u32(&mut p5, 20);
        core.commit_scene_delta(&build_delta(5, false, 1, &p5)).unwrap();

        assert!(core.scene.instance_batches.is_empty());
        assert_eq!(core.scene.total_batch_instances, 0);
    }

    #[test]
    fn transient_pool_reuses_exact_swapchain_slot_for_offscreen_readback_without_thrashing_mismatched_sizes() {
        let mut pool = planner::TransientTexturePool::new();
        let hdr_1350 = planner::PoolTextureDesc {
            width: 1350,
            height: 624,
            format_samples_domain: 2 | (1 << 16),
            layers_mips: 1 | (1 << 16),
            usage_flags: 0x14,
        };
        let reflector_512 = planner::PoolTextureDesc {
            width: 512,
            height: 512,
            format_samples_domain: 2 | (1 << 16),
            layers_mips: 1 | (1 << 16),
            usage_flags: 0x14,
        };

        // Frame 1 (swapchain): allocate main 1350x624 HDR target.
        pool.begin_frame();
        let (swap_slot, alloc1, _) = pool.acquire_or_recycle(hdr_1350, 0, 1, 1, true);
        assert!(alloc1);

        // Frame 2 (offscreen readback at identical 1350x624): must reuse swap_slot with 0 new allocs!
        pool.begin_frame();
        let (rb_slot, alloc2, recycled2) = pool.acquire_or_recycle(hdr_1350, 0, 1, 2, false);
        assert_eq!(rb_slot, swap_slot);
        assert!(!alloc2);
        assert!(!recycled2);

        // Frame 3 (offscreen planar reflector at 512x512): must NOT recycle/thrash swap_slot!
        pool.begin_frame();
        let (ref_slot, alloc3, recycled3) = pool.acquire_or_recycle(reflector_512, 0, 1, 3, false);
        assert_ne!(ref_slot, swap_slot);
        assert!(alloc3);
        assert!(!recycled3);

        // Frame 4 (swapchain resize 1350x624 -> 1200x554): swap_slot must STILL belong to swapchain
        // domain and recycle in-place without disturbing the 512x512 offscreen reflector slot.
        let hdr_1200 = planner::PoolTextureDesc {
            width: 1200,
            height: 554,
            ..hdr_1350
        };
        pool.begin_frame();
        let (resized_slot, alloc4, recycled4) = pool.acquire_or_recycle(hdr_1200, 0, 1, 4, true);
        assert_eq!(resized_slot, swap_slot);
        assert!(alloc4);
        assert!(recycled4);
    }

    #[test]
    fn forward_opaque_draws_premask_then_opaque_then_masked() {
        use crate::draw_list::{DRAW_FLAG_INSTANCING, SORT_MATERIAL_PSO};
        use crate::planner::{
            cmd_header, CMD_BEGIN_RENDER_PASS, CMD_DRAW_RENDERERS, CMD_END_RENDER_PASS,
            PHYS_DRAW_INDEXED,
        };
        use crate::pso::PASS_TAG_FORWARD_OPAQUE;
        use crate::scene::{
            DELTA_FLAG_BASELINE, OBJ_FLAG_MASKED, OBJ_FLAG_VISIBLE, OP_UPSERT_OBJECTS,
            SCENE_DELTA_HEADER_BYTES, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
        };

        let mut core = RenderKernelCore::new();
        let make_mesh = |core: &mut RenderKernelCore, index_count: u32| {
            core.register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count,
                vertex_count: index_count,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap()
        };
        let make_mat = |core: &mut RenderKernelCore, shader_program_id: u32, queue: u16| {
            core.register_material(MaterialMeta {
                shader_program_id,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
                queue,
                render_state_bits: 0,
                variant_flags: 0,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap()
        };

        // Give masked the lowest shader/material/PSO ID so SORT_MATERIAL_PSO alone would draw it first.
        let mesh_masked = make_mesh(&mut core, 12);
        let mesh_opaque = make_mesh(&mut core, 24);
        let mesh_premask = make_mesh(&mut core, 36);
        let mat_masked = make_mat(&mut core, 1, 2000);
        let mat_opaque = make_mat(&mut core, 2, 2000);
        let mat_premask = make_mat(&mut core, 3, 1900);

        let push_u32 = |buf: &mut Vec<u8>, v: u32| buf.extend_from_slice(&v.to_le_bytes());
        let push_f32 = |buf: &mut Vec<u8>, v: f32| buf.extend_from_slice(&v.to_le_bytes());
        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 3);
        for (obj_id, mesh_id, mat_id, flags, queue) in [
            (
                10u32,
                mesh_masked,
                mat_masked,
                OBJ_FLAG_VISIBLE | OBJ_FLAG_MASKED,
                2000u32,
            ),
            (20u32, mesh_opaque, mat_opaque, OBJ_FLAG_VISIBLE, 2000u32),
            (30u32, mesh_premask, mat_premask, OBJ_FLAG_VISIBLE, 1900u32),
        ] {
            push_u32(&mut payload, obj_id);
            push_u32(&mut payload, mesh_id);
            push_u32(&mut payload, 1u32 << 16);
            push_u32(&mut payload, mat_id);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, flags);
            push_u32(&mut payload, 0);
            push_u32(&mut payload, queue << 16);
            for v in [-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
                push_f32(&mut payload, v);
            }
        }
        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, payload.len() as u32);
        delta.extend_from_slice(&[0u8; 32]);
        delta.extend_from_slice(&payload);
        core.commit_scene_delta(&delta).unwrap();

        core.begin_frame(1, 640, 360).unwrap();
        let identity_vp = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let cull = core
            .cull(&CullParams {
                view_proj: identity_vp,
                camera_pos: [0.0, 0.0, 5.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        let mut cmds = Vec::new();
        cmds.push(cmd_header(CMD_BEGIN_RENDER_PASS, 11));
        cmds.push(1);
        cmds.push(1);
        cmds.extend_from_slice(&[crate::pso::SURFACE_SWAPCHAIN_HANDLE, 0, 0, 0, 0, 0, 0, 0]);
        cmds.push(cmd_header(CMD_DRAW_RENDERERS, 11));
        cmds.push(cull.cull_id);
        let p_meta = (PASS_TAG_FORWARD_OPAQUE as u32)
            | ((SORT_MATERIAL_PSO as u32) << 8)
            | ((DRAW_FLAG_INSTANCING as u32) << 16);
        cmds.push(p_meta);
        cmds.push((2500u32 << 16) | 0u32);
        cmds.push(1); // layer_mask
        cmds.push(0);
        cmds.push(256);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0);
        cmds.push(1);
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));

        let stats = core.submit_frame(&cmds).unwrap();
        assert_eq!(stats.submitted_draw_count, 3);

        let mut draw_index_counts = Vec::new();
        let mut c = 0usize;
        while c < core.resolved_phys_cmds.len() {
            let hdr = core.resolved_phys_cmds[c];
            let op = (hdr & 0xFFFF) as u16;
            let len = (hdr >> 16) as usize;
            if op == PHYS_DRAW_INDEXED {
                draw_index_counts.push(core.resolved_phys_cmds[c + 1]);
            }
            c += len;
        }
        assert_eq!(
            draw_index_counts,
            vec![36, 24, 12],
            "PASS_TAG_FORWARD_OPAQUE must emit pre-mask (<2000), then opaque, then masked"
        );
    }
    #[test]
    fn transparent_instanced_batches_sort_by_queue_and_count_post_cull_scene_draws_and_triangles() {
        use crate::draw_list::{DRAW_FLAG_SORT_BY_QUEUE, SORT_BACK_TO_FRONT};
        use crate::scene::{BATCH_INSTANCE_BIT, OBJ_FLAG_TRANSPARENT, OP_SET_INSTANCES};
        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 36,
                vertex_count: 24,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        let mat_trans = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
                queue: 3000,
                render_state_bits: 0x1,
                variant_flags: 0,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();
        let mat_opaque = core
            .register_material(MaterialMeta {
                shader_program_id: 2,
                layout_family_id: LAYOUT_FAMILY_SCENE_4BGL,
                queue: 2000,
                render_state_bits: 0,
                variant_flags: 0,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 3);
        let objs = [
            (200u32, mat_trans, 3001u32, 0.0f32),
            (201u32, mat_trans, 3000u32, 0.0f32),
            (202u32, mat_opaque, 2000u32, 500.0f32), // far outside frustum -> culled
        ];
        for &(oid, mat_id, queue, offset_x) in &objs {
            push_u32(&mut payload, oid);
            push_u32(&mut payload, mesh);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, mat_id);
            push_u32(&mut payload, 1);
            let flags = OBJ_FLAG_VISIBLE
                | OBJ_FLAG_FRUSTUM_CULLED
                | if queue >= 3000 { OBJ_FLAG_TRANSPARENT } else { 0 };
            push_u32(&mut payload, flags);
            push_u32(&mut payload, 0);
            push_u32(&mut payload, queue << 16);
            for &v in &[offset_x - 1.0, -1.0, -1.0, offset_x + 1.0, 1.0, 1.0] {
                push_f32(&mut payload, v);
            }
        }
        // Set 40 instances on oid 200 (queue 3001) and 60 instances on oid 201 (queue 3000)
        for &(oid, cnt) in &[(200u32, 40u32), (201u32, 60u32)] {
            let batch_bytes = 16 + (cnt as usize) * 64;
            push_u32(&mut payload, OP_SET_INSTANCES as u32);
            push_u32(&mut payload, batch_bytes as u32);
            push_u32(&mut payload, oid);
            push_u32(&mut payload, cnt);
            push_f32(&mut payload, 0.0);
            push_f32(&mut payload, 0.0);
            for _ in 0..cnt {
                for &v in &[1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0] {
                    push_f32(&mut payload, v);
                }
            }
        }

        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 3);
        push_u32(&mut delta, payload.len() as u32);
        delta.extend_from_slice(&[0u8; 32]);
        delta.extend_from_slice(&payload);
        core.commit_scene_delta(&delta).unwrap();

        core.begin_frame(1, 320, 240).unwrap();
        let identity_vp = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let cull = core
            .cull(&CullParams {
                view_proj: identity_vp,
                camera_pos: [0.0, 0.0, 5.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        assert_eq!(cull.visible_rows_len, 2);

        let mut cmds = Vec::new();
        cmds.push(cmd_header(CMD_BEGIN_RENDER_PASS, 11));
        cmds.push(1);
        cmds.push(1);
        cmds.extend_from_slice(&[crate::pso::SURFACE_SWAPCHAIN_HANDLE, 0, 0, 0, 0, 0, 0, 0]);
        cmds.push(cmd_header(CMD_DRAW_RENDERERS, 11));
        cmds.push(cull.cull_id);
        cmds.push(
            1u32 | ((SORT_BACK_TO_FRONT as u32) << 8) | ((DRAW_FLAG_SORT_BY_QUEUE as u32) << 16),
        );
        cmds.push((3999u32 << 16) | 2000);
        cmds.push(1);
        cmds.push(0);
        cmds.push(256);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0);
        cmds.push(1);
        // Post-FX fullscreen blit should increment submitted_draw_count, NOT submitted_scene_draw_count or triangles.
        cmds.push(cmd_header(crate::planner::CMD_DRAW_FULLSCREEN, 5));
        cmds.extend_from_slice(&[1, 0, 0, 0]);
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));

        let stats = core.submit_frame(&cmds).unwrap();
        assert_eq!(stats.submitted_draw_count, 3);
        assert_eq!(stats.submitted_scene_draw_count, 2);
        assert_eq!(stats.submitted_triangle_count, 12 * (60 + 40));

        let mut inst_counts = Vec::new();
        let mut c = 0usize;
        while c < core.resolved_phys_cmds.len() {
            let hdr = core.resolved_phys_cmds[c];
            let op = (hdr & 0xFFFF) as u16;
            let len = (hdr >> 16) as usize;
            if op == PHYS_DRAW_INDEXED {
                assert_ne!(core.resolved_phys_cmds[c + 5] & BATCH_INSTANCE_BIT, 0);
                inst_counts.push(core.resolved_phys_cmds[c + 2]);
            }
            c += len;
        }
        // Queue 3000 (60 instances) sorted strictly before queue 3001 (40 instances)
        assert_eq!(inst_counts, vec![60, 40]);
    }

    #[test]
    fn render_kernel_core_slabs_drive_hierarchy_skinning_cull_and_submit_end_to_end() {
        use crate::draw_list::SORT_FRONT_TO_BACK;
        use crate::planner::{
            cmd_header, CMD_BEGIN_RENDER_PASS, CMD_DRAW_RENDERERS, CMD_END_RENDER_PASS,
        };
        use crate::scene::{
            DELTA_FLAG_BASELINE, OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE, OP_UPSERT_OBJECTS,
            SCENE_DELTA_HEADER_BYTES, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION, SubmeshRange,
        };
        use crate::slab::{INVALID_SLAB_SLOT, LocalTransformRow, MAT4_IDENTITY, SkinBoneBinding};

        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 0,
                index_count: 6,
                vertex_count: 4,
                is_uint32_index: false,
                topology: 0,
                submeshes: vec![SubmeshRange {
                    first_index: 0,
                    index_count: 6,
                    base_vertex: 0,
                    first_vertex: 0,
                    vertex_count: 4,
                }],
            })
            .unwrap();
        let mat = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: 0,
                render_state_bits: 0,
                variant_flags: 0,
                queue: 2000,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        let push_u32 = |buf: &mut Vec<u8>, v: u32| buf.extend_from_slice(&v.to_le_bytes());
        let push_f32 = |buf: &mut Vec<u8>, v: f32| buf.extend_from_slice(&v.to_le_bytes());

        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, 501);
        push_u32(&mut payload, mesh);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, mat);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED);
        push_u32(&mut payload, 0);
        push_u32(&mut payload, 2000u32 << 16);
        for &v in &[-0.5f32, -0.5, -0.5, 0.5, 0.5, 0.5] {
            push_f32(&mut payload, v);
        }

        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, payload.len() as u32);
        delta.extend_from_slice(&[0u8; 32]);
        delta.extend_from_slice(&payload);
        core.commit_scene_delta(&delta).unwrap();

        let root_slot = core.slabs.alloc_transform_slot(
            LocalTransformRow {
                position: [0.0, 0.0, 0.25],
                ..Default::default()
            },
            INVALID_SLAB_SLOT,
            0,
        );
        let mesh_slot = core.slabs.alloc_transform_slot(
            LocalTransformRow {
                position: [0.1, 0.2, 0.25],
                ..Default::default()
            },
            root_slot,
            501,
        );
        assert_eq!(core.propagate_slabs_and_sync(), 2);
        assert_eq!(
            core.compute_skinned_joints(&[SkinBoneBinding {
                bone_transform_slot: mesh_slot,
                root_inv_slot: INVALID_SLAB_SLOT,
                dst_joint_index: 0,
                _pad: 0,
                inv_bind_matrix: MAT4_IDENTITY,
            }]),
            1
        );
        assert!((core.scene.skin_joints[0][14] - 0.5).abs() < 1e-5);

        core.begin_frame(1, 320, 240).unwrap();
        let cull = core
            .cull(&CullParams {
                view_proj: MAT4_IDENTITY,
                camera_pos: [0.0, 0.0, 2.0],
                layer_mask: 1,
                flags: 0,
                lod_bias: 0.0,
            })
            .unwrap();
        assert_eq!(cull.visible_rows_len, 1);

        let mut cmds = Vec::new();
        cmds.push(cmd_header(CMD_BEGIN_RENDER_PASS, 11));
        cmds.push(1);
        cmds.push(1);
        cmds.extend_from_slice(&[crate::pso::SURFACE_SWAPCHAIN_HANDLE, 0, 0, 0, 0, 0, 0, 0]);
        cmds.push(cmd_header(CMD_DRAW_RENDERERS, 11));
        cmds.push(cull.cull_id);
        cmds.push(1u32 | ((SORT_FRONT_TO_BACK as u32) << 8));
        cmds.push((2999u32 << 16) | 2000);
        cmds.push(1);
        cmds.push(0);
        cmds.push(256);
        cmds.push(0);
        cmds.push(0);
        cmds.push(0);
        cmds.push(1);
        cmds.push(cmd_header(CMD_END_RENDER_PASS, 1));

        let stats = core.submit_frame(&cmds).unwrap();
        assert_eq!(stats.submitted_scene_draw_count, 1);
        assert_eq!(stats.submitted_triangle_count, 2);
    }

    #[test]
    fn fxk1_slab_opcodes_drive_propagate_slabs_and_compute_skinned_joints_zero_cabi() {
        use crate::scene::{
            DELTA_FLAG_BASELINE, OBJ_FLAG_FRUSTUM_CULLED, OBJ_FLAG_VISIBLE,
            OP_SLAB_COMPUTE_SKIN_JOINTS, OP_SLAB_SET_LOCAL_TRS, OP_SLAB_UPSERT_NODES,
            OP_UPSERT_OBJECTS, SCENE_DELTA_HEADER_BYTES, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
            SubmeshRange,
        };
        use crate::slab::{INVALID_SLAB_SLOT, MAT4_IDENTITY};

        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 0,
                index_count: 3,
                vertex_count: 3,
                is_uint32_index: false,
                topology: 0,
                submeshes: vec![SubmeshRange {
                    first_index: 0,
                    index_count: 3,
                    base_vertex: 0,
                    first_vertex: 0,
                    vertex_count: 3,
                }],
            })
            .unwrap();
        let mat = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: 0,
                render_state_bits: 0,
                variant_flags: 0,
                queue: 2000,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        let push_u32 = |buf: &mut Vec<u8>, v: u32| buf.extend_from_slice(&v.to_le_bytes());
        let push_f32 = |buf: &mut Vec<u8>, v: f32| buf.extend_from_slice(&v.to_le_bytes());

        let mut payload = Vec::new();
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, 701);
        push_u32(&mut payload, mesh);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, mat);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED);
        push_u32(&mut payload, 0);
        push_u32(&mut payload, 2000u32 << 16);
        for &v in &[-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
            push_f32(&mut payload, v);
        }
        push_u32(&mut payload, OP_SLAB_UPSERT_NODES as u32);
        push_u32(&mut payload, 2);
        push_u32(&mut payload, 0);
        push_u32(&mut payload, INVALID_SLAB_SLOT);
        push_u32(&mut payload, 0);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, 0);
        push_u32(&mut payload, 701);
        push_u32(&mut payload, OP_SLAB_SET_LOCAL_TRS as u32);
        push_u32(&mut payload, 2);
        push_u32(&mut payload, 0);
        for &v in &[10.0f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 2.0, 2.0, 2.0] {
            push_f32(&mut payload, v);
        }
        push_u32(&mut payload, 0);
        push_u32(&mut payload, 1);
        for &v in &[3.0f32, 4.0, 5.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0] {
            push_f32(&mut payload, v);
        }
        push_u32(&mut payload, 0);
        push_u32(&mut payload, OP_SLAB_COMPUTE_SKIN_JOINTS as u32);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, INVALID_SLAB_SLOT);
        push_u32(&mut payload, 0);
        push_u32(&mut payload, 0);
        for &v in &MAT4_IDENTITY {
            push_f32(&mut payload, v);
        }

        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 4);
        push_u32(&mut delta, payload.len() as u32);
        delta.extend_from_slice(&[0u8; 32]);
        delta.extend_from_slice(&payload);

        core.commit_scene_delta(&delta).unwrap();
        let row = core.scene.object_to_row[&701];
        assert!((core.scene.transforms[row][12] - 16.0).abs() < 1e-5);
        assert!((core.scene.transforms[row][13] - 8.0).abs() < 1e-5);
        assert!((core.scene.transforms[row][14] - 10.0).abs() < 1e-5);
        assert!((core.scene.skin_joints[0][12] - 16.0).abs() < 1e-5);
    }

    #[test]
    fn op_set_instances_custom_data_randoms_and_op_set_instance_payload_lifecycle() {
        use crate::scene::{
            DELTA_FLAG_BASELINE, INSTANCE_FLAG_HAS_COLORS, INSTANCE_FLAG_HAS_CUSTOM_DATA,
            INSTANCE_FLAG_HAS_RANDOMS, OBJ_FLAG_VISIBLE, OP_REMOVE_OBJECTS, OP_SET_INSTANCES,
            OP_SET_INSTANCE_PAYLOAD, OP_UPSERT_OBJECTS, SCENE_DELTA_HEADER_BYTES,
            SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION, SubmeshRange,
        };

        let mut core = RenderKernelCore::new();
        let mesh = core
            .register_mesh(MeshMeta {
                vertex_layout_id: 1,
                index_count: 6,
                vertex_count: 4,
                is_uint32_index: false,
                topology: 0,
                submeshes: vec![SubmeshRange {
                    first_index: 0,
                    index_count: 6,
                    base_vertex: 0,
                    first_vertex: 0,
                    vertex_count: 4,
                }],
            })
            .unwrap();
        let mat = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: 2,
                render_state_bits: 0,
                variant_flags: 0,
                queue: 2000,
                param_bytes: Vec::new(),
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        let push_u32 = |buf: &mut Vec<u8>, v: u32| buf.extend_from_slice(&v.to_le_bytes());
        let push_f32 = |buf: &mut Vec<u8>, v: f32| buf.extend_from_slice(&v.to_le_bytes());
        let mut payload = Vec::new();
        // Upsert 2 objects: 100 (batched) and 200 (single-row payload)
        push_u32(&mut payload, OP_UPSERT_OBJECTS as u32);
        push_u32(&mut payload, 2);
        for oid in [100u32, 200u32] {
            push_u32(&mut payload, oid);
            push_u32(&mut payload, mesh);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, mat);
            push_u32(&mut payload, 1);
            push_u32(&mut payload, OBJ_FLAG_VISIBLE);
            push_u32(&mut payload, 0);
            push_u32(&mut payload, 2000 << 16);
            for v in [-1.0f32, -1.0, -1.0, 1.0, 1.0, 1.0] {
                push_f32(&mut payload, v);
            }
        }
        // OP_SET_INSTANCES for oid=100 with 2 instances, colors, 3 custom floats/inst, and randoms
        let inst_flags =
            INSTANCE_FLAG_HAS_COLORS | INSTANCE_FLAG_HAS_CUSTOM_DATA | INSTANCE_FLAG_HAS_RANDOMS;
        let inst_bytes = 16 + 2 * 64 + 2 * 12 + (4 + 2 * 3 * 4) + 2 * 4;
        push_u32(&mut payload, (OP_SET_INSTANCES as u32) | ((inst_flags as u32) << 16));
        push_u32(&mut payload, inst_bytes as u32);
        push_u32(&mut payload, 100);
        push_u32(&mut payload, 2);
        push_f32(&mut payload, 0.0);
        push_f32(&mut payload, 0.0);
        for _ in 0..2 {
            for &v in &[
                1.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ] {
                push_f32(&mut payload, v);
            }
        }
        for &c in &[1.0f32, 0.0, 0.0, 0.0, 1.0, 0.0] {
            push_f32(&mut payload, c);
        }
        push_u32(&mut payload, 3);
        for &d in &[10.0f32, 20.0, 30.0, 40.0, 50.0, 60.0] {
            push_f32(&mut payload, d);
        }
        for &r in &[0.125f32, 0.875] {
            push_f32(&mut payload, r);
        }
        // OP_SET_INSTANCE_PAYLOAD for oid=200 with random=0.42 and 2 custom floats
        let p_bytes = 4 + 12 + 8;
        push_u32(&mut payload, OP_SET_INSTANCE_PAYLOAD as u32);
        push_u32(&mut payload, p_bytes as u32);
        push_u32(&mut payload, 1);
        push_u32(&mut payload, 200);
        push_f32(&mut payload, 0.42);
        push_u32(&mut payload, 2);
        push_f32(&mut payload, 7.5);
        push_f32(&mut payload, 9.25);

        let mut delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + payload.len());
        push_u32(&mut delta, SCENE_DELTA_MAGIC);
        push_u32(&mut delta, SCENE_DELTA_VERSION);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 1);
        push_u32(&mut delta, 0);
        push_u32(&mut delta, DELTA_FLAG_BASELINE);
        push_u32(&mut delta, 3);
        push_u32(&mut delta, payload.len() as u32);
        delta.extend_from_slice(&[0u8; 32]);
        delta.extend_from_slice(&payload);

        core.commit_scene_delta(&delta).unwrap();
        assert!(core.scene.instance_payload_dirty);
        let batch = &core.scene.instance_batches[&100];
        assert_eq!(batch.num_custom_data_floats, 3);
        assert_eq!(batch.custom_data, vec![10.0, 20.0, 30.0, 40.0, 50.0, 60.0]);
        assert_eq!(batch.randoms, vec![0.125, 0.875]);
        let obj_payload = &core.scene.object_instance_payloads[&200];
        assert!((obj_payload.random_id - 0.42).abs() < 1e-6);
        assert_eq!(obj_payload.custom_data, vec![7.5, 9.25]);

        // Removing oid=100 swap-removes oid=200 to row 0 and marks instance_payload_dirty.
        core.scene.instance_payload_dirty = false;
        let mut rm_payload = Vec::new();
        push_u32(&mut rm_payload, OP_REMOVE_OBJECTS as u32);
        push_u32(&mut rm_payload, 1);
        push_u32(&mut rm_payload, 100);
        let mut rm_delta = Vec::with_capacity(SCENE_DELTA_HEADER_BYTES + rm_payload.len());
        push_u32(&mut rm_delta, SCENE_DELTA_MAGIC);
        push_u32(&mut rm_delta, SCENE_DELTA_VERSION);
        push_u32(&mut rm_delta, 1);
        push_u32(&mut rm_delta, 2);
        push_u32(&mut rm_delta, 1);
        push_u32(&mut rm_delta, 0);
        push_u32(&mut rm_delta, 1);
        push_u32(&mut rm_delta, rm_payload.len() as u32);
        rm_delta.extend_from_slice(&[0u8; 32]);
        rm_delta.extend_from_slice(&rm_payload);
        core.commit_scene_delta(&rm_delta).unwrap();
        assert!(core.scene.instance_payload_dirty);
        assert!(!core.scene.instance_batches.contains_key(&100));
        assert!(core.scene.object_instance_payloads.contains_key(&200));
    }
}
