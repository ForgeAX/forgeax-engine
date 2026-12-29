//! Frame bind-group construction, caching, and material/mesh/scene-object binding resolution.

use super::executor_types::*;
use super::WgpuKernelExecutor;
use std::borrow::Cow;
use std::collections::HashMap;
use std::num::NonZeroU64;

impl FrameBgOwner<'_> {
    fn into_owned(self) -> FrameBgOwner<'static> {
        match self {
            Self::Render(p) => FrameBgOwner::Render(Cow::Owned(p.into_owned())),
            Self::Compute(p) => FrameBgOwner::Compute(Cow::Owned(p.into_owned())),
            Self::Explicit(l) => FrameBgOwner::Explicit(Cow::Owned(l.into_owned())),
            Self::PreviousObjects(v) => FrameBgOwner::PreviousObjects(v),
        }
    }
}

// Resolve while borrowing the actual pipeline. Only a miss needs an owned key and
// a device layout. Commit after releasing the pipeline borrow.
pub(super) enum FrameBgSlot {
    Cached(usize),
    Created(FrameBgKey<'static>, wgpu::BindGroup),
}

impl FrameBgSlot {
    fn resolve(
        index: &HashMap<FrameBgKey<'static>, usize>,
        owner: FrameBgOwner<'_>,
        group_slot: u32,
        entries: &[FrameBindingEntry],
        create: impl FnOnce(&FrameBgOwner<'_>) -> Option<wgpu::BindGroup>,
    ) -> Option<Self> {
        let key = FrameBgKey {
            owner,
            group_slot,
            entries: Cow::Borrowed(entries),
        };
        if let Some(&idx) = index.get(&key) {
            return Some(Self::Cached(idx));
        }
        let bg = create(&key.owner)?;
        let owned = FrameBgKey {
            owner: key.owner.into_owned(),
            group_slot,
            entries: Cow::Owned(entries.to_vec()),
        };
        Some(Self::Created(owned, bg))
    }
}

// Collect IDs within the existing destruction scope (cf. UE 5.9
// FRHIResource::GatherResourcesToDelete). Compact before the next consumer,
// including a new resource registered under a recycled ID.
#[derive(Default)]
pub(super) struct FrameBindingRetirements {
    buffers: Vec<u32>,
    textures: Vec<u32>,
    samplers: Vec<u32>,
    mesh_vertices: Vec<u32>,
    mesh_indices: Vec<u32>,
    skin_joints: bool,
    remap: Vec<usize>,
}

impl FrameBindingRetirements {
    fn affects(&self, entry: &FrameBindingEntry) -> bool {
        // Material slot zero is the material UBO. Other material slots and
        // external mesh buffers can alias resources absent from the key.
        match entry.kind {
            BINDING_KIND_MATERIAL_SLOT => {
                entry.offset != 0
                    && (!self.buffers.is_empty()
                        || !self.textures.is_empty()
                        || !self.samplers.is_empty())
            }
            BINDING_KIND_SCENE_SKIN_JOINTS => self.skin_joints,
            BINDING_KIND_MESH_VB => {
                !self.buffers.is_empty() || self.mesh_vertices.binary_search(&entry.handle).is_ok()
            }
            BINDING_KIND_MESH_IB => self.mesh_indices.binary_search(&entry.handle).is_ok(),
            BINDING_KIND_SAMPLER => self.samplers.binary_search(&entry.handle).is_ok(),
            BINDING_KIND_SCENE_RT_TEX_TABLE => !self.textures.is_empty(),
            BINDING_KIND_BUFFER => self.buffers.binary_search(&entry.handle).is_ok(),
            BINDING_KIND_TEXTURE | BINDING_KIND_TEMP_TEXTURE | BINDING_KIND_DYNAMIC_TEXTURE => {
                self.textures.binary_search(&entry.handle).is_ok()
            }
            _ => false,
        }
    }

    // Only between passes: pass-local indices are populated afresh before encoding.
    fn flush<T>(&mut self, groups: &mut Vec<T>, index: &mut HashMap<FrameBgKey<'static>, usize>) {
        if self.buffers.is_empty()
            && self.textures.is_empty()
            && self.samplers.is_empty()
            && self.mesh_vertices.is_empty()
            && self.mesh_indices.is_empty()
            && !self.skin_joints
        {
            return;
        }
        if groups.len() != index.len() {
            // Unindexed entries have no dependency information.
            groups.clear();
            index.clear();
        }
        self.buffers.sort_unstable();
        self.textures.sort_unstable();
        self.samplers.sort_unstable();
        self.mesh_vertices.sort_unstable();
        self.mesh_indices.sort_unstable();
        let mut remap = std::mem::take(&mut self.remap);
        index.retain(|key, slot| {
            if !key.entries.iter().any(|entry| self.affects(entry)) {
                return true;
            }
            if remap.is_empty() {
                remap.resize(groups.len(), 0);
            }
            remap[*slot] = usize::MAX;
            false
        });
        self.buffers.clear();
        self.textures.clear();
        self.samplers.clear();
        self.mesh_vertices.clear();
        self.mesh_indices.clear();
        self.skin_joints = false;
        if !remap.is_empty() {
            let mut live = 0;
            for (old, new) in remap.iter_mut().enumerate() {
                if *new != usize::MAX {
                    *new = live;
                    groups.swap(old, live);
                    live += 1;
                }
            }
            groups.truncate(live);
            for slot in index.values_mut() {
                *slot = remap[*slot];
            }
            remap.clear();
        }
        self.remap = remap;
    }
}

impl WgpuKernelExecutor {
    // The key names a mesh, while the physical slot can switch between live
    // buffers. Coalesce mapping changes until the next stream starts.
    pub(super) fn retire_mesh_vertex_binding(&mut self, mesh_id: u32) {
        if !self.frame_bg_cache.is_empty() {
            self.frame_batch
                .binding_retirements
                .mesh_vertices
                .push(mesh_id);
        }
    }

    #[allow(dead_code)]
    pub(super) fn retire_mesh_index_binding(&mut self, mesh_id: u32) {
        if !self.frame_bg_cache.is_empty() {
            self.frame_batch
                .binding_retirements
                .mesh_indices
                .push(mesh_id);
        }
    }

    pub(super) fn invalidate_frame_sampler_bindings(&mut self, sampler_id: u32) {
        self.frame_batch.binding_retirements.samplers.push(sampler_id);
        if !self.frame_batch.is_active() {
            self.flush_frame_binding_retirements();
        }
    }

    pub(super) fn retire_resolved_vertex_bindings(&mut self, buffer_id: u32) {
        if self.frame_bg_cache.is_empty() || self.meshes.external_vb.is_empty() {
            return;
        }
        let retired = &mut self.frame_batch.binding_retirements.mesh_vertices;
        for (&mesh_id, &id) in &self.meshes.external_vb {
            if id == buffer_id {
                retired.push(mesh_id);
            }
        }
    }

    // Joint bindings have a fixed logical slot, not a resource handle. Both
    // retained deltas and direct uploads can replace the physical allocation.
    pub(super) fn invalidate_frame_skin_bindings(&mut self) {
        self.frame_batch.binding_retirements.skin_joints = true;
        self.flush_frame_binding_retirements();
    }

    pub(super) fn flush_frame_binding_retirements(&mut self) {
        self.frame_batch
            .binding_retirements
            .flush(&mut self.frame_bg_cache, &mut self.frame_bg_index);
    }

    pub(super) fn invalidate_frame_buffer_bindings(&mut self, id: u32) {
        self.frame_batch.binding_retirements.buffers.push(id);
        if !self.frame_batch.is_active() {
            self.flush_frame_binding_retirements();
        }
    }

    pub(super) fn retire_frame_texture_bindings(&mut self, id: u32) {
        self.frame_batch.binding_retirements.textures.push(id);
    }

    pub(super) fn invalidate_frame_texture_bindings(&mut self, id: u32) {
        self.retire_frame_texture_bindings(id);
        if !self.frame_batch.is_active() {
            self.flush_frame_binding_retirements();
        }
    }

    fn create_frame_bind_group(
        &self,
        layout: &wgpu::BindGroupLayout,
        group_slot: u32,
        entries_spec: &[FrameBindingEntry],
        buffer_size_caps: Option<&HashMap<(u32, u32), u64>>,
    ) -> Option<wgpu::BindGroup> {
        // Build owned subresource views and bindless RT texture-view arrays first so they outlive
        // the `BindGroupEntry` borrows.
        let mut supports_cube_array = None;
        let mut owned_views: Vec<(usize, wgpu::TextureView)> = Vec::new();
        #[cfg(not(target_arch = "wasm32"))]
        let mut rt_tex_views: Option<Vec<&wgpu::TextureView>> = None;
        for (idx, e) in entries_spec.iter().enumerate() {
            if matches!(e.kind, BINDING_KIND_TEXTURE | BINDING_KIND_TEMP_TEXTURE) {
                if let Some(tex) = self.resolve_tex(e.handle) {
                    let cube_array = *supports_cube_array
                        .get_or_insert_with(|| self.supports_cube_array_depth());
                    if let Some(view) = decode_binding_subresource_view(tex, e.offset, cube_array) {
                        owned_views.push((idx, view));
                    }
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            if e.kind == BINDING_KIND_SCENE_RT_TEX_TABLE && rt_tex_views.is_none() {
                if let Some(fallback) = self.scene_accel.fallback_white_view() {
                    let partially_bound = self
                        .device
                        .features()
                        .contains(wgpu::Features::PARTIALLY_BOUND_BINDING_ARRAY);
                    let rt_ids = self.scene_accel.rt_tex_ids();
                    let target_len =
                        rt_tex_table_target_len(partially_bound, &self.backend_name, rt_ids.len());
                    let mut views = Vec::with_capacity(target_len);
                    for &tid in rt_ids {
                        if let Some(tex) = self.textures.get(&tid) {
                            if crate::scene_accel::is_rt_bindless_2d_sampleable(tex) {
                                views.push(&tex.view);
                                continue;
                            }
                        }
                        views.push(fallback);
                    }
                    if views.len() < target_len {
                        views.resize(target_len, fallback);
                    }
                    rt_tex_views = Some(views);
                }
            }
        }
        let mut entries: Vec<wgpu::BindGroupEntry<'_>> = Vec::with_capacity(entries_spec.len());
        for (idx, e) in entries_spec.iter().enumerate() {
            match e.kind {
                BINDING_KIND_DYNAMIC_TEXTURE => {
                    if let Some(tex) = self.dynamic_textures.get(&e.handle) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::TextureView(&tex.view),
                        });
                    }
                }
                BINDING_KIND_TEXTURE | BINDING_KIND_TEMP_TEXTURE => {
                    if let Some((_, sub_view)) = owned_views.iter().find(|(i, _)| *i == idx) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::TextureView(sub_view),
                        });
                    } else if let Some(tex) = self.resolve_tex(e.handle) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::TextureView(&tex.view),
                        });
                    }
                }
                BINDING_KIND_BUFFER => {
                    if let Some(buf) = self.buffers.get(&e.handle) {
                        let offset = e.offset as u64;
                        let size = buffer_size_caps
                            .and_then(|caps| caps.get(&(group_slot, e.slot)).copied())
                            .and_then(|cap| {
                                NonZeroU64::new(cap.min(buf.size().saturating_sub(offset)))
                            });
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset,
                                size,
                            }),
                        });
                    }
                }
                BINDING_KIND_SAMPLER => {
                    if let Some(sampler) = self.samplers.get(&e.handle) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Sampler(sampler),
                        });
                    }
                }
                BINDING_KIND_UNIFORM_SLICE => {
                    if let Some(ref buf) = self.frame_uniform_buffer {
                        let size = NonZeroU64::new(e.offset as u64);
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: e.handle as u64,
                                size,
                            }),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_TLAS => {
                    if let Some(tlas) = self.scene_accel.tlas() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::AccelerationStructure(tlas),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_FAR_FIELD_TLAS => {
                    if let Some(tlas) = self.scene_accel.far_field_tlas() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::AccelerationStructure(tlas),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_RT_INSTANCES => {
                    if let Some(buf) = self.scene_accel.instance_buffer() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: 0,
                                size: None,
                            }),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_FAR_FIELD_RT_INSTANCES => {
                    if let Some(buf) = self.scene_accel.far_field_instance_buffer() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: 0,
                                size: None,
                            }),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_RT_TRIANGLES => {
                    if let Some(buf) = self.scene_accel.triangle_buffer() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: 0,
                                size: None,
                            }),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_RT_TEX_TABLE => {
                    if let Some(ref views) = rt_tex_views {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::TextureViewArray(views.as_slice()),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_SC_MESH_CARDS..=BINDING_KIND_SCENE_SC_TILE_SHADOW_DS
                | BINDING_KIND_SCENE_SC_FEEDBACK_RAW
                | BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED => {
                    if let Some(entry) = self.resolve_surface_cache_binding(e.slot, e.kind) {
                        entries.push(entry);
                    }
                }
                BINDING_KIND_SCENE_LIGHTS | BINDING_KIND_SCENE_LIGHT_TREE => {
                    let buffer = self.scene_4bgl.as_ref().map(|scene| match e.kind {
                        BINDING_KIND_SCENE_LIGHTS => scene.scene_lights_buffer(),
                        _ => scene.scene_light_tree_buffer(),
                    });
                    if let Some(buffer) = buffer {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer,
                                offset: 0,
                                size: None,
                            }),
                        });
                    }
                }
                BINDING_KIND_SCENE_BOUNDS
                | BINDING_KIND_SCENE_INSTANCE_ROWS
                | BINDING_KIND_SCENE_OCCLUSION_ARGS
                | BINDING_KIND_SCENE_SLOT_DRAW
                | BINDING_KIND_SCENE_VISIBLE_ROWS
                | BINDING_KIND_SCENE_RETEST_ARGS
                | BINDING_KIND_SCENE_RETEST_ROWS => {
                    let buffer = self.scene_4bgl.as_ref().and_then(|scene| match e.kind {
                        BINDING_KIND_SCENE_BOUNDS => scene.bounds_buffer(),
                        BINDING_KIND_SCENE_OCCLUSION_ARGS => scene.occlusion_args_buffer(),
                        BINDING_KIND_SCENE_SLOT_DRAW => scene.occlusion_slot_draw_buffer(),
                        BINDING_KIND_SCENE_VISIBLE_ROWS => scene.visible_rows_buffer(),
                        BINDING_KIND_SCENE_RETEST_ARGS => scene.occlusion_phase_args_buffer(1),
                        BINDING_KIND_SCENE_RETEST_ROWS => scene.retest_rows_buffer(),
                        _ => Some(scene.instance_rows_buffer().0),
                    });
                    if let Some(buffer) = buffer {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer,
                                offset: 0,
                                size: None,
                            }),
                        });
                    }
                }
                BINDING_KIND_MESH_VB => {
                    let vb_buf = self
                        .meshes
                        .external_vb
                        .get(&e.handle)
                        .and_then(|bid| self.buffers.get(bid))
                        .or_else(|| self.meshes.get(&e.handle).map(|m| &m.vb));
                    if let Some(buf) = vb_buf {
                        let offset = e.offset as u64;
                        let size = buffer_size_caps
                            .and_then(|caps| caps.get(&(group_slot, e.slot)).copied())
                            .and_then(|cap| {
                                NonZeroU64::new(cap.min(buf.size().saturating_sub(offset)))
                            });
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset,
                                size,
                            }),
                        });
                    }
                }
                BINDING_KIND_MESH_IB => {
                    let ib_buf = self
                        .meshes
                        .get(&e.handle)
                        .and_then(|m| m.ib.as_ref())
                        .or_else(|| {
                            self.scene_4bgl
                                .as_ref()
                                .map(|s4| s4.default_storage_buffer())
                        });
                    if let Some(buf) = ib_buf {
                        let offset = e.offset as u64;
                        let size = buffer_size_caps
                            .and_then(|caps| caps.get(&(group_slot, e.slot)).copied())
                            .and_then(|cap| {
                                NonZeroU64::new(cap.min(buf.size().saturating_sub(offset)))
                            });
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset,
                                size,
                            }),
                        });
                    }
                }
                BINDING_KIND_MATERIAL_SLOT => {
                    if let Some(resource) = self.resolve_material_slot_binding(e.handle, e.offset) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource,
                        });
                    }
                }
                BINDING_KIND_SCENE_OBJECTS => {
                    if let Some(ref s4) = self.scene_4bgl {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: s4.scene_objects_buffer().0.as_entire_binding(),
                        });
                    }
                }
                BINDING_KIND_SCENE_SKIN_JOINTS => {
                    if let Some(ref s4) = self.scene_4bgl {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: s4.skin_joints_buffer().as_entire_binding(),
                        });
                    }
                }
                _ => {}
            }
        }
        if entries.is_empty() {
            return None;
        }
        Some(self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.frame-bg"),
            layout,
            entries: &entries,
        }))
    }

    fn resolve_material_slot_binding(
        &self,
        mat_id: u32,
        mat_slot: u32,
    ) -> Option<wgpu::BindingResource<'_>> {
        let mat = self.materials.get(&mat_id)?;
        if mat_slot == 0 {
            return Some(mat.uniform_buffer.as_entire_binding());
        }
        let s4 = self.scene_4bgl.as_ref()?;
        let custom_layout = self
            .shaders
            .get(&Self::shader_map_key(mat.shader_program_id))
            .and_then(|s| s.desc.custom_material_layout.as_deref());
        if let Some(layout_entries) = custom_layout {
            let entry = layout_entries.iter().find(|le| le.binding == mat_slot)?;
            let merged = Self::merge_custom_material_bindings(
                layout_entries,
                &mat.custom_bindings,
                mat.base_color_texture_id,
                mat.sampler_id,
                mat.normal_texture_id,
                mat.metallic_roughness_texture_id,
                mat.emissive_texture_id,
                mat.occlusion_texture_id,
            );
            let bound = merged.iter().find(|b| b.binding == mat_slot);
            let resolve_tex =
                |tid: u32| self.resolve_tex(tid).map(|t| (&t.view, t.format));
            let resolve_cube =
                |tid: u32| self.textures.get(&tid).and_then(|t| t.cube_view.as_ref());
            let resolve_array =
                |tid: u32| self.textures.get(&tid).and_then(|t| t.array_view.as_ref());
            let resolve_smp = |sid: u32| self.samplers.get(&sid);
            let resolve_buf = |bid: u32| self.buffers.get(&bid);
            return Some(s4.resolve_custom_material_entry_resource(
                entry,
                bound,
                &resolve_tex,
                &resolve_cube,
                &resolve_array,
                &resolve_smp,
                &resolve_buf,
            ));
        }
        match mat_slot {
            1 => Some(wgpu::BindingResource::TextureView(
                mat.base_color_texture_id
                    .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view))
                    .unwrap_or(&s4.default_white_view),
            )),
            2 => Some(wgpu::BindingResource::Sampler(
                mat.sampler_id
                    .and_then(|sid| self.samplers.get(&sid))
                    .unwrap_or(&s4.default_sampler),
            )),
            3 => Some(wgpu::BindingResource::TextureView(
                mat.normal_texture_id
                    .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view))
                    .unwrap_or(&s4.default_normal_view),
            )),
            4 => Some(wgpu::BindingResource::TextureView(
                mat.metallic_roughness_texture_id
                    .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view))
                    .unwrap_or(&s4.default_white_view),
            )),
            5 => Some(wgpu::BindingResource::TextureView(
                mat.emissive_texture_id
                    .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view))
                    .unwrap_or(&s4.default_white_view),
            )),
            6 => Some(wgpu::BindingResource::TextureView(
                mat.occlusion_texture_id
                    .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view))
                    .unwrap_or(&s4.default_white_view),
            )),
            _ => None,
        }
    }

    pub(super) fn prepare_frame_bg_slot(
        &self,
        owner: FrameBgOwner<'_>,
        group_slot: u32,
        set_id: u32,
        shader_key: Option<u32>,
    ) -> Option<FrameBgSlot> {
        if set_id == 0 {
            return None;
        }
        let entries = self.frame_binding_sets.get(&set_id)?;
        if entries.is_empty() {
            return None;
        }
        FrameBgSlot::resolve(&self.frame_bg_index, owner, group_slot, entries, |owner| {
            let layout = match owner {
                FrameBgOwner::Render(p) => p.get_bind_group_layout(group_slot),
                FrameBgOwner::Compute(p) => p.get_bind_group_layout(group_slot),
                FrameBgOwner::Explicit(l) => l.as_ref().clone(),
                FrameBgOwner::PreviousObjects(_) => return None, // Custom G3 has a dedicated builder.
            };
            let caps = shader_key
                .and_then(|key| self.shaders.get(&key))
                .map(|shader| &shader.dynamic_uniform_sizes);
            self.create_frame_bind_group(&layout, group_slot, entries, caps)
        })
    }

    pub(super) fn commit_frame_bg_slot(&mut self, slot: FrameBgSlot) -> usize {
        match slot {
            FrameBgSlot::Cached(idx) => idx,
            FrameBgSlot::Created(key, bg) => {
                let idx = self.frame_bg_cache.len();
                self.frame_bg_cache.push(bg);
                self.frame_bg_index.insert(key, idx);
                idx
            }
        }
    }

    pub(super) fn get_or_create_visible_surface_custom_g3_slot(
        &mut self,
        set_id: u32,
    ) -> Option<usize> {
        if set_id == 0 {
            return None;
        }
        let entries_spec = self.frame_binding_sets.get(&set_id)?;
        let row_entry = entries_spec
            .iter()
            .find(|e| e.slot == 0 && e.kind == BINDING_KIND_BUFFER)?;
        let cur_ver = self
            .scene_4bgl
            .as_ref()?
            .visible_surface_prev_obj_version();
        if cur_ver != 0 {
            let fast_key = FrameBgKey {
                owner: FrameBgOwner::PreviousObjects(cur_ver),
                group_slot: 3,
                entries: Cow::Borrowed(entries_spec),
            };
            if let Some(&idx) = self.frame_bg_index.get(&fast_key) {
                return Some(idx);
            }
        }
        let row_buf = self.buffers.get(&row_entry.handle)?;
        let (bg, actual_ver) = self
            .scene_4bgl
            .as_mut()?
            .create_visible_surface_custom_g3_bind_group(
                &self.device,
                row_buf,
                row_entry.offset as u64,
            )?;
        let key = FrameBgKey {
            owner: FrameBgOwner::PreviousObjects(actual_ver),
            group_slot: 3,
            entries: Cow::Owned(entries_spec.clone()),
        };
        if let Some(&idx) = self.frame_bg_index.get(&key) {
            return Some(idx);
        }
        let idx = self.frame_bg_cache.len();
        self.frame_bg_cache.push(bg);
        self.frame_bg_index.insert(key, idx);
        Some(idx)
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn rt_tex_table_target_len(
    partially_bound: bool,
    backend_name: &str,
    active_count: usize,
) -> usize {
    // On Metal, `wgpu-hal` allocates the bindless texture argument buffer with
    // `BoundsCheckPolicy::Unchecked` sized to the bound slice length; pad to the
    // full WGSL table size (4096 × 8B = 32 KiB) so any valid WGSL slot index is safe.
    if partially_bound && backend_name != "Metal" {
        active_count.max(1)
    } else {
        crate::scene_accel::SCENE_RT_TEX_TABLE_SIZE
    }
}

#[cfg(test)]
#[path = "__tests__/frame_bindings.rs"]
mod tests;
