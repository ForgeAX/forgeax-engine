//! GPU-side steady-state snapshot & restore for native `.rhitape` replay.
//!
//! Instead of destroying and re-uploading gigabytes of GPU resources on every
//! timing repeat or readback, `SteadySnapshot` keeps all bootstrap resources
//! allocated in-place on the device, captures pristine GPU shadow copies ONLY
//! for bootstrap buffers/textures that are mutated by frame events and carry
//! initial data, and restores them in a single `CommandEncoder` submit.

use serde::{Deserialize, Serialize};

use crate::decode::{DecodedTape, ReplayError};
use crate::descriptors::parse_texture_format;
use crate::execute::ReplayTable;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteadySummary {
    pub buffers: usize,
    pub textures: usize,
    pub bytes: u64,
    pub unrestored: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct TextureMipCopy {
    pub mip_level: u32,
    pub width: u32,
    pub height: u32,
    pub depth_or_array_layers: u32,
}

#[derive(Debug, Clone)]
pub struct PlannedShadowBuffer {
    pub handle_id: String,
    pub copy_size: u64,
}

#[derive(Debug, Clone)]
pub struct PlannedShadowTexture {
    pub handle_id: String,
    pub format: wgpu::TextureFormat,
    pub size: wgpu::Extent3d,
    pub mip_level_count: u32,
    pub dimension: wgpu::TextureDimension,
    pub copies: Vec<TextureMipCopy>,
    pub bytes: u64,
}

#[derive(Debug, Clone)]
pub struct SteadyPlan {
    pub shadow_buffers: Vec<PlannedShadowBuffer>,
    pub shadow_textures: Vec<PlannedShadowTexture>,
    /// Empty mutated bootstrap buffers that are NOT tagged `seed: "written"`
    /// (must be cleared to zero before every run).
    pub always_zero_buffers: Vec<String>,
    /// Empty mutated bootstrap buffers tagged `seed: "written"`
    /// (skipped on full unskipped frames; cleared on partial/ablated runs).
    pub written_zero_buffers: Vec<String>,
    /// Empty mutated bootstrap textures that are neither `seed: "written"` nor
    /// `clear_first` (must be cleared to zero before every run via `clear_texture`).
    pub always_zero_textures: Vec<String>,
    /// Empty mutated bootstrap textures tagged `seed: "written"` or `clear_first`
    /// (skipped on full unskipped frames; cleared on partial/ablated runs when clearable).
    pub written_zero_textures: Vec<String>,
    /// Whether every `written_zero_textures` entry can be zeroed via `clear_texture`
    /// for partial-frame (`replay_through_work`) or `--skip` runs.
    pub can_clear_all_written_textures: bool,
    /// Indices into `tape.bootstrap` for mutated bootstrap BLAS/TLAS entries that
    /// have a bootstrap `build` payload and must be rebuilt on restore.
    pub mutated_as_bootstrap_indices: Vec<usize>,
    pub summary: SteadySummary,
}

struct RestoredBuffer {
    handle_id: String,
    copy_size: u64,
    pristine: wgpu::Buffer,
}

struct RestoredTexture {
    handle_id: String,
    copies: Vec<TextureMipCopy>,
    pristine: wgpu::Texture,
}

pub struct SteadySnapshot {
    shadow_buffers: Vec<RestoredBuffer>,
    shadow_textures: Vec<RestoredTexture>,
    always_zero_buffers: Vec<String>,
    written_zero_buffers: Vec<String>,
    always_zero_textures: Vec<String>,
    written_zero_textures: Vec<String>,
    pub can_clear_all_written_textures: bool,
    pub mutated_as_bootstrap_indices: Vec<usize>,
    pub summary: SteadySummary,
}

fn is_t2t_copyable(format: wgpu::TextureFormat) -> bool {
    !matches!(
        format,
        wgpu::TextureFormat::Depth24Plus
            | wgpu::TextureFormat::Depth24PlusStencil8
            | wgpu::TextureFormat::Stencil8
    )
}

fn compute_mip_copies(
    format: wgpu::TextureFormat,
    width: u32,
    height: u32,
    depth_or_array_layers: u32,
    mip_level_count: u32,
    dimension: wgpu::TextureDimension,
) -> (Vec<TextureMipCopy>, u64) {
    let (bw, bh) = format.block_dimensions();
    let bpb = format
        .block_copy_size(Some(wgpu::TextureAspect::All))
        .unwrap_or(4) as u64;
    let mips = mip_level_count.max(1);
    let mut copies = Vec::with_capacity(mips as usize);
    let mut total_bytes = 0u64;
    for mip in 0..mips {
        let raw_w = (width >> mip).max(1);
        let raw_h = (height >> mip).max(1);
        let aligned_w = raw_w.div_ceil(bw) * bw;
        let aligned_h = raw_h.div_ceil(bh) * bh;
        let depth = if dimension == wgpu::TextureDimension::D3 {
            (depth_or_array_layers >> mip).max(1)
        } else {
            depth_or_array_layers.max(1)
        };
        let blocks_x = (aligned_w / bw) as u64;
        let blocks_y = (aligned_h / bh) as u64;
        total_bytes = total_bytes.saturating_add(blocks_x * blocks_y * bpb * (depth as u64));
        copies.push(TextureMipCopy {
            mip_level: mip,
            width: aligned_w,
            height: aligned_h,
            depth_or_array_layers: depth,
        });
    }
    (copies, total_bytes)
}

/// Computes an exact steady-state restore plan from `tape` and the bootstrapped `table`.
/// Returns `Err(reason)` if steady restore cannot guarantee 100% parity with reload.
pub fn plan_steady_state(
    device: &wgpu::Device,
    tape: &DecodedTape,
    table: &ReplayTable,
) -> Result<SteadyPlan, String> {
    if let Some(reason) = &tape.steady_blocker {
        return Err(reason.clone());
    }

    let supports_clear_texture = device.features().contains(wgpu::Features::CLEAR_TEXTURE);
    let mut shadow_buffers = Vec::new();
    let mut shadow_textures = Vec::new();
    let mut always_zero_buffers = Vec::new();
    let mut written_zero_buffers = Vec::new();
    let mut always_zero_textures = Vec::new();
    let mut written_zero_textures = Vec::new();
    let mut can_clear_all_written_textures = true;
    let mut mutated_as_bootstrap_indices = Vec::new();
    let mut shadow_bytes = 0u64;

    for (boot_idx, entry) in tape.bootstrap.iter().enumerate() {
        if !tape.mutated_bootstrap_handles.contains(&entry.handle_id) {
            continue;
        }
        let is_written = entry.seed.as_deref() == Some("written");
        let create_kind = entry
            .create
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        if entry.kind == "buffer" {
            let Some(rec) = table.buffers.get(&entry.handle_id) else {
                return Err(format!(
                    "mutated bootstrap buffer {} is missing from table",
                    entry.handle_id
                ));
            };
            let copy_size = rec.buffer.size();
            if copy_size == 0 {
                continue;
            }
            if !entry.initial_data.is_empty() {
                shadow_bytes = shadow_bytes.saturating_add(copy_size);
                shadow_buffers.push(PlannedShadowBuffer {
                    handle_id: entry.handle_id.clone(),
                    copy_size,
                });
            } else if is_written {
                written_zero_buffers.push(entry.handle_id.clone());
            } else {
                always_zero_buffers.push(entry.handle_id.clone());
            }
            continue;
        }

        if entry.kind == "texture" {
            let Some(rec) = table.textures.get(&entry.handle_id) else {
                return Err(format!(
                    "mutated bootstrap texture {} is missing from table",
                    entry.handle_id
                ));
            };
            let Some(format) = parse_texture_format(&rec.format_str) else {
                return Err(format!(
                    "mutated bootstrap texture {} has unsupported format '{}'",
                    entry.handle_id, rec.format_str
                ));
            };
            let is_clear_first = tape.clear_first_textures.contains(&entry.handle_id);
            let can_hw_clear = supports_clear_texture && !format.is_compressed();

            if entry.initial_data.is_empty() {
                if is_written || is_clear_first {
                    if can_hw_clear {
                        written_zero_textures.push(entry.handle_id.clone());
                    } else {
                        can_clear_all_written_textures = false;
                    }
                    continue;
                }
                if can_hw_clear {
                    always_zero_textures.push(entry.handle_id.clone());
                    continue;
                }
                if rec.sample_count > 1 || !is_t2t_copyable(format) {
                    return Err(format!(
                        "mutated bootstrap texture {} (format={}, samples={}) cannot be restored without CLEAR_TEXTURE",
                        entry.handle_id, rec.format_str, rec.sample_count
                    ));
                }
                let (copies, bytes) = compute_mip_copies(
                    format,
                    rec.width,
                    rec.height,
                    rec.depth_or_array_layers,
                    rec.mip_level_count,
                    rec.dimension,
                );
                shadow_bytes = shadow_bytes.saturating_add(bytes);
                shadow_textures.push(PlannedShadowTexture {
                    handle_id: entry.handle_id.clone(),
                    format,
                    size: wgpu::Extent3d {
                        width: rec.width,
                        height: rec.height,
                        depth_or_array_layers: rec.depth_or_array_layers,
                    },
                    mip_level_count: rec.mip_level_count,
                    dimension: rec.dimension,
                    copies,
                    bytes,
                });
                continue;
            }

            if rec.sample_count > 1 {
                return Err(format!(
                    "mutated seeded multisampled bootstrap texture {} cannot be shadow-copied",
                    entry.handle_id
                ));
            }
            if !is_t2t_copyable(format) {
                return Err(format!(
                    "mutated seeded bootstrap texture {} (format={}) does not support texture-to-texture copy",
                    entry.handle_id, rec.format_str
                ));
            }
            let (copies, bytes) = compute_mip_copies(
                format,
                rec.width,
                rec.height,
                rec.depth_or_array_layers,
                rec.mip_level_count,
                rec.dimension,
            );
            shadow_bytes = shadow_bytes.saturating_add(bytes);
            shadow_textures.push(PlannedShadowTexture {
                handle_id: entry.handle_id.clone(),
                format,
                size: wgpu::Extent3d {
                    width: rec.width,
                    height: rec.height,
                    depth_or_array_layers: rec.depth_or_array_layers,
                },
                mip_level_count: rec.mip_level_count,
                dimension: rec.dimension,
                copies,
                bytes,
            });
            continue;
        }

        if matches!(create_kind, "createBlas" | "createTlas") {
            if entry.create.get("build").is_some_and(|v| !v.is_null()) {
                mutated_as_bootstrap_indices.push(boot_idx);
            }
            continue;
        }
    }

    let summary = SteadySummary {
        buffers: shadow_buffers.len(),
        textures: shadow_textures.len(),
        bytes: shadow_bytes,
        unrestored: Vec::new(),
    };

    Ok(SteadyPlan {
        shadow_buffers,
        shadow_textures,
        always_zero_buffers,
        written_zero_buffers,
        always_zero_textures,
        written_zero_textures,
        can_clear_all_written_textures,
        mutated_as_bootstrap_indices,
        summary,
    })
}

impl SteadySnapshot {
    /// Materializes pristine GPU shadow copies of all planned mutated bootstrap
    /// resources in a single command encoder submission.
    pub fn capture(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        table: &ReplayTable,
        plan: &SteadyPlan,
    ) -> Result<Self, ReplayError> {
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let mut shadow_buffers = Vec::with_capacity(plan.shadow_buffers.len());
        let mut shadow_textures = Vec::with_capacity(plan.shadow_textures.len());
        let has_copies = !plan.shadow_buffers.is_empty() || !plan.shadow_textures.is_empty();
        let mut encoder = has_copies.then(|| {
            device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("rhi-tape-replayer.steady-snapshot"),
            })
        });

        for planned in &plan.shadow_buffers {
            let live = table.buffers.get(&planned.handle_id).ok_or_else(|| {
                ReplayError::event_failed(
                    -1,
                    "steady-snapshot",
                    "lookup",
                    format!("missing bootstrap buffer {}", planned.handle_id),
                )
            })?;
            let pristine = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("rhi-tape-replayer.steady.buf"),
                size: planned.copy_size,
                usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            if let Some(enc) = encoder.as_mut() {
                enc.copy_buffer_to_buffer(&live.buffer, 0, &pristine, 0, planned.copy_size);
            }
            shadow_buffers.push(RestoredBuffer {
                handle_id: planned.handle_id.clone(),
                copy_size: planned.copy_size,
                pristine,
            });
        }

        for planned in &plan.shadow_textures {
            let live = table.textures.get(&planned.handle_id).ok_or_else(|| {
                ReplayError::event_failed(
                    -1,
                    "steady-snapshot",
                    "lookup",
                    format!("missing bootstrap texture {}", planned.handle_id),
                )
            })?;
            let pristine = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("rhi-tape-replayer.steady.tex"),
                size: planned.size,
                mip_level_count: planned.mip_level_count,
                sample_count: 1,
                dimension: planned.dimension,
                format: planned.format,
                usage: wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            if let Some(enc) = encoder.as_mut() {
                encode_texture_copies(enc, &live.texture, &pristine, &planned.copies);
            }
            shadow_textures.push(RestoredTexture {
                handle_id: planned.handle_id.clone(),
                copies: planned.copies.clone(),
                pristine,
            });
        }

        if let Some(enc) = encoder {
            queue.submit([enc.finish()]);
        }

        if let Some(err) = pollster::block_on(scope.pop()) {
            for b in &shadow_buffers {
                b.pristine.destroy();
            }
            for t in &shadow_textures {
                t.pristine.destroy();
            }
            return Err(ReplayError::event_failed(
                -1,
                "steady-snapshot",
                "submit",
                err.to_string(),
            ));
        }

        Ok(Self {
            shadow_buffers,
            shadow_textures,
            always_zero_buffers: plan.always_zero_buffers.clone(),
            written_zero_buffers: plan.written_zero_buffers.clone(),
            always_zero_textures: plan.always_zero_textures.clone(),
            written_zero_textures: plan.written_zero_textures.clone(),
            can_clear_all_written_textures: plan.can_clear_all_written_textures,
            mutated_as_bootstrap_indices: plan.mutated_as_bootstrap_indices.clone(),
            summary: plan.summary.clone(),
        })
    }

    pub fn needs_resource_work(&self, full_unskipped_frame: bool) -> bool {
        !self.shadow_buffers.is_empty()
            || !self.shadow_textures.is_empty()
            || !self.always_zero_buffers.is_empty()
            || !self.always_zero_textures.is_empty()
            || (!full_unskipped_frame
                && (!self.written_zero_buffers.is_empty()
                    || !self.written_zero_textures.is_empty()))
    }

    /// Encodes all GPU copy/clear restores onto `encoder`.
    pub fn encode_restores(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        table: &ReplayTable,
        full_unskipped_frame: bool,
    ) -> Result<(), ReplayError> {
        for restored in &self.shadow_buffers {
            let live = table.buffers.get(&restored.handle_id).ok_or_else(|| {
                ReplayError::event_failed(
                    -1,
                    "steady-restore",
                    "lookup",
                    format!("bootstrap buffer {} was released", restored.handle_id),
                )
            })?;
            encoder.copy_buffer_to_buffer(
                &restored.pristine,
                0,
                &live.buffer,
                0,
                restored.copy_size,
            );
        }

        for id in &self.always_zero_buffers {
            let live = table.buffers.get(id).ok_or_else(|| {
                ReplayError::event_failed(
                    -1,
                    "steady-restore",
                    "lookup",
                    format!("bootstrap buffer {id} was released"),
                )
            })?;
            encoder.clear_buffer(&live.buffer, 0, None);
        }
        if !full_unskipped_frame {
            for id in &self.written_zero_buffers {
                let live = table.buffers.get(id).ok_or_else(|| {
                    ReplayError::event_failed(
                        -1,
                        "steady-restore",
                        "lookup",
                        format!("bootstrap buffer {id} was released"),
                    )
                })?;
                encoder.clear_buffer(&live.buffer, 0, None);
            }
        }

        for restored in &self.shadow_textures {
            let live = table.textures.get(&restored.handle_id).ok_or_else(|| {
                ReplayError::event_failed(
                    -1,
                    "steady-restore",
                    "lookup",
                    format!("bootstrap texture {} was released", restored.handle_id),
                )
            })?;
            encode_texture_copies(encoder, &restored.pristine, &live.texture, &restored.copies);
        }

        let full_range = wgpu::ImageSubresourceRange::default();
        for id in &self.always_zero_textures {
            let live = table.textures.get(id).ok_or_else(|| {
                ReplayError::event_failed(
                    -1,
                    "steady-restore",
                    "lookup",
                    format!("bootstrap texture {id} was released"),
                )
            })?;
            encoder.clear_texture(&live.texture, &full_range);
        }
        if !full_unskipped_frame {
            for id in &self.written_zero_textures {
                let live = table.textures.get(id).ok_or_else(|| {
                    ReplayError::event_failed(
                        -1,
                        "steady-restore",
                        "lookup",
                        format!("bootstrap texture {id} was released"),
                    )
                })?;
                encoder.clear_texture(&live.texture, &full_range);
            }
        }

        Ok(())
    }

    pub fn dispose(&mut self) {
        for b in self.shadow_buffers.drain(..) {
            b.pristine.destroy();
        }
        for t in self.shadow_textures.drain(..) {
            t.pristine.destroy();
        }
    }
}

impl Drop for SteadySnapshot {
    fn drop(&mut self) {
        self.dispose();
    }
}

fn encode_texture_copies(
    encoder: &mut wgpu::CommandEncoder,
    source: &wgpu::Texture,
    destination: &wgpu::Texture,
    copies: &[TextureMipCopy],
) {
    for copy in copies {
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: source,
                mip_level: copy.mip_level,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: destination,
                mip_level: copy.mip_level,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width: copy.width,
                height: copy.height,
                depth_or_array_layers: copy.depth_or_array_layers,
            },
        );
    }
}
