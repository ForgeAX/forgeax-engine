//! Frame bind-group construction, caching, and material/mesh/scene-object binding resolution.

use super::executor_types::*;
use super::WgpuKernelExecutor;
use std::collections::HashMap;
use std::num::NonZeroU64;

impl WgpuKernelExecutor {
    fn create_frame_bind_group(
        &self,
        layout: &wgpu::BindGroupLayout,
        group_slot: u32,
        set_id: u32,
        buffer_size_caps: Option<&HashMap<(u32, u32), u64>>,
    ) -> Option<wgpu::BindGroup> {
        if set_id == 0 {
            return None;
        }
        let entries_spec = self.frame_binding_sets.get(&set_id)?;
        if entries_spec.is_empty() {
            return None;
        }
        // Build owned subresource views and bindless RT texture-view arrays first so they outlive
        // the `BindGroupEntry` borrows.
        let supports_cube_array = self.supports_cube_array_depth();
        let mut owned_views: Vec<(usize, wgpu::TextureView)> = Vec::new();
        #[cfg(not(target_arch = "wasm32"))]
        let mut rt_tex_views: Option<Vec<&wgpu::TextureView>> = None;
        for (idx, e) in entries_spec.iter().enumerate() {
            if matches!(e.kind, BINDING_KIND_TEXTURE | BINDING_KIND_TEMP_TEXTURE) {
                if let Some(tex) = self.resolve_tex(e.handle) {
                    if let Some(view) =
                        decode_binding_subresource_view(tex, e.offset, supports_cube_array)
                    {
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
                    let target_len = if partially_bound {
                        rt_ids.len().max(1)
                    } else {
                        crate::scene_accel::SCENE_RT_TEX_TABLE_SIZE
                    };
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

    /// Returns the persistent cache slot for `(owner_tag, group_slot, set_id)`, creating
    /// a `wgpu::BindGroup` only on miss so steady-state frames do zero GPU bind-group creation.
    pub(super) fn get_or_create_frame_bg_slot(
        &mut self,
        owner_tag: u64,
        group_slot: u32,
        layout: &wgpu::BindGroupLayout,
        set_id: u32,
        buffer_size_caps: Option<&HashMap<(u32, u32), u64>>,
    ) -> Option<usize> {
        if set_id == 0 {
            return None;
        }
        let entries_spec = self.frame_binding_sets.get(&set_id)?;
        if entries_spec.is_empty() {
            return None;
        }
        let lookup = FrameBgKeyRef {
            owner_tag,
            group_slot,
            entries: entries_spec.as_slice(),
        };
        if let Some(&idx) = self.frame_bg_index.get(&lookup as &dyn FrameBgKeyLookup) {
            return Some(idx);
        }
        let entries_owned = entries_spec.clone();
        let bg = self.create_frame_bind_group(layout, group_slot, set_id, buffer_size_caps)?;
        let idx = self.frame_bg_cache.len();
        self.frame_bg_cache.push(bg);
        self.frame_bg_index.insert(
            FrameBgKey {
                owner_tag,
                group_slot,
                entries: entries_owned,
            },
            idx,
        );
        Some(idx)
    }

    pub(super) fn get_or_create_visible_surface_custom_g3_slot(
        &mut self,
        set_id: u32,
    ) -> Option<usize> {
        if set_id == 0 {
            return None;
        }
        let entries_spec = self.frame_binding_sets.get(&set_id)?.clone();
        let row_entry = entries_spec
            .iter()
            .find(|e| e.slot == 0 && e.kind == BINDING_KIND_BUFFER)?;
        let cur_ver = self
            .scene_4bgl
            .as_ref()?
            .visible_surface_prev_obj_version();
        if cur_ver != 0 {
            let fast_key = FrameBgKey {
                owner_tag: 0x4B_4733_0001_0000u64 | (cur_ver & 0xFFFF),
                group_slot: 3,
                entries: entries_spec.clone(),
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
            owner_tag: 0x4B_4733_0001_0000u64 | (actual_ver & 0xFFFF),
            group_slot: 3,
            entries: entries_spec,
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
