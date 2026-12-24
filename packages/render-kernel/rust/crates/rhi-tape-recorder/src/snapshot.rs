//! Two-phase GPU buffer and texture state snapshotter (`on_frame_begin` + `on_frame_end`).
//! Runs exclusively while `in_internal_snapshot == true` so staging buffer allocations,
//! copies, depth-blit passes, and `queue.submit` calls are 100% invisible to `RhiTapeTraceSink`.
//!
//! Phase 1 (`capture_pre_frame_snapshots`, at `Armed -> Recording`):
//!   Snapshots ONLY potentially GPU-writable / small mutable pre-capture resources
//!   (Smallest-First priority so temporal history textures & metadata buffers are never
//!   starved by giant atlases or static PBR assets). Static read-only textures and large
//!   non-storage vertex/index buffers are deferred with zero pre-frame cost.
//!
//! Phase 3 (`capture_post_frame_snapshots`, at `on_frame_end` after WBR pruning):
//!   Reads back ONLY the actually-referenced, non-WBR, post-frame-safe resources (static PBR
//!   textures, static geometry buffers, and any unwritten persistent atlases skipped in Phase 1)
//!   using the budget remaining after pruning unreferenced and write-before-read Phase-1 seeds.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc;

use wgpu::wgt;

use crate::codec::BlobPool;
use crate::resource_table::{
    BufferMeta, EntryId, ResourceNamespace, ResourceTable, SnapshotSeed, TextureMeta,
};
use crate::texel_layout::{compute_texture_layout, is_snapshottable_texture, TextureLayout};

/// Maximum staging bytes queued in a single internal readback batch (32 MiB).
const SNAPSHOT_BATCH_LIMIT_BYTES: u64 = 32 * 1024 * 1024;

/// Small `COPY_DST` buffers (e.g. uniform buffers) are snapshotted in Phase 1 so even
/// rare multi-submit `read -> writeBuffer -> read` patterns preserve exact pre-frame bytes;
/// full-overwrite `writeBuffer` before read is still pruned in Phase 3.
const SMALL_COPY_DST_BUFFER_THRESHOLD: u64 = 256 * 1024;

const DEPTH_BLIT_WGSL: &str = r#"
@group(0) @binding(0)
var depth_src: texture_depth_2d_array;

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    let x = f32((vi << 1u) & 2u);
    let y = f32(vi & 2u);
    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) f32 {
    let coord = vec2<i32>(i32(pos.x), i32(pos.y));
    return textureLoad(depth_src, coord, 0, 0);
}
"#;

#[inline]
pub fn is_pre_frame_mutable_buffer(meta: BufferMeta) -> bool {
    meta.usage
        .intersects(wgt::BufferUsages::STORAGE | wgt::BufferUsages::QUERY_RESOLVE)
        || (meta.usage.contains(wgt::BufferUsages::COPY_DST)
            && meta.size <= SMALL_COPY_DST_BUFFER_THRESHOLD)
}

#[inline]
pub fn is_pre_frame_mutable_texture(meta: TextureMeta) -> bool {
    meta.usage
        .intersects(wgt::TextureUsages::RENDER_ATTACHMENT | wgt::TextureUsages::STORAGE_BINDING)
}

struct DepthBlitHelper {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
}

impl DepthBlitHelper {
    fn new(device: &wgpu::Device) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("rhi-tape-recorder.depth-blit.wgsl"),
            source: wgpu::ShaderSource::Wgsl(DEPTH_BLIT_WGSL.into()),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("rhi-tape-recorder.depth-blit.bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Depth,
                    view_dimension: wgpu::TextureViewDimension::D2Array,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("rhi-tape-recorder.depth-blit.pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("rhi-tape-recorder.depth-blit.pipe"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::R32Float,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        Self { bgl, pipeline }
    }
}

enum SnapshotCandidate {
    Buffer {
        tier: u8,
        entry_id: EntryId,
        raw_bytes: u64,
        buffer: wgpu::Buffer,
    },
    Texture {
        tier: u8,
        entry_id: EntryId,
        raw_bytes: u64,
        meta: TextureMeta,
        layout: TextureLayout,
        direct_copy: bool,
        texture: wgpu::Texture,
    },
}

impl SnapshotCandidate {
    #[inline]
    fn sort_key(&self) -> (u8, u64, EntryId) {
        match self {
            Self::Buffer {
                tier,
                entry_id,
                raw_bytes,
                ..
            }
            | Self::Texture {
                tier,
                entry_id,
                raw_bytes,
                ..
            } => (*tier, *raw_bytes, *entry_id),
        }
    }
}

/// Phase-1 priority tier for textures:
/// - Tier 0: `STORAGE_BINDING` textures (history, Radiance Cache, Surface Cache lighting atlases)
///   and single-mip `RENDER_ATTACHMENT` targets (history, Surface Cache GBuffer atlases).
/// - Tier 1: multi-mip non-storage `RENDER_ATTACHMENT` textures (static PBR textures that carry
///   `RENDER_ATTACHMENT` for load-time mip generation / `copyExternalImageToTexture`).
#[inline]
fn pre_frame_texture_tier(meta: TextureMeta) -> u8 {
    if !meta.usage.contains(wgt::TextureUsages::STORAGE_BINDING) && meta.mip_level_count > 1 {
        1
    } else {
        0
    }
}

enum PendingCopyJob {
    Buffer {
        entry_id: EntryId,
        exact_size: usize,
        staging: wgpu::Buffer,
    },
    Texture {
        entry_id: EntryId,
        layout: TextureLayout,
        staging_offsets: Vec<u64>,
        staging: wgpu::Buffer,
        _temp_textures: Vec<wgpu::Texture>,
    },
}

fn flush_copy_batch(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    encoder: wgpu::CommandEncoder,
    jobs: Vec<PendingCopyJob>,
    blob_pool: &mut BlobPool,
    out: &mut HashMap<EntryId, SnapshotSeed>,
) {
    if jobs.is_empty() {
        return;
    }
    queue.submit([encoder.finish()]);

    let (tx, rx) = mpsc::channel();
    for job in &jobs {
        let staging = match job {
            PendingCopyJob::Buffer { staging, .. } => staging,
            PendingCopyJob::Texture { staging, .. } => staging,
        };
        let sender = tx.clone();
        staging
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |res| {
                let _ = sender.send(res);
            });
    }
    drop(tx);

    let _ = device.poll(wgpu::PollType::wait_indefinitely());

    let mut all_mapped_ok = true;
    for _ in 0..jobs.len() {
        match rx.recv() {
            Ok(Ok(())) => {}
            _ => {
                all_mapped_ok = false;
            }
        }
    }

    for job in jobs {
        match job {
            PendingCopyJob::Buffer {
                entry_id,
                exact_size,
                staging,
            } => {
                if !all_mapped_ok {
                    out.insert(entry_id, SnapshotSeed::Omitted);
                    continue;
                }
                let Ok(mapped) = staging.slice(..).get_mapped_range() else {
                    out.insert(entry_id, SnapshotSeed::Omitted);
                    continue;
                };
                let bytes = mapped[..exact_size].to_vec();
                drop(mapped);
                staging.unmap();
                let hash = blob_pool.insert(bytes);
                out.insert(
                    entry_id,
                    SnapshotSeed::Data {
                        hash,
                        byte_length: exact_size,
                    },
                );
            }
            PendingCopyJob::Texture {
                entry_id,
                layout,
                staging_offsets,
                staging,
                _temp_textures,
            } => {
                if !all_mapped_ok {
                    out.insert(entry_id, SnapshotSeed::Omitted);
                    continue;
                }
                let Ok(mapped) = staging.slice(..).get_mapped_range() else {
                    out.insert(entry_id, SnapshotSeed::Omitted);
                    continue;
                };
                let mut tight = vec![0u8; layout.total_bytes];
                for (slice_idx, slice) in layout.slices.iter().enumerate() {
                    let src_base = staging_offsets[slice_idx] as usize;
                    let dst_base = slice.byte_offset;
                    let tight_row = slice.tight_bytes_per_row as usize;
                    let padded_row = slice.padded_bytes_per_row as usize;
                    if tight_row == padded_row {
                        tight[dst_base..dst_base + slice.byte_length]
                            .copy_from_slice(&mapped[src_base..src_base + slice.byte_length]);
                    } else {
                        for row in 0..(slice.blocks_y as usize) {
                            let s_start = src_base + row * padded_row;
                            let d_start = dst_base + row * tight_row;
                            tight[d_start..d_start + tight_row]
                                .copy_from_slice(&mapped[s_start..s_start + tight_row]);
                        }
                    }
                }
                drop(mapped);
                staging.unmap();
                let hash = blob_pool.insert(tight);
                out.insert(
                    entry_id,
                    SnapshotSeed::Data {
                        hash,
                        byte_length: layout.total_bytes,
                    },
                );
            }
        }
    }
}

fn classify_buffer_candidate(
    tier: u8,
    entry_id: EntryId,
    meta: BufferMeta,
    buffer: wgpu::Buffer,
    max_resource_bytes: u64,
    out: &mut HashMap<EntryId, SnapshotSeed>,
    candidates: &mut Vec<SnapshotCandidate>,
) {
    if meta.size == 0 {
        out.insert(entry_id, SnapshotSeed::Empty);
        return;
    }
    let is_mappable = meta
        .usage
        .intersects(wgt::BufferUsages::MAP_READ | wgt::BufferUsages::MAP_WRITE);
    let can_copy = !is_mappable && meta.usage.contains(wgt::BufferUsages::COPY_SRC);
    if !can_copy || meta.size > max_resource_bytes {
        out.insert(entry_id, SnapshotSeed::Omitted);
        return;
    }
    candidates.push(SnapshotCandidate::Buffer {
        tier,
        entry_id,
        raw_bytes: meta.size,
        buffer,
    });
}

fn classify_texture_candidate(
    tier: u8,
    entry_id: EntryId,
    meta: TextureMeta,
    texture: wgpu::Texture,
    max_resource_bytes: u64,
    out: &mut HashMap<EntryId, SnapshotSeed>,
    candidates: &mut Vec<SnapshotCandidate>,
) {
    if meta.is_swapchain {
        out.insert(entry_id, SnapshotSeed::Written);
        return;
    }
    if !is_snapshottable_texture(
        meta.format,
        meta.dimension,
        meta.width,
        meta.height,
        meta.depth_or_array_layers,
        meta.mip_level_count,
        meta.sample_count,
    ) {
        out.insert(entry_id, SnapshotSeed::Omitted);
        return;
    }
    let Some(layout) = compute_texture_layout(
        meta.format,
        meta.width,
        meta.height,
        meta.depth_or_array_layers,
        meta.mip_level_count,
    ) else {
        out.insert(entry_id, SnapshotSeed::Omitted);
        return;
    };

    let raw_bytes_u64 = layout.total_bytes as u64;
    let direct_copy = meta.usage.contains(wgt::TextureUsages::COPY_SRC);
    let depth_blit_eligible = !direct_copy
        && meta.format == wgt::TextureFormat::Depth32Float
        && meta.dimension == wgt::TextureDimension::D2
        && meta.usage.contains(wgt::TextureUsages::TEXTURE_BINDING);

    if (!direct_copy && !depth_blit_eligible) || raw_bytes_u64 > max_resource_bytes {
        out.insert(entry_id, SnapshotSeed::Omitted);
        return;
    }

    candidates.push(SnapshotCandidate::Texture {
        tier,
        entry_id,
        raw_bytes: raw_bytes_u64,
        meta,
        layout,
        direct_copy,
        texture,
    });
}

#[allow(clippy::too_many_arguments)]
fn maybe_flush_batch(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    encoder: &mut wgpu::CommandEncoder,
    jobs: &mut Vec<PendingCopyJob>,
    batch_bytes: &mut u64,
    incoming_bytes: u64,
    blob_pool: &mut BlobPool,
    out: &mut HashMap<EntryId, SnapshotSeed>,
) {
    if *batch_bytes > 0 && batch_bytes.saturating_add(incoming_bytes) > SNAPSHOT_BATCH_LIMIT_BYTES {
        let prev_enc = std::mem::replace(
            encoder,
            device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("rhi-tape-recorder.snapshot.encoder"),
            }),
        );
        flush_copy_batch(
            device,
            queue,
            prev_enc,
            std::mem::take(jobs),
            blob_pool,
            out,
        );
        *batch_bytes = 0;
    }
}

fn execute_snapshot_candidates(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    mut candidates: Vec<SnapshotCandidate>,
    byte_budget: u64,
    blob_pool: &mut BlobPool,
    out: &mut HashMap<EntryId, SnapshotSeed>,
) {
    if candidates.is_empty() {
        return;
    }

    // Smallest-First priority across buffers and textures together: guarantees small critical
    // resources (temporal history textures, counters, uniform/metadata buffers) are never starved
    // by multi-tens/hundreds-of-MiB atlases or static textures.
    candidates.sort_by_key(SnapshotCandidate::sort_key);

    let _ = device.poll(wgpu::PollType::wait_indefinitely());

    let mut budget_used: u64 = 0;
    let mut batch_bytes: u64 = 0;
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("rhi-tape-recorder.snapshot.encoder"),
    });
    let mut jobs: Vec<PendingCopyJob> = Vec::new();
    let mut depth_blit: Option<DepthBlitHelper> = None;

    for candidate in candidates {
        match candidate {
            SnapshotCandidate::Buffer {
                tier: _,
                entry_id,
                raw_bytes,
                buffer,
            } => {
                if budget_used.saturating_add(raw_bytes) > byte_budget {
                    out.insert(entry_id, SnapshotSeed::Omitted);
                    continue;
                }
                let aligned_size = (raw_bytes + 3) & !3;
                maybe_flush_batch(
                    device,
                    queue,
                    &mut encoder,
                    &mut jobs,
                    &mut batch_bytes,
                    aligned_size,
                    blob_pool,
                    out,
                );

                let staging = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("rhi-tape-recorder.snapshot.buf-staging"),
                    size: aligned_size,
                    usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                encoder.copy_buffer_to_buffer(&buffer, 0, &staging, 0, aligned_size);
                budget_used += raw_bytes;
                batch_bytes += aligned_size;
                jobs.push(PendingCopyJob::Buffer {
                    entry_id,
                    exact_size: raw_bytes as usize,
                    staging,
                });
            }
            SnapshotCandidate::Texture {
                tier: _,
                entry_id,
                raw_bytes,
                meta,
                layout,
                direct_copy,
                texture,
            } => {
                if budget_used.saturating_add(raw_bytes) > byte_budget {
                    out.insert(entry_id, SnapshotSeed::Omitted);
                    continue;
                }

                // Compute total 256B-row-padded staging buffer size across all `(layer, mip)` slices.
                let mut staging_offsets = Vec::with_capacity(layout.slices.len());
                let mut staging_total: u64 = 0;
                for slice in &layout.slices {
                    staging_total = (staging_total + 3) & !3;
                    staging_offsets.push(staging_total);
                    staging_total += (slice.padded_bytes_per_row as u64) * (slice.blocks_y as u64);
                }
                staging_total = (staging_total + 3).max(4) & !3;
                maybe_flush_batch(
                    device,
                    queue,
                    &mut encoder,
                    &mut jobs,
                    &mut batch_bytes,
                    staging_total,
                    blob_pool,
                    out,
                );

                let staging = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("rhi-tape-recorder.snapshot.tex-staging"),
                    size: staging_total,
                    usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                let mut temp_textures = Vec::new();

                if direct_copy {
                    let aspect = if meta.format == wgt::TextureFormat::Depth32Float {
                        wgpu::TextureAspect::DepthOnly
                    } else {
                        wgpu::TextureAspect::All
                    };
                    for (slice_idx, slice) in layout.slices.iter().enumerate() {
                        let copy_w = if meta.format.is_compressed() {
                            slice.blocks_x * layout.block_width
                        } else {
                            slice.width
                        };
                        let copy_h = if meta.format.is_compressed() {
                            slice.blocks_y * layout.block_height
                        } else {
                            slice.height
                        };
                        encoder.copy_texture_to_buffer(
                            wgpu::TexelCopyTextureInfo {
                                texture: &texture,
                                mip_level: slice.mip,
                                origin: wgpu::Origin3d {
                                    x: 0,
                                    y: 0,
                                    z: slice.layer,
                                },
                                aspect,
                            },
                            wgpu::TexelCopyBufferInfo {
                                buffer: &staging,
                                layout: wgpu::TexelCopyBufferLayout {
                                    offset: staging_offsets[slice_idx],
                                    bytes_per_row: Some(slice.padded_bytes_per_row),
                                    rows_per_image: Some(slice.blocks_y),
                                },
                            },
                            wgpu::Extent3d {
                                width: copy_w,
                                height: copy_h,
                                depth_or_array_layers: 1,
                            },
                        );
                    }
                } else {
                    let helper = depth_blit.get_or_insert_with(|| DepthBlitHelper::new(device));
                    for (slice_idx, slice) in layout.slices.iter().enumerate() {
                        let src_view = texture.create_view(&wgpu::TextureViewDescriptor {
                            label: Some("rhi-tape-recorder.depth-blit.src-view"),
                            format: Some(wgpu::TextureFormat::Depth32Float),
                            dimension: Some(wgpu::TextureViewDimension::D2Array),
                            usage: Some(wgpu::TextureUsages::TEXTURE_BINDING),
                            aspect: wgpu::TextureAspect::DepthOnly,
                            base_mip_level: slice.mip,
                            mip_level_count: Some(1),
                            base_array_layer: slice.layer,
                            array_layer_count: Some(1),
                        });
                        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                            label: Some("rhi-tape-recorder.depth-blit.bg"),
                            layout: &helper.bgl,
                            entries: &[wgpu::BindGroupEntry {
                                binding: 0,
                                resource: wgpu::BindingResource::TextureView(&src_view),
                            }],
                        });
                        let tmp = device.create_texture(&wgpu::TextureDescriptor {
                            label: Some("rhi-tape-recorder.depth-blit.dst"),
                            size: wgpu::Extent3d {
                                width: slice.width,
                                height: slice.height,
                                depth_or_array_layers: 1,
                            },
                            mip_level_count: 1,
                            sample_count: 1,
                            dimension: wgpu::TextureDimension::D2,
                            format: wgpu::TextureFormat::R32Float,
                            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                                | wgpu::TextureUsages::COPY_SRC,
                            view_formats: &[],
                        });
                        let dst_view = tmp.create_view(&wgpu::TextureViewDescriptor::default());
                        {
                            let mut rpass =
                                encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                                    label: Some("rhi-tape-recorder.depth-blit.pass"),
                                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                                        view: &dst_view,
                                        depth_slice: None,
                                        resolve_target: None,
                                        ops: wgpu::Operations {
                                            load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                                            store: wgpu::StoreOp::Store,
                                        },
                                    })],
                                    depth_stencil_attachment: None,
                                    timestamp_writes: None,
                                    occlusion_query_set: None,
                                    multiview_mask: None,
                                });
                            rpass.set_pipeline(&helper.pipeline);
                            rpass.set_bind_group(0, &bg, &[]);
                            rpass.draw(0..3, 0..1);
                        }
                        encoder.copy_texture_to_buffer(
                            wgpu::TexelCopyTextureInfo {
                                texture: &tmp,
                                mip_level: 0,
                                origin: wgpu::Origin3d::ZERO,
                                aspect: wgpu::TextureAspect::All,
                            },
                            wgpu::TexelCopyBufferInfo {
                                buffer: &staging,
                                layout: wgpu::TexelCopyBufferLayout {
                                    offset: staging_offsets[slice_idx],
                                    bytes_per_row: Some(slice.padded_bytes_per_row),
                                    rows_per_image: Some(slice.blocks_y),
                                },
                            },
                            wgpu::Extent3d {
                                width: slice.width,
                                height: slice.height,
                                depth_or_array_layers: 1,
                            },
                        );
                        temp_textures.push(tmp);
                    }
                }

                budget_used += raw_bytes;
                batch_bytes += staging_total;
                jobs.push(PendingCopyJob::Texture {
                    entry_id,
                    layout,
                    staging_offsets,
                    staging,
                    _temp_textures: temp_textures,
                });
            }
        }
    }

    flush_copy_batch(device, queue, encoder, jobs, blob_pool, out);
}

/// Phase 1 (`on_frame_begin`): snapshots ONLY potentially GPU-writable / small mutable pre-capture
/// resources in Smallest-First order. Static read-only textures and large non-storage buffers are
/// deferred to Phase 3 (`capture_post_frame_snapshots`) so unreferenced assets incur zero readback
/// cost and never starve temporal history or persistent GPU-written atlases.
pub fn capture_pre_frame_snapshots(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    table: &ResourceTable,
    max_resource_bytes: u64,
    byte_budget: u64,
    blob_pool: &mut BlobPool,
) -> HashMap<EntryId, SnapshotSeed> {
    let mut out: HashMap<EntryId, SnapshotSeed> = HashMap::new();
    let mut candidates: Vec<SnapshotCandidate> = Vec::new();

    for (raw_ptr, buffer) in device.live_buffers_for_trace() {
        let Some(entry) = table.lookup_entry(ResourceNamespace::Buffer, raw_ptr) else {
            continue;
        };
        if !entry.live || entry.explicitly_destroyed {
            continue;
        }
        let Some(meta) = entry.buffer_meta else {
            continue;
        };
        if !is_pre_frame_mutable_buffer(meta) {
            continue;
        }
        classify_buffer_candidate(
            0,
            entry.entry_id,
            meta,
            buffer,
            max_resource_bytes,
            &mut out,
            &mut candidates,
        );
    }

    for (raw_ptr, texture) in device.live_textures_for_trace() {
        let Some(entry) = table.lookup_entry(ResourceNamespace::Texture, raw_ptr) else {
            continue;
        };
        if !entry.live || entry.explicitly_destroyed {
            continue;
        }
        let Some(meta) = entry.texture_meta else {
            continue;
        };
        if !is_pre_frame_mutable_texture(meta) {
            continue;
        }
        classify_texture_candidate(
            pre_frame_texture_tier(meta),
            entry.entry_id,
            meta,
            texture,
            max_resource_bytes,
            &mut out,
            &mut candidates,
        );
    }

    execute_snapshot_candidates(device, queue, candidates, byte_budget, blob_pool, &mut out);
    out
}

/// Phase 3 (`on_frame_end`): reads back ONLY the actually-referenced, non-WBR, post-frame-safe
/// pre-capture buffers and textures (deferred static PBR textures, static geometry buffers, and
/// any unwritten persistent atlases skipped in Phase 1) within `remaining_budget`.
#[allow(clippy::too_many_arguments)]
pub fn capture_post_frame_snapshots(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    table: &ResourceTable,
    needed_ids: &HashSet<EntryId>,
    max_resource_bytes: u64,
    remaining_budget: u64,
    blob_pool: &mut BlobPool,
    out: &mut HashMap<EntryId, SnapshotSeed>,
) {
    if needed_ids.is_empty() {
        return;
    }

    let mut need_buffers = false;
    let mut need_textures = false;
    for &id in needed_ids {
        if let Some(entry) = table.entries.get(&id) {
            match entry.namespace {
                ResourceNamespace::Buffer => need_buffers = true,
                ResourceNamespace::Texture => need_textures = true,
                _ => {}
            }
        }
    }

    let mut candidates: Vec<SnapshotCandidate> = Vec::new();

    if need_buffers {
        for (raw_ptr, buffer) in device.live_buffers_for_trace() {
            let Some(entry) = table.lookup_entry(ResourceNamespace::Buffer, raw_ptr) else {
                continue;
            };
            if !needed_ids.contains(&entry.entry_id) {
                continue;
            }
            if !entry.live || entry.explicitly_destroyed {
                out.insert(entry.entry_id, SnapshotSeed::Omitted);
                continue;
            }
            let Some(meta) = entry.buffer_meta else {
                continue;
            };
            classify_buffer_candidate(
                0,
                entry.entry_id,
                meta,
                buffer,
                max_resource_bytes,
                out,
                &mut candidates,
            );
        }
    }

    if need_textures {
        for (raw_ptr, texture) in device.live_textures_for_trace() {
            let Some(entry) = table.lookup_entry(ResourceNamespace::Texture, raw_ptr) else {
                continue;
            };
            if !needed_ids.contains(&entry.entry_id) {
                continue;
            }
            if !entry.live || entry.explicitly_destroyed {
                out.insert(entry.entry_id, SnapshotSeed::Omitted);
                continue;
            }
            let Some(meta) = entry.texture_meta else {
                continue;
            };
            classify_texture_candidate(
                0,
                entry.entry_id,
                meta,
                texture,
                max_resource_bytes,
                out,
                &mut candidates,
            );
        }
    }

    execute_snapshot_candidates(device, queue, candidates, remaining_budget, blob_pool, out);

    // Any needed resource that was already dropped/destroyed before `on_frame_end` cannot be
    // recovered from GPU; explicitly mark it omitted so `unseededResources` reports it honestly.
    for &id in needed_ids {
        out.entry(id).or_insert(SnapshotSeed::Omitted);
    }
}
