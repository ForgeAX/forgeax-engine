//! Exact GPU buffer range and texture subresource readback for `.rhitape` v7 replay.
//! Strips `256 B` `COPY_BYTES_PER_ROW_ALIGNMENT` row padding into compact texel bytes
//! and supports `texture-view` subresource projection and non-`COPY_SRC` depth fallback.

use std::sync::mpsc;

use forgeax_rhi_tape_recorder::texel_layout::texture_block_layout;
use serde::{Deserialize, Serialize};

use crate::descriptors::{parse_texture_aspect, parse_texture_format};
use crate::execute::{ReplayTable, TextureRecord};
use crate::v7_decode::ReplayError;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubresourceRequest {
    pub offset: Option<u64>,
    pub size: Option<u64>,
    pub mip_level: Option<u32>,
    pub array_layer: Option<u32>,
    pub aspect: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadItemRequest {
    pub resource_id: String,
    pub subresource: Option<SubresourceRequest>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadItemMeta {
    pub ok: bool,
    pub resource_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub byte_offset: usize,
    pub byte_length: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_cause: Option<String>,
}

const DEPTH_READ_BLIT_WGSL: &str = r#"
@group(0) @binding(0)
var depth_src: texture_depth_2d;

@vertex
fn vs_main(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
    let x = f32((vi << 1u) & 2u);
    let y = f32(vi & 2u);
    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) f32 {
    return textureLoad(depth_src, vec2<i32>(i32(pos.x), i32(pos.y)), 0);
}
"#;

fn map_staging_sync(
    device: &wgpu::Device,
    staging: &wgpu::Buffer,
    size: usize,
) -> Result<Vec<u8>, ReplayError> {
    if size == 0 {
        return Ok(Vec::new());
    }
    let (tx, rx) = mpsc::channel();
    staging
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
    let _ = device.poll(wgpu::PollType::wait_indefinitely());
    match rx.recv() {
        Ok(Ok(())) => {
            let mapped = staging.slice(..).get_mapped_range().map_err(|e| {
                ReplayError::readback_failed(format!("get_mapped_range failed: {e}"))
            })?;
            let out = mapped[..size.min(mapped.len())].to_vec();
            drop(mapped);
            staging.unmap();
            Ok(out)
        }
        Ok(Err(e)) => Err(ReplayError::readback_failed(format!(
            "staging buffer map failed: {e}"
        ))),
        Err(e) => Err(ReplayError::readback_failed(format!(
            "staging buffer map channel closed: {e}"
        ))),
    }
}

fn read_buffer_slice(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    buffer: &wgpu::Buffer,
    logical_size: u64,
    sub: Option<&SubresourceRequest>,
) -> Result<Vec<u8>, ReplayError> {
    let offset = sub.and_then(|s| s.offset).unwrap_or(0);
    if offset > logical_size {
        return Err(ReplayError::readback_failed(format!(
            "buffer readback offset {offset} exceeds buffer size {logical_size}"
        )));
    }
    let size = sub.and_then(|s| s.size).unwrap_or(logical_size - offset);
    if offset.saturating_add(size) > logical_size {
        return Err(ReplayError::readback_failed(format!(
            "buffer readback range [{}..{}) exceeds buffer size {}",
            offset,
            offset.saturating_add(size),
            logical_size
        )));
    }
    if size == 0 {
        return Ok(Vec::new());
    }
    if buffer.usage().contains(wgpu::BufferUsages::MAP_READ) {
        let (tx, rx) = mpsc::channel();
        let aligned_offset = offset & !3;
        let aligned_end = ((offset + size + 3) & !3).min(buffer.size());
        buffer
            .slice(aligned_offset..aligned_end)
            .map_async(wgpu::MapMode::Read, move |res| {
                let _ = tx.send(res);
            });
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        return match rx.recv() {
            Ok(Ok(())) => {
                let mapped = buffer
                    .slice(aligned_offset..aligned_end)
                    .get_mapped_range()
                    .map_err(|e| {
                        ReplayError::readback_failed(format!("get_mapped_range failed: {e}"))
                    })?;
                let start = (offset - aligned_offset) as usize;
                let end = (start + size as usize).min(mapped.len());
                let out = mapped[start..end].to_vec();
                drop(mapped);
                buffer.unmap();
                Ok(out)
            }
            Ok(Err(e)) => Err(ReplayError::readback_failed(format!(
                "mappable buffer map failed: {e}"
            ))),
            Err(e) => Err(ReplayError::readback_failed(format!(
                "mappable buffer channel closed: {e}"
            ))),
        };
    }
    if !buffer.usage().contains(wgpu::BufferUsages::COPY_SRC) {
        return Err(ReplayError::readback_unsupported(
            "buffer lacks COPY_SRC usage for readback",
        ));
    }

    let aligned_offset = offset & !3;
    let aligned_end = ((offset + size + 3) & !3).min(buffer.size());
    let copy_len = aligned_end.saturating_sub(aligned_offset);
    if copy_len == 0 {
        return Ok(Vec::new());
    }

    let staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("rhi-tape-replayer.buffer-readback"),
        size: copy_len,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("rhi-tape-replayer.buffer-readback.enc"),
    });
    enc.copy_buffer_to_buffer(buffer, aligned_offset, &staging, 0, copy_len);
    queue.submit([enc.finish()]);
    let raw = map_staging_sync(device, &staging, copy_len as usize)?;
    let start = (offset - aligned_offset) as usize;
    let end = (start + size as usize).min(raw.len());
    Ok(raw[start..end].to_vec())
}

fn read_depth_via_shader(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tex: &TextureRecord,
    mip_level: u32,
    array_layer: u32,
) -> Result<(u32, u32, Vec<u8>), ReplayError> {
    if tex.sample_count > 1 {
        return Err(ReplayError::readback_unsupported(
            "multisampled depth texture readback is not supported",
        ));
    }
    let mw = (tex.width >> mip_level.min(31)).max(1);
    let mh = (tex.height >> mip_level.min(31)).max(1);
    let temp = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("rhi-tape-replayer.depth-read-temp"),
        size: wgpu::Extent3d {
            width: mw,
            height: mh,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::R32Float,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("rhi-tape-replayer.depth-read.wgsl"),
        source: wgpu::ShaderSource::Wgsl(DEPTH_READ_BLIT_WGSL.into()),
    });
    let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: None,
        entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        }],
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let pipe = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: None,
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
    let src_view = tex.texture.create_view(&wgpu::TextureViewDescriptor {
        label: None,
        format: None,
        dimension: Some(wgpu::TextureViewDimension::D2),
        usage: None,
        aspect: wgpu::TextureAspect::DepthOnly,
        base_mip_level: mip_level,
        mip_level_count: Some(1),
        base_array_layer: array_layer,
        array_layer_count: Some(1),
    });
    let dst_view = temp.create_view(&wgpu::TextureViewDescriptor::default());
    let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout: &bgl,
        entries: &[wgpu::BindGroupEntry {
            binding: 0,
            resource: wgpu::BindingResource::TextureView(&src_view),
        }],
    });

    let tight_row = mw * 4;
    let padded_row = tight_row.div_ceil(256) * 256;
    let staging_size = (padded_row as u64) * (mh as u64);
    let staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("rhi-tape-replayer.depth-staging"),
        size: staging_size,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
    {
        let mut rpass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: None,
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
        rpass.set_pipeline(&pipe);
        rpass.set_bind_group(0, &bg, &[]);
        rpass.draw(0..3, 0..1);
    }
    enc.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &temp,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &staging,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded_row),
                rows_per_image: Some(mh),
            },
        },
        wgpu::Extent3d {
            width: mw,
            height: mh,
            depth_or_array_layers: 1,
        },
    );
    queue.submit([enc.finish()]);
    let padded = map_staging_sync(device, &staging, staging_size as usize)?;
    temp.destroy();

    let mut tight = Vec::with_capacity((tight_row * mh) as usize);
    for row in 0..mh as usize {
        let start = row * (padded_row as usize);
        tight.extend_from_slice(&padded[start..start + (tight_row as usize)]);
    }
    Ok((mw, mh, tight))
}

fn read_texture_slice(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    tex: &TextureRecord,
    mip_level: u32,
    array_layer: u32,
    aspect_str: Option<&str>,
) -> Result<(String, u32, u32, Vec<u8>), ReplayError> {
    if tex.sample_count > 1 {
        return Err(ReplayError::readback_unsupported(
            "multisampled texture readback is not supported without a resolve target",
        ));
    }
    if mip_level >= tex.mip_level_count {
        return Err(ReplayError::readback_failed(format!(
            "mipLevel {mip_level} is outside 0..{}",
            tex.mip_level_count
        )));
    }
    let layer_limit = if tex.dimension == wgpu::TextureDimension::D3 {
        (tex.depth_or_array_layers >> mip_level.min(31)).max(1)
    } else {
        tex.depth_or_array_layers
    };
    if array_layer >= layer_limit {
        return Err(ReplayError::readback_failed(format!(
            "arrayLayer {array_layer} is outside 0..{layer_limit}"
        )));
    }

    let format = parse_texture_format(&tex.format_str).ok_or_else(|| {
        ReplayError::readback_unsupported(format!(
            "unsupported texture format '{}'",
            tex.format_str
        ))
    })?;
    let aspect = parse_texture_aspect(aspect_str);

    // Depth textures without direct byte-copy layout use the lossless `textureLoad` R32Float path.
    if format.is_depth_stencil_format() && aspect != wgpu::TextureAspect::StencilOnly {
        if format == wgpu::TextureFormat::Depth32Float
            && tex.texture.usage().contains(wgpu::TextureUsages::COPY_SRC)
        {
            let mw = (tex.width >> mip_level.min(31)).max(1);
            let mh = (tex.height >> mip_level.min(31)).max(1);
            let tight_row = mw * 4;
            let padded_row = tight_row.div_ceil(256) * 256;
            let staging_size = (padded_row as u64) * (mh as u64);
            let staging = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("rhi-tape-replayer.depth32-copy"),
                size: staging_size,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
            let mut enc =
                device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
            enc.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &tex.texture,
                    mip_level,
                    origin: wgpu::Origin3d {
                        x: 0,
                        y: 0,
                        z: array_layer,
                    },
                    aspect: wgpu::TextureAspect::DepthOnly,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &staging,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(padded_row),
                        rows_per_image: Some(mh),
                    },
                },
                wgpu::Extent3d {
                    width: mw,
                    height: mh,
                    depth_or_array_layers: 1,
                },
            );
            queue.submit([enc.finish()]);
            let padded = map_staging_sync(device, &staging, staging_size as usize)?;
            let mut tight = Vec::with_capacity((tight_row * mh) as usize);
            for row in 0..mh as usize {
                let start = row * (padded_row as usize);
                tight.extend_from_slice(&padded[start..start + (tight_row as usize)]);
            }
            return Ok(("depth32float".to_owned(), mw, mh, tight));
        }
        if tex
            .texture
            .usage()
            .contains(wgpu::TextureUsages::TEXTURE_BINDING)
        {
            let (mw, mh, bytes) =
                read_depth_via_shader(device, queue, tex, mip_level, array_layer)?;
            return Ok(("r32float".to_owned(), mw, mh, bytes));
        }
        return Err(ReplayError::readback_unsupported(format!(
            "depth format '{}' is not readable without TEXTURE_BINDING",
            tex.format_str
        )));
    }

    let block = if aspect == wgpu::TextureAspect::StencilOnly {
        forgeax_rhi_tape_recorder::texel_layout::TextureBlockLayout {
            block_width: 1,
            block_height: 1,
            bytes_per_block: 1,
        }
    } else {
        texture_block_layout(format).ok_or_else(|| {
            ReplayError::readback_unsupported(format!(
                "texture format '{}' has no direct byte readback layout",
                tex.format_str
            ))
        })?
    };

    let mw = (tex.width >> mip_level.min(31)).max(1);
    let mh = (tex.height >> mip_level.min(31)).max(1);
    if !mw.is_multiple_of(block.block_width) || !mh.is_multiple_of(block.block_height) {
        return Err(ReplayError::readback_unsupported(format!(
            "compressed subresource {}x{} is not block-aligned ({}x{})",
            mw, mh, block.block_width, block.block_height
        )));
    }
    let blocks_x = mw / block.block_width;
    let blocks_y = mh / block.block_height;
    let tight_row = blocks_x * block.bytes_per_block;
    let padded_row = tight_row.div_ceil(256) * 256;
    let staging_size = (padded_row as u64) * (blocks_y as u64);

    let staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("rhi-tape-replayer.texture-readback"),
        size: staging_size,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
    enc.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &tex.texture,
            mip_level,
            origin: wgpu::Origin3d {
                x: 0,
                y: 0,
                z: array_layer,
            },
            aspect,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &staging,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(padded_row),
                rows_per_image: Some(blocks_y),
            },
        },
        wgpu::Extent3d {
            width: mw,
            height: mh,
            depth_or_array_layers: 1,
        },
    );
    queue.submit([enc.finish()]);
    let padded = map_staging_sync(device, &staging, staging_size as usize)?;
    let mut tight = Vec::with_capacity((tight_row * blocks_y) as usize);
    for row in 0..blocks_y as usize {
        let start = row * (padded_row as usize);
        tight.extend_from_slice(&padded[start..start + (tight_row as usize)]);
    }
    let out_fmt = if aspect == wgpu::TextureAspect::StencilOnly {
        "stencil8".to_owned()
    } else {
        tex.format_str.clone()
    };
    Ok((out_fmt, mw, mh, tight))
}

pub fn read_table_items(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    table: &ReplayTable,
    items: &[ReadItemRequest],
    payload_out: &mut Vec<u8>,
) -> Vec<ReadItemMeta> {
    let mut metas = Vec::with_capacity(items.len());
    for req in items {
        let id = req.resource_id.as_str();
        if let Some(buf_rec) = table.buffers.get(id) {
            match read_buffer_slice(
                device,
                queue,
                &buf_rec.buffer,
                buf_rec.size,
                req.subresource.as_ref(),
            ) {
                Ok(bytes) => {
                    let byte_offset = payload_out.len();
                    let byte_length = bytes.len();
                    payload_out.extend_from_slice(&bytes);
                    metas.push(ReadItemMeta {
                        ok: true,
                        resource_id: req.resource_id.clone(),
                        kind: Some("buffer"),
                        format: None,
                        width: None,
                        height: None,
                        byte_offset,
                        byte_length,
                        error_code: None,
                        error_cause: None,
                    });
                }
                Err(err) => metas.push(ReadItemMeta {
                    ok: false,
                    resource_id: req.resource_id.clone(),
                    kind: None,
                    format: None,
                    width: None,
                    height: None,
                    byte_offset: 0,
                    byte_length: 0,
                    error_code: Some(err.code),
                    error_cause: Some(err.cause.clone()),
                }),
            }
            continue;
        }

        if let Some(view_rec) = table.texture_views.get(id) {
            let Some(src_tex) = table.textures.get(&view_rec.source_handle_id) else {
                metas.push(ReadItemMeta {
                    ok: false,
                    resource_id: req.resource_id.clone(),
                    kind: None,
                    format: None,
                    width: None,
                    height: None,
                    byte_offset: 0,
                    byte_length: 0,
                    error_code: Some("readback-failed"),
                    error_cause: Some(format!("texture view {id} has no readable source texture")),
                });
                continue;
            };
            let local_mip = req
                .subresource
                .as_ref()
                .and_then(|s| s.mip_level)
                .unwrap_or(0);
            let local_layer = req
                .subresource
                .as_ref()
                .and_then(|s| s.array_layer)
                .unwrap_or(0);
            let mip_count = view_rec.mip_level_count.unwrap_or_else(|| {
                src_tex
                    .mip_level_count
                    .saturating_sub(view_rec.base_mip_level)
            });
            let layer_count = view_rec.array_layer_count.unwrap_or_else(|| {
                src_tex
                    .depth_or_array_layers
                    .saturating_sub(view_rec.base_array_layer)
            });
            let resolved_mip = view_rec.base_mip_level + local_mip;
            let resolved_layer = if src_tex.dimension == wgpu::TextureDimension::D3 {
                local_layer
            } else {
                view_rec.base_array_layer + local_layer
            };
            if local_mip >= mip_count
                || (src_tex.dimension != wgpu::TextureDimension::D3 && local_layer >= layer_count)
            {
                metas.push(ReadItemMeta {
                    ok: false,
                    resource_id: req.resource_id.clone(),
                    kind: None,
                    format: None,
                    width: None,
                    height: None,
                    byte_offset: 0,
                    byte_length: 0,
                    error_code: Some("readback-failed"),
                    error_cause: Some(
                        "texture view subresource is outside the recorded view extent".to_owned(),
                    ),
                });
                continue;
            }
            let aspect_str = req
                .subresource
                .as_ref()
                .and_then(|s| s.aspect.as_deref())
                .or(view_rec.aspect.as_deref());
            match read_texture_slice(
                device,
                queue,
                src_tex,
                resolved_mip,
                resolved_layer,
                aspect_str,
            ) {
                Ok((fmt, w, h, bytes)) => {
                    let byte_offset = payload_out.len();
                    let byte_length = bytes.len();
                    payload_out.extend_from_slice(&bytes);
                    let final_fmt = view_rec
                        .format_override
                        .clone()
                        .filter(|_| fmt == src_tex.format_str)
                        .unwrap_or(fmt);
                    metas.push(ReadItemMeta {
                        ok: true,
                        resource_id: req.resource_id.clone(),
                        kind: Some("texture"),
                        format: Some(final_fmt),
                        width: Some(w),
                        height: Some(h),
                        byte_offset,
                        byte_length,
                        error_code: None,
                        error_cause: None,
                    });
                }
                Err(err) => metas.push(ReadItemMeta {
                    ok: false,
                    resource_id: req.resource_id.clone(),
                    kind: None,
                    format: None,
                    width: None,
                    height: None,
                    byte_offset: 0,
                    byte_length: 0,
                    error_code: Some(err.code),
                    error_cause: Some(err.cause.clone()),
                }),
            }
            continue;
        }

        if let Some(tex_rec) = table.textures.get(id) {
            let mip = req
                .subresource
                .as_ref()
                .and_then(|s| s.mip_level)
                .unwrap_or(0);
            let layer = req
                .subresource
                .as_ref()
                .and_then(|s| s.array_layer)
                .unwrap_or(0);
            let aspect = req.subresource.as_ref().and_then(|s| s.aspect.as_deref());
            match read_texture_slice(device, queue, tex_rec, mip, layer, aspect) {
                Ok((fmt, w, h, bytes)) => {
                    let byte_offset = payload_out.len();
                    let byte_length = bytes.len();
                    payload_out.extend_from_slice(&bytes);
                    metas.push(ReadItemMeta {
                        ok: true,
                        resource_id: req.resource_id.clone(),
                        kind: Some("texture"),
                        format: Some(fmt),
                        width: Some(w),
                        height: Some(h),
                        byte_offset,
                        byte_length,
                        error_code: None,
                        error_cause: None,
                    });
                }
                Err(err) => metas.push(ReadItemMeta {
                    ok: false,
                    resource_id: req.resource_id.clone(),
                    kind: None,
                    format: None,
                    width: None,
                    height: None,
                    byte_offset: 0,
                    byte_length: 0,
                    error_code: Some(err.code),
                    error_cause: Some(err.cause.clone()),
                }),
            }
            continue;
        }

        metas.push(ReadItemMeta {
            ok: false,
            resource_id: req.resource_id.clone(),
            kind: None,
            format: None,
            width: None,
            height: None,
            byte_offset: 0,
            byte_length: 0,
            error_code: Some("readback-failed"),
            error_cause: Some(format!(
                "resource {id} is not a readable buffer, texture, or texture-view in the current generation"
            )),
        });
    }
    metas
}
