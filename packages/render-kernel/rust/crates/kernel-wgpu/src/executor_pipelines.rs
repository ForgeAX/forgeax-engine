//! Pipeline compilation and PSO slot management for `WgpuKernelExecutor`.

use super::executor_types::*;
use super::WgpuKernelExecutor;
use crate::types::{parse_compare_function, parse_texture_format, parse_vertex_format};
use forgeax_render_kernel_core::planner::TEMP_TEXTURE_TAG_BIT;
use forgeax_render_kernel_core::pso::{
    PsoKey, PsoStatus, PsoTable, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_DEPTH_PREPASS,
    PASS_TAG_FORWARD_OPAQUE, PASS_TAG_FORWARD_TRANSPARENT, PASS_TAG_SHADOW_DEPTH,
};
use forgeax_render_kernel_core::scene::RetainedRenderScene;

impl WgpuKernelExecutor {
    #[inline(always)]
    pub(super) fn get_pso_slot(&self, slot_id: u32, sample_count: u32) -> Option<&PsoEntry> {
        let idx = slot_id as usize;
        if sample_count > 1 {
            if idx < MAX_DENSE_SLOT {
                self.pso_by_slot_msaa.get(idx).and_then(|entry| entry.as_ref())
            } else {
                self.pso_by_slot_msaa_overflow.get(&slot_id)
            }
        } else if idx < MAX_DENSE_SLOT {
            self.pso_by_slot.get(idx).and_then(|entry| entry.as_ref())
        } else {
            self.pso_by_slot_overflow.get(&slot_id)
        }
    }

    #[inline]
    pub(super) fn set_pso_slot(&mut self, slot_id: u32, sample_count: u32, entry: PsoEntry) {
        let idx = slot_id as usize;
        if sample_count > 1 {
            if idx < MAX_DENSE_SLOT {
                if idx >= self.pso_by_slot_msaa.len() {
                    self.pso_by_slot_msaa.resize_with(idx + 1, || None);
                }
                self.pso_by_slot_msaa[idx] = Some(entry);
            } else {
                self.pso_by_slot_msaa_overflow.insert(slot_id, entry);
            }
        } else if idx < MAX_DENSE_SLOT {
            if idx >= self.pso_by_slot.len() {
                self.pso_by_slot.resize_with(idx + 1, || None);
            }
            self.pso_by_slot[idx] = Some(entry);
        } else {
            self.pso_by_slot_overflow.insert(slot_id, entry);
        }
    }

    #[inline]
    pub(super) fn resolve_pso_for_pass(
        &self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        slot_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
    ) -> Option<&PsoEntry> {
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        if let Some(entry) = self.get_pso_slot(slot_id, target_samples) {
            if entry.color_formats.is_empty()
                || pass_color_formats.is_empty()
                || entry.color_formats.as_slice() == pass_color_formats
            {
                entry.touch(self.executed_frame_count);
                return Some(entry);
            }
        }
        if !pass_color_formats.is_empty() {
            let fmt_key = ([w0, w1, w2, w3], target_samples, pass_color_formats.to_vec());
            if let Some(entry) = self.pso_by_key_fmt.get(&fmt_key) {
                entry.touch(self.executed_frame_count);
                return Some(entry);
            }
        }
        let found = self.get_pso_slot(slot_id, target_samples);
        if let Some(entry) = found {
            entry.touch(self.executed_frame_count);
        }
        found
    }

    #[inline]
    pub(super) fn invalidate_frame_bg_cache(&mut self) {
        self.frame_bg_cache.clear();
        self.frame_bg_index.clear();
    }

    pub fn register_pipeline(&mut self, slot_id: u32, pso: wgpu::RenderPipeline) {
        let frame = self.executed_frame_count;
        self.set_pso_slot(
            slot_id,
            1,
            PsoEntry {
                pipeline: pso,
                is_4bgl: false,
                has_custom_mat_layout: false,
                color_formats: Vec::new(),
                last_used_frame: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(frame)),
            },
        );
        self.invalidate_frame_bg_cache();
    }

    pub fn pool_texture(&self, slot_id: u32) -> Option<&wgpu::Texture> {
        self.pool_textures.get(&slot_id).map(|t| &t.texture)
    }

    pub(super) fn resolve_tex(&self, handle: u32) -> Option<&NativeTex> {
        if handle == 0 {
            return None;
        }
        if (handle & TEMP_TEXTURE_TAG_BIT) != 0 {
            let slot = handle & !TEMP_TEXTURE_TAG_BIT;
            return self.pool_textures.get(&slot);
        }
        self.textures
            .get(&handle)
            .or_else(|| self.dynamic_textures.get(&handle))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn ensure_render_pipeline(
        &mut self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        slot_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
    ) {
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        if let Some(entry) = self.get_pso_slot(slot_id, target_samples) {
            if entry.color_formats.is_empty()
                || pass_color_formats.is_empty()
                || entry.color_formats.as_slice() == pass_color_formats
            {
                return;
            }
        }
        let key = [w0, w1, w2, w3];
        let pass_tag = (w0 & 0xFF) as u8;
        let shader_id = (w1 >> 8) & 0x00FF_FFFF;
        let layout_family_id = ((w3 >> 16) & 0xFFFF) as u16;
        let render_state_bits = (w2 >> 16) | ((w3 & 0xFFFF) << 16);

        let default_color_fmt = self
            .surface
            .as_ref()
            .map(|s| s.format)
            .unwrap_or(wgpu::TextureFormat::Rgba8Unorm);

        let (
            is_4bgl,
            is_depth_only,
            use_fmt_override,
            shader_default_formats,
            custom_layout_opt,
        ) = {
            let Some(shader) = self.shaders.get(&shader_id) else {
                return;
            };
            let is_4bgl = layout_family_id == LAYOUT_FAMILY_SCENE_4BGL
                || shader.desc.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL as u32;
            let is_depth_only = pass_tag == PASS_TAG_SHADOW_DEPTH
                || pass_tag == PASS_TAG_DEPTH_PREPASS
                || (shader.desc.fragment_entry_point.is_none()
                    && shader.desc.color_formats.is_empty()
                    && shader.desc.color_targets.is_empty()
                    && (shader.desc.depth_format.is_some()
                        || shader.desc.depth_stencil.is_some()));
            let shader_default_formats: Vec<wgpu::TextureFormat> =
                if !shader.desc.color_targets.is_empty() {
                    shader
                        .desc
                        .color_targets
                        .iter()
                        .map(|ct| parse_texture_format(&ct.format))
                        .collect()
                } else if shader.desc.color_formats.is_empty() {
                    vec![default_color_fmt]
                } else {
                    shader
                        .desc
                        .color_formats
                        .iter()
                        .map(|fmt| parse_texture_format(fmt))
                        .collect()
                };
            let use_fmt_override = !is_depth_only
                && !pass_color_formats.is_empty()
                && shader.desc.color_targets.is_empty()
                && pass_color_formats != shader_default_formats.as_slice();
            let custom_layout_opt = if is_4bgl {
                shader.desc.custom_material_layout.clone()
            } else {
                None
            };
            (
                is_4bgl,
                is_depth_only,
                use_fmt_override,
                shader_default_formats,
                custom_layout_opt,
            )
        };

        if use_fmt_override {
            let fmt_key = (key, target_samples, pass_color_formats.to_vec());
            if self.pso_by_key_fmt.contains_key(&fmt_key) {
                return;
            }
        } else {
            if self.get_pso_slot(slot_id, target_samples).is_some() {
                return;
            }
            let existing_entry = if target_samples > 1 {
                self.pso_by_key_msaa.get(&key)
            } else {
                self.pso_by_key.get(&key)
            };
            if let Some(existing) = existing_entry {
                let cloned = existing.clone();
                self.set_pso_slot(slot_id, target_samples, cloned);
                return;
            }
        }

        let custom_layout_idx = match (is_4bgl, custom_layout_opt.as_deref()) {
            (true, Some(entries)) => {
                let Some(ref mut s4) = self.scene_4bgl else {
                    return;
                };
                Some(s4.get_or_create_custom_material_layout_index(&self.device, entries))
            }
            _ => None,
        };
        let has_custom_mat_layout = custom_layout_idx.is_some();

        if !self.ensure_shader_module(shader_id) {
            return;
        }
        let Some(shader) = self.shaders.get(&shader_id) else {
            return;
        };
        let blend_state = shader
            .desc
            .blend_state
            .as_ref()
            .map(parse_custom_blend_state)
            .or_else(|| parse_blend_mode(shader.desc.blend_mode.as_deref()))
            .or_else(|| {
                if (render_state_bits & (1 << 6)) != 0 {
                    parse_blend_mode(Some("additive"))
                } else if (render_state_bits & (1 << 5)) != 0 {
                    Some(wgpu::BlendState::ALPHA_BLENDING)
                } else {
                    None
                }
            });
        let topology = parse_primitive_topology(shader.desc.primitive_topology.as_deref());
        let color_targets: Vec<Option<wgpu::ColorTargetState>> = if is_depth_only {
            Vec::new()
        } else if !shader.desc.color_targets.is_empty() {
            shader
                .desc
                .color_targets
                .iter()
                .map(|ct| {
                    let ct_blend = if let Some(ref custom) = ct.blend_state {
                        Some(parse_custom_blend_state(custom))
                    } else {
                        match ct.blend_mode.as_deref() {
                            Some("none") => None,
                            Some(mode) => parse_blend_mode(Some(mode)),
                            None => blend_state,
                        }
                    };
                    let write_mask = ct
                        .write_mask
                        .map(wgpu::ColorWrites::from_bits_truncate)
                        .unwrap_or(wgpu::ColorWrites::ALL);
                    Some(wgpu::ColorTargetState {
                        format: parse_texture_format(&ct.format),
                        blend: ct_blend,
                        write_mask,
                    })
                })
                .collect()
        } else {
            let effective_formats: &[wgpu::TextureFormat] = if use_fmt_override {
                pass_color_formats
            } else {
                &shader_default_formats
            };
            let has_frag_location1 = shader
                .desc
                .code
                .find("@fragment")
                .map(|idx| shader.desc.code[idx..].contains("@location(1)"))
                .unwrap_or(false);
            effective_formats
                .iter()
                .enumerate()
                .map(|(index, &format)| {
                    Some(wgpu::ColorTargetState {
                        format,
                        blend: blend_state,
                        write_mask: if index > 0 && !has_frag_location1 {
                            wgpu::ColorWrites::empty()
                        } else {
                            wgpu::ColorWrites::ALL
                        },
                    })
                })
                .collect()
        };

        let owned_attrs: Vec<Vec<wgpu::VertexAttribute>> = shader
            .desc
            .vertex_buffer_layouts
            .iter()
            .map(|vb| {
                vb.attributes
                    .iter()
                    .map(|a| wgpu::VertexAttribute {
                        format: parse_vertex_format(&a.format),
                        offset: a.offset,
                        shader_location: a.shader_location,
                    })
                    .collect()
            })
            .collect();
        let vb_layouts: Vec<Option<wgpu::VertexBufferLayout<'_>>> = shader
            .desc
            .vertex_buffer_layouts
            .iter()
            .enumerate()
            .map(|(idx, vb)| {
                Some(wgpu::VertexBufferLayout {
                    array_stride: vb.array_stride,
                    step_mode: match vb.step_mode.as_deref() {
                        Some("instance") => wgpu::VertexStepMode::Instance,
                        _ => wgpu::VertexStepMode::Vertex,
                    },
                    attributes: &owned_attrs[idx],
                })
            })
            .collect();

        let depth_write = render_state_bits == 0 || (render_state_bits & 1) != 0;
        let depth_compare = match (render_state_bits >> 1) & 0x3 {
            1 => wgpu::CompareFunction::GreaterEqual,
            2 => wgpu::CompareFunction::Less,
            3 => wgpu::CompareFunction::Always,
            _ => wgpu::CompareFunction::LessEqual,
        };
        let cull_mode = shader
            .desc
            .cull_mode
            .as_deref()
            .map(|m| parse_cull_mode(Some(m)))
            .unwrap_or_else(|| match (render_state_bits >> 3) & 0x3 {
                1 => Some(wgpu::Face::Back),
                2 => Some(wgpu::Face::Front),
                _ => None,
            });
        let front_face = parse_front_face(shader.desc.front_face.as_deref());
        let depth_stencil = if let Some(ref ds) = shader.desc.depth_stencil {
            Some(wgpu::DepthStencilState {
                format: parse_texture_format(&ds.format),
                depth_write_enabled: Some(ds.depth_write_enabled.unwrap_or(depth_write)),
                depth_compare: Some(
                    ds.depth_compare
                        .as_deref()
                        .and_then(|c| parse_compare_function(Some(c)))
                        .unwrap_or(depth_compare),
                ),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState {
                    constant: ds.depth_bias.unwrap_or(0),
                    slope_scale: ds.depth_bias_slope_scale.unwrap_or(0.0),
                    clamp: ds.depth_bias_clamp.unwrap_or(0.0),
                },
            })
        } else {
            shader
                .desc
                .depth_format
                .as_deref()
                .map(|df| wgpu::DepthStencilState {
                    format: parse_texture_format(df),
                    depth_write_enabled: Some(depth_write),
                    depth_compare: Some(depth_compare),
                    stencil: wgpu::StencilState::default(),
                    bias: if is_depth_only {
                        wgpu::DepthBiasState {
                            constant: 2,
                            slope_scale: 2.0,
                            clamp: 0.0,
                        }
                    } else {
                        wgpu::DepthBiasState::default()
                    },
                })
        };

        let pso_label = shader
            .desc
            .label
            .as_deref()
            .map(|l| format!("{l}.pso.{slot_id}"))
            .unwrap_or_else(|| format!("kernel.pso.{slot_id}"));

        let layout = if is_4bgl {
            let Some(ref s4) = self.scene_4bgl else {
                return;
            };
            if let Some(idx) = custom_layout_idx {
                Some(s4.custom_pipeline_layout(idx))
            } else {
                Some(&s4.pipeline_layout)
            }
        } else {
            None
        };

        let msaa_count = if target_samples > 1 {
            target_samples
        } else {
            shader.desc.sample_count.max(1)
        };

        let Some(shader_module) = shader.module.as_ref() else {
            return;
        };
        let fragment_module = shader.fragment_module.as_ref().unwrap_or(shader_module);
        #[cfg(not(target_arch = "wasm32"))]
        let pso_cache = self.pipeline_cache.as_ref().map(|c| c.cache());
        #[cfg(target_arch = "wasm32")]
        let pso_cache: Option<&wgpu::PipelineCache> = None;
        let pso = super::apple_autoreleasepool(|| {
            self.device
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some(&pso_label),
                    layout,
                    vertex: wgpu::VertexState {
                        module: shader_module,
                        entry_point: Some(
                            shader
                                .desc
                                .vertex_entry_point
                                .as_deref()
                                .unwrap_or("vs_main"),
                        ),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        buffers: &vb_layouts,
                    },
                    fragment: if is_depth_only {
                        shader
                            .desc
                            .fragment_entry_point
                            .as_deref()
                            .map(|ep| wgpu::FragmentState {
                                module: fragment_module,
                                entry_point: Some(ep),
                                compilation_options: wgpu::PipelineCompilationOptions::default(),
                                targets: &[],
                            })
                    } else {
                        Some(wgpu::FragmentState {
                            module: fragment_module,
                            entry_point: Some(
                                shader
                                    .desc
                                    .fragment_entry_point
                                    .as_deref()
                                    .unwrap_or("fs_main"),
                            ),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            targets: &color_targets,
                        })
                    },
                    primitive: wgpu::PrimitiveState {
                        topology,
                        front_face,
                        cull_mode,
                        ..Default::default()
                    },
                    depth_stencil,
                    multisample: wgpu::MultisampleState {
                        count: msaa_count,
                        mask: !0,
                        alpha_to_coverage_enabled: msaa_count > 1
                            && shader.desc.alpha_to_coverage == Some(true),
                    },
                    multiview_mask: None,
                    cache: pso_cache,
                })
        });
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.note_pipeline_compiled();
        }
        self.compiled_psos_this_frame = self.compiled_psos_this_frame.saturating_add(1);
        if let Some(s) = self.shaders.get_mut(&shader_id) {
            s.has_compiled_pso = true;
        }
        let entry = PsoEntry {
            pipeline: pso,
            is_4bgl,
            has_custom_mat_layout,
            color_formats: if is_depth_only {
                Vec::new()
            } else if use_fmt_override {
                pass_color_formats.to_vec()
            } else {
                shader_default_formats
            },
            last_used_frame: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(
                self.executed_frame_count,
            )),
        };
        if use_fmt_override {
            self.pso_by_key_fmt
                .insert((key, target_samples, pass_color_formats.to_vec()), entry);
        } else {
            if target_samples > 1 {
                self.pso_by_key_msaa.insert(key, entry.clone());
            } else {
                self.pso_by_key.insert(key, entry.clone());
            }
            self.set_pso_slot(slot_id, target_samples, entry);
        }
    }

    pub(super) fn has_compiled_render_pipeline(
        &self,
        key: [u32; 4],
        slot_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
    ) -> bool {
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        if let Some(entry) = self.get_pso_slot(slot_id, target_samples) {
            if entry.color_formats.is_empty()
                || pass_color_formats.is_empty()
                || entry.color_formats.as_slice() == pass_color_formats
            {
                return true;
            }
        }
        let by_key = if target_samples > 1 {
            self.pso_by_key_msaa.get(&key)
        } else {
            self.pso_by_key.get(&key)
        };
        if let Some(entry) = by_key {
            if entry.color_formats.is_empty()
                || pass_color_formats.is_empty()
                || entry.color_formats.as_slice() == pass_color_formats
            {
                return true;
            }
        }
        if !pass_color_formats.is_empty() {
            let fmt_key = (key, target_samples, pass_color_formats.to_vec());
            if self.pso_by_key_fmt.contains_key(&fmt_key) {
                return true;
            }
        }
        false
    }

    /// Pre-compiles forward render pipelines for all live 4-BGL scene objects (including
    /// off-frustum objects culled on initial frames) using the exact attachment signature
    /// observed on the scene's forward passes. Eliminates mid-rotation PSO compilation stalls
    /// while skipping in O(1) when no new shaders/materials/meshes have been registered.
    pub fn prewarm_uncompiled_scene_psos(
        &mut self,
        scene: &RetainedRenderScene,
        pso_table: &mut PsoTable,
    ) -> u32 {
        let eager_reclaim = cfg!(any(target_os = "ios", target_os = "android"));
        self.prewarm_uncompiled_scene_psos_with_reclaim(scene, pso_table, eager_reclaim)
    }

    pub(super) fn prewarm_uncompiled_scene_psos_with_reclaim(
        &mut self,
        scene: &RetainedRenderScene,
        pso_table: &mut PsoTable,
        eager_reclaim: bool,
    ) -> u32 {
        let obj_count = scene.object_count();
        if obj_count == 0 {
            return 0;
        }
        if self.last_prewarmed_resource_gen == self.pso_prewarm_resource_gen
            && self.last_prewarmed_object_count == obj_count
            && self.pso_prewarm_resource_gen != 0
        {
            return 0;
        }
        if self.observed_opaque_pass.is_none() && self.observed_transparent_pass.is_none() {
            return 0;
        }
        let opaque_sig = self.observed_opaque_pass.clone();
        let transp_sig = self.observed_transparent_pass.clone();
        let mut seen: std::collections::HashSet<[u32; 4]> = std::collections::HashSet::new();
        // Collect uncompiled PSOs and group by `shader_key` so each shader compiles all its
        // variants contiguously and (when `eager_reclaim` is active on mobile) releases its
        // `wgpu::ShaderModule` (Naga IR + Metal MTLLibrary) immediately after its group finishes.
        let mut pending: Vec<(u32, [u32; 4], u32, bool)> = Vec::new();

        for row in 0..obj_count {
            let mesh_id = scene.mesh_ids[row];
            let mat_id = scene.material_ids[row];
            let (Ok(mesh), Ok(mat)) = (scene.meshes.get(mesh_id), scene.materials.get(mat_id))
            else {
                continue;
            };
            let shader_key = Self::shader_map_key(mat.shader_program_id);
            let Some(shader) = self.shaders.get(&shader_key) else {
                continue;
            };
            if shader.desc.compute_entry_point.is_some() && shader.desc.vertex_entry_point.is_none()
            {
                continue;
            }
            let is_4bgl = mat.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL
                || shader.desc.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL as u32;
            if !is_4bgl {
                continue;
            }
            let is_transparent = scene.queues[row] > 2500;
            let (pass_tag, sig_opt) = if is_transparent {
                (
                    PASS_TAG_FORWARD_TRANSPARENT,
                    transp_sig.as_ref().or(opaque_sig.as_ref()),
                )
            } else {
                (
                    PASS_TAG_FORWARD_OPAQUE,
                    opaque_sig.as_ref().or(transp_sig.as_ref()),
                )
            };
            let Some((pass_att_id, sample_count, color_formats)) = sig_opt else {
                continue;
            };
            let key = PsoKey::pack(
                mat.shader_program_id,
                mesh.vertex_layout_id,
                *pass_att_id,
                pass_tag,
                mat.layout_family_id,
                mat.render_state_bits,
                mat.variant_flags,
            );
            let w = key.to_u32x4();
            if !seen.insert(w) {
                continue;
            }
            let pso = pso_table.get_or_admit(key, PsoStatus::Ready);
            if !self.has_compiled_render_pipeline(w, pso.slot_id, *sample_count, color_formats) {
                pending.push((shader_key, w, pso.slot_id, is_transparent));
            }
        }
        pending.sort_unstable_by_key(|&(shader_key, _, slot_id, _)| (shader_key, slot_id));

        let mut compiled = 0u32;
        for idx in 0..pending.len() {
            let (shader_key, w, slot_id, is_transparent) = pending[idx];
            let sig_opt = if is_transparent {
                transp_sig.as_ref().or(opaque_sig.as_ref())
            } else {
                opaque_sig.as_ref().or(transp_sig.as_ref())
            };
            let Some((_, sample_count, color_formats)) = sig_opt else {
                continue;
            };
            self.ensure_render_pipeline(
                w[0],
                w[1],
                w[2],
                w[3],
                slot_id,
                *sample_count,
                color_formats,
            );
            compiled = compiled.saturating_add(1);
            if eager_reclaim {
                let next_diff_shader = pending
                    .get(idx + 1)
                    .is_none_or(|&(next_sk, ..)| next_sk != shader_key);
                if next_diff_shader {
                    let _ = self.reclaim_shader_module_now(shader_key);
                }
                if compiled % 4 == 0 {
                    self.pending_purge_bytes = 0;
                    super::apple_autoreleasepool(super::purge_native_allocator);
                }
            }
        }
        self.last_prewarmed_resource_gen = self.pso_prewarm_resource_gen;
        self.last_prewarmed_object_count = obj_count;
        #[cfg(not(target_arch = "wasm32"))]
        if compiled > 0 {
            if let Some(ref mut pc) = self.pipeline_cache {
                pc.maybe_flush_async();
            }
            if eager_reclaim {
                let _ = self.reclaim_compiled_shader_modules_now();
                super::apple_autoreleasepool(super::purge_native_allocator);
            }
        }
        compiled
    }

    pub(super) fn ensure_fullscreen_pipeline(&mut self, shader_id: u32, pass_sample_count: u32) {
        let key = Self::shader_map_key(shader_id);
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let needs = self
            .shaders
            .get(&key)
            .map(|s| {
                if target_samples > 1 {
                    s.fullscreen_pipeline_msaa.is_none()
                } else {
                    s.fullscreen_pipeline.is_none()
                }
            })
            .unwrap_or(false);
        if !needs {
            return;
        }
        if !self.ensure_shader_module(key) {
            return;
        }
        let Some(shader) = self.shaders.get(&key) else {
            return;
        };
        let default_color_fmt = self
            .surface
            .as_ref()
            .map(|s| s.format)
            .unwrap_or(wgpu::TextureFormat::Rgba8Unorm);
        let fs_blend = shader
            .desc
            .blend_state
            .as_ref()
            .map(parse_custom_blend_state)
            .or_else(|| parse_blend_mode(shader.desc.blend_mode.as_deref()));
        let color_targets: Vec<Option<wgpu::ColorTargetState>> =
            if !shader.desc.color_targets.is_empty() {
                shader
                    .desc
                    .color_targets
                    .iter()
                    .map(|ct| {
                        let ct_blend = if let Some(ref custom) = ct.blend_state {
                            Some(parse_custom_blend_state(custom))
                        } else {
                            match ct.blend_mode.as_deref() {
                                Some("none") => None,
                                Some(mode) => parse_blend_mode(Some(mode)),
                                None => fs_blend,
                            }
                        };
                        let write_mask = ct
                            .write_mask
                            .map(wgpu::ColorWrites::from_bits_truncate)
                            .unwrap_or(wgpu::ColorWrites::ALL);
                        Some(wgpu::ColorTargetState {
                            format: parse_texture_format(&ct.format),
                            blend: ct_blend,
                            write_mask,
                        })
                    })
                    .collect()
            } else if shader.desc.color_formats.is_empty() {
                vec![Some(wgpu::ColorTargetState {
                    format: default_color_fmt,
                    blend: fs_blend,
                    write_mask: wgpu::ColorWrites::ALL,
                })]
            } else {
                shader
                    .desc
                    .color_formats
                    .iter()
                    .map(|fmt| {
                        Some(wgpu::ColorTargetState {
                            format: parse_texture_format(fmt),
                            blend: fs_blend,
                            write_mask: wgpu::ColorWrites::ALL,
                        })
                    })
                    .collect()
            };
        let depth_stencil = if let Some(ref ds) = shader.desc.depth_stencil {
            Some(wgpu::DepthStencilState {
                format: parse_texture_format(&ds.format),
                depth_write_enabled: Some(ds.depth_write_enabled.unwrap_or(false)),
                depth_compare: Some(
                    ds.depth_compare
                        .as_deref()
                        .and_then(|c| parse_compare_function(Some(c)))
                        .unwrap_or(wgpu::CompareFunction::Always),
                ),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState {
                    constant: ds.depth_bias.unwrap_or(0),
                    slope_scale: ds.depth_bias_slope_scale.unwrap_or(0.0),
                    clamp: ds.depth_bias_clamp.unwrap_or(0.0),
                },
            })
        } else {
            shader
                .desc
                .depth_format
                .as_deref()
                .map(|df| wgpu::DepthStencilState {
                    format: parse_texture_format(df),
                    depth_write_enabled: Some(false),
                    depth_compare: Some(wgpu::CompareFunction::Always),
                    stencil: wgpu::StencilState::default(),
                    bias: wgpu::DepthBiasState::default(),
                })
        };
        let label = shader
            .desc
            .label
            .as_deref()
            .map(|l| format!("{l}.fullscreen"))
            .unwrap_or_else(|| format!("kernel.fs.{shader_id}"));
        let Some(shader_module) = shader.module.as_ref() else {
            return;
        };
        #[cfg(not(target_arch = "wasm32"))]
        let pso_cache = self.pipeline_cache.as_ref().map(|c| c.cache());
        #[cfg(target_arch = "wasm32")]
        let pso_cache: Option<&wgpu::PipelineCache> = None;
        let pso = super::apple_autoreleasepool(|| {
            self.device
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some(&label),
                    layout: None,
                    vertex: wgpu::VertexState {
                        module: shader_module,
                        entry_point: Some(
                            shader
                                .desc
                                .vertex_entry_point
                                .as_deref()
                                .unwrap_or("vs_main"),
                        ),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        buffers: &[],
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: shader_module,
                        entry_point: Some(
                            shader
                                .desc
                                .fragment_entry_point
                                .as_deref()
                                .unwrap_or("fs_main"),
                        ),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        targets: &color_targets,
                    }),
                    primitive: wgpu::PrimitiveState::default(),
                    depth_stencil,
                    multisample: wgpu::MultisampleState {
                        count: if target_samples > 1 {
                            target_samples
                        } else {
                            shader.desc.sample_count.max(1)
                        },
                        mask: !0,
                        alpha_to_coverage_enabled: false,
                    },
                    multiview_mask: None,
                    cache: pso_cache,
                })
        });
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.note_pipeline_compiled();
        }
        self.compiled_psos_this_frame = self.compiled_psos_this_frame.saturating_add(1);
        if let Some(s) = self.shaders.get_mut(&key) {
            s.has_compiled_pso = true;
            if target_samples > 1 {
                s.fullscreen_pipeline_msaa = Some(pso);
            } else {
                s.fullscreen_pipeline = Some(pso);
            }
        }
    }

    pub(super) fn ensure_compute_pipeline(&mut self, shader_id: u32) {
        let key = Self::shader_map_key(shader_id);
        let needs = self
            .shaders
            .get(&key)
            .map(|s| s.compute_pipeline.is_none())
            .unwrap_or(false);
        if !needs {
            return;
        }
        if !self.ensure_shader_module(key) {
            return;
        }
        let Some(shader) = self.shaders.get(&key) else {
            return;
        };
        let Some(shader_module) = shader.module.as_ref() else {
            return;
        };
        #[cfg(not(target_arch = "wasm32"))]
        let pso_cache = self.pipeline_cache.as_ref().map(|c| c.cache());
        #[cfg(target_arch = "wasm32")]
        let pso_cache: Option<&wgpu::PipelineCache> = None;
        let label = shader
            .desc
            .label
            .as_deref()
            .map(|l| format!("{l}.compute"))
            .unwrap_or_else(|| format!("kernel.cs.{shader_id}"));
        let pso = super::apple_autoreleasepool(|| {
            self.device
                .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                    label: Some(&label),
                    layout: None,
                    module: shader_module,
                    entry_point: Some(
                        shader
                            .desc
                            .compute_entry_point
                            .as_deref()
                            .unwrap_or("cs_main"),
                    ),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    cache: pso_cache,
                })
        });
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.note_pipeline_compiled();
        }
        self.compiled_psos_this_frame = self.compiled_psos_this_frame.saturating_add(1);
        if let Some(s) = self.shaders.get_mut(&key) {
            s.has_compiled_pso = true;
            s.compute_pipeline = Some(pso);
        }
    }

    pub(super) fn upload_frame_uniforms_ring(&mut self, uniform_data: &[u8]) {
        if uniform_data.is_empty() {
            return;
        }
        let needed = crate::staging_ring::align4_len(uniform_data.len()) as u64;
        if self.frame_uniform_buffer.is_none() || self.frame_uniform_capacity < needed {
            if let Some(old) = self.frame_uniform_buffer.take() {
                old.destroy();
            }
            let cap = needed.next_power_of_two().max(4096);
            self.frame_uniform_buffer = Some(self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.frame-uniform-ring"),
                size: cap,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }));
            self.frame_uniform_capacity = cap;
            self.invalidate_frame_bg_cache();
        }
        if let Some(ref buf) = self.frame_uniform_buffer {
            self.frame_uploads.push(buf, 0, uniform_data);
        }
    }

    pub(super) fn ensure_mipgen_pipeline(&mut self, format: wgpu::TextureFormat) {
        if self.mipgen_pipelines.contains_key(&format) {
            return;
        }
        if self.mipgen_shader.is_none() {
            self.mipgen_shader = Some(self.device.create_shader_module(
                wgpu::ShaderModuleDescriptor {
                    label: Some("kernel.mipgen.shader"),
                    source: wgpu::ShaderSource::Wgsl(MIPGEN_WGSL.into()),
                },
            ));
        }
        if self.mipgen_sampler.is_none() {
            self.mipgen_sampler = Some(self.device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("kernel.mipgen.sampler"),
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                mipmap_filter: wgpu::MipmapFilterMode::Linear,
                address_mode_u: wgpu::AddressMode::ClampToEdge,
                address_mode_v: wgpu::AddressMode::ClampToEdge,
                address_mode_w: wgpu::AddressMode::ClampToEdge,
                ..Default::default()
            }));
        }
        let Some(ref module) = self.mipgen_shader else {
            return;
        };
        #[cfg(not(target_arch = "wasm32"))]
        let pso_cache = self.pipeline_cache.as_ref().map(|c| c.cache());
        #[cfg(target_arch = "wasm32")]
        let pso_cache: Option<&wgpu::PipelineCache> = None;
        let pso = super::apple_autoreleasepool(|| {
            self.device
                .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("kernel.mipgen.pso"),
                    layout: None,
                    vertex: wgpu::VertexState {
                        module,
                        entry_point: Some("vs_main"),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        buffers: &[],
                    },
                    fragment: Some(wgpu::FragmentState {
                        module,
                        entry_point: Some("fs_main"),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        targets: &[Some(wgpu::ColorTargetState {
                            format,
                            blend: None,
                            write_mask: wgpu::ColorWrites::ALL,
                        })],
                    }),
                    primitive: wgpu::PrimitiveState::default(),
                    depth_stencil: None,
                    multisample: wgpu::MultisampleState::default(),
                    multiview_mask: None,
                    cache: pso_cache,
                })
        });
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.note_pipeline_compiled();
        }
        self.mipgen_pipelines.insert(format, pso);
    }
}
