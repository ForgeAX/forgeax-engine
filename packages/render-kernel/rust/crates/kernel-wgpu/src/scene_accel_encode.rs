//! GPU encode, compaction, and pose-retirement methods for `SceneAccelerationState`.
//!
//! Split out of `scene_accel.rs` to keep each source module concise while preserving
//! private field access on `SceneAccelerationState`.

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use super::{
    retire_accel_buffer, CompactionState, SceneAccelerationState, SkinnedPoseKey, WpoDeformKey,
    MAX_COMPACTION_PREPS_PER_FRAME, SCENE_RT_TRIANGLE_STRIDE_BYTES,
};
use crate::executor::executor_types::{NativeMaterial, NativeMesh, NativeShader, SlotVec};
use crate::rt_skinning::{
    can_admit_skinned_pose, should_retire_skinned_pose, CachedWpoBindGroup, SKINNED_VB_STRIDE_BYTES,
};

impl SceneAccelerationState {
    pub fn has_pending_skinning(&self) -> bool {
        !self.pending_skin_vertex_dispatches.is_empty()
            || !self.pending_skin_tri_dispatches.is_empty()
            || !self.pending_raw_tri_dispatches.is_empty()
            || !self.pending_wpo_vertex_dispatches.is_empty()
            || !self.pending_wpo_tri_dispatches.is_empty()
    }

    pub fn pending_wpo_shader_ids(&self) -> Vec<u32> {
        let mut out = Vec::new();
        for d in &self.pending_wpo_vertex_dispatches {
            if !out.contains(&d.shader_id) {
                out.push(d.shader_id);
            }
        }
        out
    }

    pub fn has_pending_gpu_build(&self) -> bool {
        self.tlas_pending_build
            || self.far_field_tlas_pending_build
            || !self.pending_blas_keys.is_empty()
            || !self.pending_skinned_blas_keys.is_empty()
            || !self.pending_wpo_blas_keys.is_empty()
    }

    /// Completes any ready non-blocking BLAS compactions on `queue`.
    pub(super) fn finalize_ready_compactions(&mut self, queue: &wgpu::Queue) {
        let mut compacted_any = false;
        for entry in self.blas_by_key.values_mut() {
            let ready = match &entry.compaction {
                CompactionState::Pending(flag) => {
                    flag.load(Ordering::Acquire) && entry.blas.ready_for_compaction()
                }
                _ => false,
            };
            if ready {
                let compacted = queue.compact_blas(&entry.blas);
                let prev = std::mem::replace(&mut entry.blas, compacted);
                #[cfg(feature = "rhi-debug")]
                {
                    entry.uncompacted_blas = Some(prev);
                }
                #[cfg(not(feature = "rhi-debug"))]
                drop(prev);
                entry.compaction = CompactionState::Compacted;
                self.compacted_blas_count = self.compacted_blas_count.saturating_add(1);
                self.blas_generation = self.blas_generation.wrapping_add(1);
                compacted_any = true;
            }
        }
        // Flush pending `copyAndCompactAccelerationStructure` work into its own command buffer
        // strictly before the frame's TLAS build references the compacted BLAS handles (Metal/Vulkan).
        if compacted_any {
            queue.submit([]);
        }
    }

    /// Prunes cached skinned poses and WPO entries that have exceeded `SKINNED_POSE_RETIRE_FRAMES`,
    /// or evicts oldest entries not seen in `self.frame_counter` until `needed_add_bytes` fits.
    pub(super) fn prune_skinned_poses(
        &mut self,
        only_expired: bool,
        needed_add_bytes: u64,
        deferred_buffers: &mut Option<&mut Vec<wgpu::Buffer>>,
    ) -> bool {
        let mut removed_any = false;
        if only_expired {
            let expired: Vec<SkinnedPoseKey> = self
                .skinned_poses
                .iter()
                .filter(|(_, e)| should_retire_skinned_pose(self.frame_counter, e.last_seen_frame))
                .map(|(&k, _)| k)
                .collect();
            for key in expired {
                if let Some(entry) = self.skinned_poses.remove(&key) {
                    let entry_bytes = entry.skinned_vb_bytes.saturating_add(
                        (entry.mesh_tri_count as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                    );
                    self.total_skinned_bytes =
                        self.total_skinned_bytes.saturating_sub(entry_bytes);
                    retire_accel_buffer(entry.skinned_vb, deferred_buffers);
                    removed_any = true;
                }
            }
            let expired_wpo: Vec<WpoDeformKey> = self
                .wpo_entries
                .iter()
                .filter(|(_, e)| should_retire_skinned_pose(self.frame_counter, e.last_seen_frame))
                .map(|(&k, _)| k)
                .collect();
            for key in expired_wpo {
                if let Some(entry) = self.wpo_entries.remove(&key) {
                    let entry_bytes = entry.deformed_vb_bytes.saturating_add(
                        (entry.mesh_tri_count as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                    );
                    self.total_skinned_bytes =
                        self.total_skinned_bytes.saturating_sub(entry_bytes);
                    retire_accel_buffer(entry.deformed_vb, deferred_buffers);
                    removed_any = true;
                }
            }
        } else {
            while !can_admit_skinned_pose(
                self.skinned_poses.len() + self.wpo_entries.len(),
                self.total_skinned_bytes,
                needed_add_bytes,
            ) {
                let oldest_skin = self
                    .skinned_poses
                    .iter()
                    .filter(|(_, e)| e.last_seen_frame < self.frame_counter)
                    .min_by_key(|(_, e)| e.last_seen_frame)
                    .map(|(&k, e)| (e.last_seen_frame, k));
                let oldest_wpo = self
                    .wpo_entries
                    .iter()
                    .filter(|(_, e)| e.last_seen_frame < self.frame_counter)
                    .min_by_key(|(_, e)| e.last_seen_frame)
                    .map(|(&k, e)| (e.last_seen_frame, k));
                match (oldest_skin, oldest_wpo) {
                    (Some((fs, ks)), Some((fw, _))) if fs <= fw => {
                        if let Some(entry) = self.skinned_poses.remove(&ks) {
                            let entry_bytes = entry.skinned_vb_bytes.saturating_add(
                                (entry.mesh_tri_count as u64)
                                    * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                            );
                            self.total_skinned_bytes =
                                self.total_skinned_bytes.saturating_sub(entry_bytes);
                            retire_accel_buffer(entry.skinned_vb, deferred_buffers);
                            removed_any = true;
                        }
                    }
                    (_, Some((_, kw))) => {
                        if let Some(entry) = self.wpo_entries.remove(&kw) {
                            let entry_bytes = entry.deformed_vb_bytes.saturating_add(
                                (entry.mesh_tri_count as u64)
                                    * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                            );
                            self.total_skinned_bytes =
                                self.total_skinned_bytes.saturating_sub(entry_bytes);
                            retire_accel_buffer(entry.deformed_vb, deferred_buffers);
                            removed_any = true;
                        }
                    }
                    (Some((_, ks)), None) => {
                        if let Some(entry) = self.skinned_poses.remove(&ks) {
                            let entry_bytes = entry.skinned_vb_bytes.saturating_add(
                                (entry.mesh_tri_count as u64)
                                    * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                            );
                            self.total_skinned_bytes =
                                self.total_skinned_bytes.saturating_sub(entry_bytes);
                            retire_accel_buffer(entry.skinned_vb, deferred_buffers);
                            removed_any = true;
                        }
                    }
                    (None, None) => break,
                }
            }
        }
        if removed_any {
            self.static_tri_table_generation = self.static_tri_table_generation.wrapping_add(1);
            self.blas_generation = self.blas_generation.wrapping_add(1);
        }
        removed_any
    }

    /// Encodes Pass 1 (`cs_rt_skin_vertices` & custom `cs_rt_wpo_deform`) and Pass 2
    /// (`cs_rt_skin_triangles` for packed skinned/WPO VBs and raw Morph/Cloth/dynamic CPU VBs)
    /// into `encoder` right before `encode_pending_builds` and the first RT pass.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn encode_pending_skinning(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        meshes: &SlotVec<NativeMesh>,
        buffers: &HashMap<u32, wgpu::Buffer>,
        materials: &SlotVec<NativeMaterial>,
        shaders: &HashMap<u32, NativeShader>,
        skin_joints_buf: Option<&wgpu::Buffer>,
        skin_joints_buf_ver: u64,
    ) {
        if !self.has_pending_skinning() {
            return;
        }
        let Some(ref pipes) = self.rt_skinning else {
            self.pending_skin_vertex_dispatches.clear();
            self.pending_skin_tri_dispatches.clear();
            self.pending_raw_tri_dispatches.clear();
            self.pending_wpo_vertex_dispatches.clear();
            self.pending_wpo_tri_dispatches.clear();
            return;
        };
        let Some(ref tri_buf) = self.triangle_buffer else {
            self.pending_skin_vertex_dispatches.clear();
            self.pending_skin_tri_dispatches.clear();
            self.pending_raw_tri_dispatches.clear();
            self.pending_wpo_vertex_dispatches.clear();
            self.pending_wpo_tri_dispatches.clear();
            return;
        };

        // Ensure cached bind groups are up to date before borrowing immutably inside compute passes.
        let vtx_params_ver = pipes.vertex_params_ver;
        let wpo_params_ver = pipes.wpo_params_ver;
        let tri_params_ver = pipes.tri_params_ver;
        let tri_buf_ver = self.triangle_buffer_version;

        if let Some(joints_buf) = skin_joints_buf {
            for d in &self.pending_skin_vertex_dispatches {
                let (Some(entry), Some(mesh)) = (
                    self.skinned_poses.get_mut(&d.pose_key),
                    meshes.get(&d.pose_key.mesh_id),
                ) else {
                    continue;
                };
                let src_vb = d
                    .ext_buf_id
                    .and_then(|bid| buffers.get(&bid))
                    .unwrap_or(&mesh.vb);
                let bg_valid = matches!(
                    entry.cached_vtx_bg,
                    Some((sv, mv, pv, eb, eg, _))
                        if sv == skin_joints_buf_ver
                            && mv == mesh.version
                            && pv == vtx_params_ver
                            && eb == d.ext_buf_id
                            && (eb.is_none() || eg == d.ext_vb_gen)
                );
                if !bg_valid {
                    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                        label: Some("kernel.rt-skin.vertices.bg"),
                        layout: &pipes.bgl_vertices,
                        entries: &[
                            wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                    buffer: &pipes.vertex_params_buf,
                                    offset: 0,
                                    size: std::num::NonZeroU64::new(128),
                                }),
                            },
                            wgpu::BindGroupEntry {
                                binding: 1,
                                resource: src_vb.as_entire_binding(),
                            },
                            wgpu::BindGroupEntry {
                                binding: 2,
                                resource: joints_buf.as_entire_binding(),
                            },
                            wgpu::BindGroupEntry {
                                binding: 3,
                                resource: entry.skinned_vb.as_entire_binding(),
                            },
                        ],
                    });
                    entry.cached_vtx_bg = Some((
                        skin_joints_buf_ver,
                        mesh.version,
                        vtx_params_ver,
                        d.ext_buf_id,
                        d.ext_vb_gen,
                        bg,
                    ));
                }
            }
        }

        for d in &self.pending_wpo_vertex_dispatches {
            let (Some(entry), Some(mesh), Some(mat)) = (
                self.wpo_entries.get_mut(&d.wpo_key),
                meshes.get(&d.wpo_key.mesh_id),
                materials.get(&d.wpo_key.material_id),
            ) else {
                continue;
            };
            let Some(shader_entry) = shaders
                .get(&(d.shader_id & 0x000F_FFFF))
                .or_else(|| shaders.get(&d.shader_id))
            else {
                continue;
            };
            let Some(pso) = shader_entry.compute_pipeline.as_ref() else {
                continue;
            };
            let shader_rev = shader_entry.revision;
            let src_vb = d
                .ext_buf_id
                .and_then(|bid| buffers.get(&bid))
                .unwrap_or(&mesh.vb);
            let bg_valid = entry.cached_wpo_bg.as_ref().is_some_and(|c| {
                c.mesh_version == mesh.version
                    && c.mat_param_gen == mat.param_generation
                    && c.wpo_params_ver == wpo_params_ver
                    && c.param_slot_index == d.param_slot_index
                    && c.ext_buf_id == d.ext_buf_id
                    && (c.ext_buf_id.is_none() || c.ext_vb_gen == d.ext_vb_gen)
                    && c.shader_id == d.shader_id
                    && c.shader_revision == shader_rev
            });
            if !bg_valid {
                let bgl = pso.get_bind_group_layout(0);
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("kernel.rt-wpo.vertices.bg"),
                    layout: &bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &pipes.wpo_params_buf,
                                offset: u64::from(d.param_slot_index)
                                    .saturating_mul(pipes.param_stride_bytes),
                                size: std::num::NonZeroU64::new(64),
                            }),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: src_vb.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: entry.deformed_vb.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: mat.uniform_buffer.as_entire_binding(),
                        },
                    ],
                });
                entry.cached_wpo_bg = Some(CachedWpoBindGroup {
                    mesh_version: mesh.version,
                    mat_param_gen: mat.param_generation,
                    wpo_params_ver,
                    param_slot_index: d.param_slot_index,
                    ext_buf_id: d.ext_buf_id,
                    ext_vb_gen: d.ext_vb_gen,
                    shader_id: d.shader_id,
                    shader_revision: shader_rev,
                    bg,
                });
            }
        }

        for d in &self.pending_skin_tri_dispatches {
            let (Some(entry), Some(mesh)) = (
                self.skinned_poses.get_mut(&d.pose_key),
                meshes.get(&d.pose_key.mesh_id),
            ) else {
                continue;
            };
            let bg_valid = matches!(
                entry.cached_tri_bg,
                Some((tv, mv, pv, _)) if tv == tri_buf_ver && mv == mesh.version && pv == tri_params_ver
            );
            if !bg_valid {
                let ib_ref = mesh.ib.as_ref().unwrap_or(&pipes.dummy_ib);
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("kernel.rt-skin.triangles.bg"),
                    layout: &pipes.bgl_triangles,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &pipes.tri_params_buf,
                                offset: 0,
                                size: std::num::NonZeroU64::new(64),
                            }),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: entry.skinned_vb.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: ib_ref.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: tri_buf.as_entire_binding(),
                        },
                    ],
                });
                entry.cached_tri_bg = Some((tri_buf_ver, mesh.version, tri_params_ver, bg));
            }
        }

        for d in &self.pending_wpo_tri_dispatches {
            let (Some(entry), Some(mesh)) = (
                self.wpo_entries.get_mut(&d.wpo_key),
                meshes.get(&d.wpo_key.mesh_id),
            ) else {
                continue;
            };
            let bg_valid = matches!(
                entry.cached_tri_bg,
                Some((tv, mv, pv, _)) if tv == tri_buf_ver && mv == mesh.version && pv == tri_params_ver
            );
            if !bg_valid {
                let ib_ref = mesh.ib.as_ref().unwrap_or(&pipes.dummy_ib);
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("kernel.rt-wpo.triangles.bg"),
                    layout: &pipes.bgl_triangles,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &pipes.tri_params_buf,
                                offset: 0,
                                size: std::num::NonZeroU64::new(64),
                            }),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: entry.deformed_vb.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: ib_ref.as_entire_binding(),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: tri_buf.as_entire_binding(),
                        },
                    ],
                });
                entry.cached_tri_bg = Some((tri_buf_ver, mesh.version, tri_params_ver, bg));
            }
        }

        let mut raw_tri_bgs: Vec<(wgpu::BindGroup, u32, u32)> =
            Vec::with_capacity(self.pending_raw_tri_dispatches.len());
        for d in &self.pending_raw_tri_dispatches {
            let Some(mesh) = meshes.get(&d.mesh_id) else {
                continue;
            };
            let src_vb = d
                .ext_buf_id
                .and_then(|bid| buffers.get(&bid))
                .unwrap_or(&mesh.vb);
            let ib_ref = mesh.ib.as_ref().unwrap_or(&pipes.dummy_ib);
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("kernel.rt-raw.triangles.bg"),
                layout: &pipes.bgl_triangles,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &pipes.tri_params_buf,
                            offset: 0,
                            size: std::num::NonZeroU64::new(64),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: src_vb.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: ib_ref.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: tri_buf.as_entire_binding(),
                    },
                ],
            });
            raw_tri_bgs.push((bg, d.param_slot_index, d.workgroups));
        }

        let stride = pipes.param_stride_bytes as u32;
        if !self.pending_skin_vertex_dispatches.is_empty() && skin_joints_buf.is_some() {
            let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("kernel.rt-skin.vertices"),
                timestamp_writes: None,
            });
            cpass.set_pipeline(&pipes.pipeline_vertices);
            for d in &self.pending_skin_vertex_dispatches {
                if let Some(entry) = self.skinned_poses.get(&d.pose_key) {
                    if let Some((_, _, _, _, _, ref bg)) = entry.cached_vtx_bg {
                        let dyn_off = d.param_slot_index.saturating_mul(stride);
                        cpass.set_bind_group(0, bg, &[dyn_off]);
                        cpass.dispatch_workgroups(d.workgroups, 1, 1);
                    }
                }
            }
        }

        if !self.pending_wpo_vertex_dispatches.is_empty() {
            let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("kernel.rt-wpo.vertices"),
                timestamp_writes: None,
            });
            for d in &self.pending_wpo_vertex_dispatches {
                let Some(pso) = shaders
                    .get(&(d.shader_id & 0x000F_FFFF))
                    .or_else(|| shaders.get(&d.shader_id))
                    .and_then(|s| s.compute_pipeline.as_ref())
                else {
                    continue;
                };
                if let Some(entry) = self.wpo_entries.get(&d.wpo_key) {
                    if let Some(ref cached) = entry.cached_wpo_bg {
                        cpass.set_pipeline(pso);
                        cpass.set_bind_group(0, &cached.bg, &[]);
                        cpass.dispatch_workgroups(d.workgroups, 1, 1);
                    }
                }
            }
        }

        if !self.pending_skin_tri_dispatches.is_empty()
            || !self.pending_wpo_tri_dispatches.is_empty()
            || !raw_tri_bgs.is_empty()
        {
            let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("kernel.rt-skin.triangles"),
                timestamp_writes: None,
            });
            cpass.set_pipeline(&pipes.pipeline_triangles);
            for d in &self.pending_skin_tri_dispatches {
                if let Some(entry) = self.skinned_poses.get(&d.pose_key) {
                    if let Some((_, _, _, ref bg)) = entry.cached_tri_bg {
                        let dyn_off = d.param_slot_index.saturating_mul(stride);
                        cpass.set_bind_group(0, bg, &[dyn_off]);
                        cpass.dispatch_workgroups(d.workgroups, 1, 1);
                    }
                }
            }
            for d in &self.pending_wpo_tri_dispatches {
                if let Some(entry) = self.wpo_entries.get(&d.wpo_key) {
                    if let Some((_, _, _, ref bg)) = entry.cached_tri_bg {
                        let dyn_off = d.param_slot_index.saturating_mul(stride);
                        cpass.set_bind_group(0, bg, &[dyn_off]);
                        cpass.dispatch_workgroups(d.workgroups, 1, 1);
                    }
                }
            }
            for (bg, param_slot_index, workgroups) in &raw_tri_bgs {
                let dyn_off = param_slot_index.saturating_mul(stride);
                cpass.set_bind_group(0, bg, &[dyn_off]);
                cpass.dispatch_workgroups(*workgroups, 1, 1);
            }
        }

        self.pending_skin_vertex_dispatches.clear();
        self.pending_skin_tri_dispatches.clear();
        self.pending_raw_tri_dispatches.clear();
        self.pending_wpo_vertex_dispatches.clear();
        self.pending_wpo_tri_dispatches.clear();
    }

    /// Encodes all pending static BLAS, dynamic Morph/Cloth/CPU-VB BLAS, dynamic skinned BLAS,
    /// dynamic WPO BLAS, and TLAS builds/refits into `encoder` right before the first RT pass.
    pub(crate) fn encode_pending_builds(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        meshes: &SlotVec<NativeMesh>,
        buffers: &HashMap<u32, wgpu::Buffer>,
    ) {
        if !self.has_pending_gpu_build() {
            return;
        }
        let mut blas_entries: Vec<wgpu::BlasBuildEntry<'_>> = Vec::with_capacity(
            self.pending_blas_keys.len()
                + self.pending_skinned_blas_keys.len()
                + self.pending_wpo_blas_keys.len(),
        );
        for &blas_key in &self.pending_blas_keys {
            let (Some(cached), Some(mesh)) = (
                self.blas_by_key.get(&blas_key),
                meshes.get(&blas_key.mesh_id),
            ) else {
                continue;
            };
            let ext_vb = cached.ext_buf_id.and_then(|bid| buffers.get(&bid));
            let active_vb = ext_vb.unwrap_or(&mesh.vb);
            let pos_offset = if ext_vb.is_some() { 0 } else { mesh.vertex_pos_offset };
            let geom = wgpu::BlasTriangleGeometry {
                size: &cached.size_desc,
                vertex_buffer: active_vb,
                first_vertex: cached.first_vertex.saturating_add(if cached.vertex_stride > 0 {
                    (pos_offset / cached.vertex_stride) as u32
                } else {
                    0
                }),
                vertex_stride: cached.vertex_stride,
                index_buffer: if cached.index_count > 0 {
                    mesh.ib.as_ref()
                } else {
                    None
                },
                first_index: if cached.index_count > 0 {
                    Some(cached.first_index)
                } else {
                    None
                },
                transform_buffer: None,
                transform_buffer_offset: None,
            };
            blas_entries.push(wgpu::BlasBuildEntry {
                blas: &cached.blas,
                geometry: wgpu::BlasGeometries::TriangleGeometries(vec![geom]),
            });
        }
        for &sub_key in &self.pending_skinned_blas_keys {
            let (Some(pose), Some(mesh)) = (
                self.skinned_poses.get(&sub_key.pose_key),
                meshes.get(&sub_key.pose_key.mesh_id),
            ) else {
                continue;
            };
            let Some(sub) = pose
                .submesh_blases
                .get(&(sub_key.submesh_index, sub_key.is_masked))
            else {
                continue;
            };
            let geom = wgpu::BlasTriangleGeometry {
                size: &sub.size_desc,
                vertex_buffer: &pose.skinned_vb,
                first_vertex: sub.first_vertex,
                vertex_stride: SKINNED_VB_STRIDE_BYTES,
                index_buffer: if sub.index_count > 0 {
                    mesh.ib.as_ref()
                } else {
                    None
                },
                first_index: if sub.index_count > 0 {
                    Some(sub.first_index)
                } else {
                    None
                },
                transform_buffer: None,
                transform_buffer_offset: None,
            };
            blas_entries.push(wgpu::BlasBuildEntry {
                blas: &sub.blas,
                geometry: wgpu::BlasGeometries::TriangleGeometries(vec![geom]),
            });
        }
        for &sub_key in &self.pending_wpo_blas_keys {
            let (Some(wpo), Some(mesh)) = (
                self.wpo_entries.get(&sub_key.wpo_key),
                meshes.get(&sub_key.wpo_key.mesh_id),
            ) else {
                continue;
            };
            let Some(sub) = wpo
                .submesh_blases
                .get(&(sub_key.submesh_index, sub_key.is_masked))
            else {
                continue;
            };
            let geom = wgpu::BlasTriangleGeometry {
                size: &sub.size_desc,
                vertex_buffer: &wpo.deformed_vb,
                first_vertex: sub.first_vertex,
                vertex_stride: SKINNED_VB_STRIDE_BYTES,
                index_buffer: if sub.index_count > 0 {
                    mesh.ib.as_ref()
                } else {
                    None
                },
                first_index: if sub.index_count > 0 {
                    Some(sub.first_index)
                } else {
                    None
                },
                transform_buffer: None,
                transform_buffer_offset: None,
            };
            blas_entries.push(wgpu::BlasBuildEntry {
                blas: &sub.blas,
                geometry: wgpu::BlasGeometries::TriangleGeometries(vec![geom]),
            });
        }
        let mut tlases: Vec<&wgpu::Tlas> = Vec::with_capacity(2);
        if self.tlas_pending_build {
            if let Some(t) = self.tlas.as_ref() {
                tlases.push(t);
            }
        }
        if self.far_field_tlas_pending_build {
            if let Some(t) = self.far_field_tlas.as_ref() {
                tlases.push(t);
            }
        }
        if !blas_entries.is_empty() || !tlases.is_empty() {
            encoder.build_acceleration_structures(blas_entries.iter(), tlases.into_iter());
        }
        self.far_field_tlas_pending_build = false;
        for &blas_key in &self.pending_blas_keys {
            if let Some(cached) = self.blas_by_key.get_mut(&blas_key) {
                cached.built = true;
            }
        }
        for &sub_key in &self.pending_skinned_blas_keys {
            if let Some(pose) = self.skinned_poses.get_mut(&sub_key.pose_key) {
                if let Some(sub) = pose
                    .submesh_blases
                    .get_mut(&(sub_key.submesh_index, sub_key.is_masked))
                {
                    sub.built = true;
                }
            }
        }
        for &sub_key in &self.pending_wpo_blas_keys {
            if let Some(wpo) = self.wpo_entries.get_mut(&sub_key.wpo_key) {
                if let Some(sub) = wpo
                    .submesh_blases
                    .get_mut(&(sub_key.submesh_index, sub_key.is_masked))
                {
                    sub.built = true;
                }
            }
        }
        self.pending_blas_keys.clear();
        self.pending_skinned_blas_keys.clear();
        self.pending_wpo_blas_keys.clear();
        self.tlas_pending_build = false;
    }

    /// Advances `prev_world` motion history and kicks off bounded non-blocking BLAS compaction
    /// preparations AFTER the frame's command buffer has been submitted to the GPU queue.
    pub fn mark_frame_submitted(&mut self) {
        if self.has_staged_submit {
            self.prev_worlds_by_member.clear();
            for &(key, world) in &self.staged_worlds_by_member {
                self.prev_worlds_by_member.insert(key, world);
            }
            self.has_staged_submit = false;
        }
        let mut preps_started = 0usize;
        for entry in self.blas_by_key.values_mut() {
            if preps_started >= MAX_COMPACTION_PREPS_PER_FRAME {
                break;
            }
            if entry.built && matches!(entry.compaction, CompactionState::Idle) {
                let flag = Arc::new(AtomicBool::new(false));
                let flag_cb = Arc::clone(&flag);
                entry.blas.prepare_compaction_async(move |res| {
                    if res.is_ok() {
                        flag_cb.store(true, Ordering::Release);
                    }
                });
                entry.compaction = CompactionState::Pending(flag);
                preps_started += 1;
            }
        }
    }
}
