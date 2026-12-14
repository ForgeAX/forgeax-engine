#![recursion_limit = "256"]
#![cfg(not(target_arch = "wasm32"))]
//! `forgeax-rhi-tape-replayer` — Pure-Rust `.rhitape` v7 native `wgpu` replay,
//! buffer/texture/depth subresource readback, and hardware timestamp-query pass timing engine.

pub mod descriptors;
pub mod execute;
pub mod readback;
pub mod v7_decode;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::execute::{ReplayExecutor, TimedRunOptions};
use crate::readback::{read_table_items, ReadItemMeta, ReadItemRequest};
use crate::v7_decode::{decode_v7_tape, ReplayError};

struct SessionEntry {
    executor: ReplayExecutor,
    generation: u64,
}

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);
static SESSIONS: OnceLock<Mutex<HashMap<u64, Arc<Mutex<SessionEntry>>>>> = OnceLock::new();

fn session_registry() -> &'static Mutex<HashMap<u64, Arc<Mutex<SessionEntry>>>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lookup_session(session_id: u64) -> Result<Arc<Mutex<SessionEntry>>, ReplayError> {
    session_registry()
        .lock()
        .get(&session_id)
        .cloned()
        .ok_or_else(|| {
            ReplayError::readback_failed(format!(
                "unknown or closed native RHI replay session {session_id}"
            ))
        })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySessionInfo {
    pub generation: u64,
    pub adapter_name: String,
    pub adapter_vendor: String,
    pub adapter_device: String,
    pub adapter_backend: String,
    pub adapter_driver: String,
    pub adapter_type: String,
    pub ray_query_supported: bool,
    pub timestamp_query_supported: bool,
    pub uses_acceleration_structures: bool,
    pub work_count: usize,
    pub closed_pass_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkReadGroupRequest {
    pub work_index: Option<usize>,
    pub items: Vec<ReadItemRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadSlotWireMeta {
    pub ok: bool,
    pub resource_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub byte_offset: usize,
    pub byte_length: usize,
    pub generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_work_index: Option<usize>,
    pub available_works: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_cause: Option<String>,
}

impl ReadSlotWireMeta {
    fn from_item(
        item: ReadItemMeta,
        generation: u64,
        selected_work_index: Option<usize>,
        available_works: usize,
    ) -> Self {
        Self {
            ok: item.ok,
            resource_id: item.resource_id,
            kind: item.kind.map(str::to_owned),
            format: item.format,
            width: item.width,
            height: item.height,
            byte_offset: item.byte_offset,
            byte_length: item.byte_length,
            generation,
            selected_work_index,
            available_works,
            error_code: item.error_code.map(str::to_owned),
            error_cause: item.error_cause,
        }
    }

    fn position_invalid(
        resource_id: String,
        requested: usize,
        available: usize,
        generation: u64,
    ) -> Self {
        Self {
            ok: false,
            resource_id,
            kind: None,
            format: None,
            width: None,
            height: None,
            byte_offset: 0,
            byte_length: 0,
            generation,
            selected_work_index: Some(requested),
            available_works: available,
            error_code: Some("replay-position-invalid".to_owned()),
            error_cause: Some(format!(
                "workIndex {requested} is out of bounds (available={available})"
            )),
        }
    }
}

fn backend_name(backend: wgpu::Backend) -> &'static str {
    match backend {
        wgpu::Backend::Metal => "metal",
        wgpu::Backend::Dx12 => "dx12",
        wgpu::Backend::Vulkan => "vulkan",
        wgpu::Backend::Gl => "gl",
        wgpu::Backend::BrowserWebGpu => "webgpu",
        wgpu::Backend::Noop => "noop",
    }
}

fn device_type_name(dt: wgpu::DeviceType) -> &'static str {
    match dt {
        wgpu::DeviceType::Other => "Other",
        wgpu::DeviceType::IntegratedGpu => "IntegratedGpu",
        wgpu::DeviceType::DiscreteGpu => "DiscreteGpu",
        wgpu::DeviceType::VirtualGpu => "VirtualGpu",
        wgpu::DeviceType::Cpu => "Cpu",
    }
}

/// Decodes `tape_bytes`, initializes a dedicated native `wgpu::Device` matching the tape's
/// required features (including `EXPERIMENTAL_RAY_QUERY` + `TIMESTAMP_QUERY` when available),
/// validates bootstrap creation/seeding, and registers an active replay session handle (`> 0`).
pub fn open_session(tape_bytes: &[u8]) -> Result<u64, ReplayError> {
    let decoded = decode_v7_tape(tape_bytes)?;
    let mut executor = ReplayExecutor::open(decoded)?;
    executor.reset_and_prepare()?;
    let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
    let entry = Arc::new(Mutex::new(SessionEntry {
        executor,
        generation: 1,
    }));
    session_registry().lock().insert(session_id, entry);
    Ok(session_id)
}

/// Returns JSON-serialized [`ReplaySessionInfo`] for `session_id`.
pub fn session_info_json(session_id: u64) -> Result<String, ReplayError> {
    let entry_arc = lookup_session(session_id)?;
    let guard = entry_arc.lock();
    let info = &guard.executor.adapter_info;
    let payload = ReplaySessionInfo {
        generation: guard.generation,
        adapter_name: info.name.clone(),
        adapter_vendor: format!("0x{:04x}", info.vendor),
        adapter_device: format!("0x{:04x}", info.device),
        adapter_backend: backend_name(info.backend).to_owned(),
        adapter_driver: if info.driver_info.is_empty() {
            info.driver.clone()
        } else if info.driver.is_empty() {
            info.driver_info.clone()
        } else {
            format!("{} ({})", info.driver, info.driver_info)
        },
        adapter_type: device_type_name(info.device_type).to_owned(),
        ray_query_supported: guard.executor.ray_query_supported,
        timestamp_query_supported: guard.executor.timestamp_query_supported,
        uses_acceleration_structures: guard.executor.tape.uses_acceleration_structures,
        work_count: guard.executor.tape.works.len(),
        closed_pass_count: guard.executor.tape.closed_passes().len(),
    };
    serde_json::to_string(&payload)
        .map_err(|e| ReplayError::readback_failed(format!("serialize session info failed: {e}")))
}

/// Executes grouped readbacks (at bootstrap when `workIndex` is omitted/null, or after
/// `replay_through_work(workIndex)`) and packs the result as:
/// `[u32 LE meta_json_byte_len][UTF-8 JSON Vec<ReadSlotWireMeta>][concatenated raw bytes]`.
pub fn read_resources_batch(session_id: u64, request_json: &str) -> Result<Vec<u8>, ReplayError> {
    let groups: Vec<WorkReadGroupRequest> = serde_json::from_str(request_json).map_err(|e| {
        ReplayError::readback_failed(format!("invalid read_resources request JSON: {e}"))
    })?;
    let entry_arc = lookup_session(session_id)?;
    let mut guard = entry_arc.lock();
    let available_works = guard.executor.tape.works.len();
    let mut wire_metas: Vec<ReadSlotWireMeta> = Vec::new();
    let mut raw_payload: Vec<u8> = Vec::new();

    for group in groups {
        match group.work_index {
            None => {
                guard.executor.reset_and_prepare()?;
                guard.generation += 1;
                let gen = guard.generation;
                let items = read_table_items(
                    &guard.executor.device,
                    &guard.executor.queue,
                    &guard.executor.table,
                    &group.items,
                    &mut raw_payload,
                );
                for item in items {
                    wire_metas.push(ReadSlotWireMeta::from_item(
                        item,
                        gen,
                        None,
                        available_works,
                    ));
                }
            }
            Some(work_idx) => {
                if work_idx >= available_works {
                    let gen = guard.generation;
                    for req in group.items {
                        wire_metas.push(ReadSlotWireMeta::position_invalid(
                            req.resource_id,
                            work_idx,
                            available_works,
                            gen,
                        ));
                    }
                    continue;
                }
                guard.executor.replay_through_work(work_idx)?;
                guard.generation += 1;
                let gen = guard.generation;
                let items = read_table_items(
                    &guard.executor.device,
                    &guard.executor.queue,
                    &guard.executor.table,
                    &group.items,
                    &mut raw_payload,
                );
                for item in items {
                    wire_metas.push(ReadSlotWireMeta::from_item(
                        item,
                        gen,
                        Some(work_idx),
                        available_works,
                    ));
                }
            }
        }
    }

    let meta_bytes = serde_json::to_vec(&wire_metas)
        .map_err(|e| ReplayError::readback_failed(format!("serialize read meta failed: {e}")))?;
    let meta_len = u32::try_from(meta_bytes.len())
        .map_err(|_| ReplayError::readback_failed("readback metadata JSON exceeds u32"))?;
    let mut out = Vec::with_capacity(4 + meta_bytes.len() + raw_payload.len());
    out.extend_from_slice(&meta_len.to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(&raw_payload);
    Ok(out)
}

/// Decodes a packed [`read_resources_batch`] buffer into `(Vec<ReadSlotWireMeta>, &[u8])`.
pub fn unpack_read_batch(packed: &[u8]) -> Result<(Vec<ReadSlotWireMeta>, &[u8]), ReplayError> {
    if packed.len() < 4 {
        return Err(ReplayError::readback_failed(
            "packed readback buffer is shorter than 4-byte header",
        ));
    }
    let meta_len = u32::from_le_bytes([packed[0], packed[1], packed[2], packed[3]]) as usize;
    if packed.len() < 4 + meta_len {
        return Err(ReplayError::readback_failed(
            "packed readback buffer truncated inside metadata JSON",
        ));
    }
    let metas: Vec<ReadSlotWireMeta> =
        serde_json::from_slice(&packed[4..4 + meta_len]).map_err(|e| {
            ReplayError::readback_failed(format!("parse packed readback metadata failed: {e}"))
        })?;
    Ok((metas, &packed[4 + meta_len..]))
}

/// Executes one hardware timestamp-query frame run and returns
/// `[f64 LE period_ns][u64 LE begin_0, u64 LE end_0, ...]` (`8 + 16 * closed_pass_count` bytes).
pub fn time_frame(session_id: u64, options_json: &str) -> Result<Vec<u8>, ReplayError> {
    let trimmed = options_json.trim();
    let options = if trimmed.is_empty() || trimmed == "{}" {
        TimedRunOptions::default()
    } else {
        serde_json::from_str::<TimedRunOptions>(trimmed).map_err(|e| {
            ReplayError::readback_failed(format!("invalid time_frame options JSON: {e}"))
        })?
    };
    let entry_arc = lookup_session(session_id)?;
    let mut guard = entry_arc.lock();
    let bytes = guard.executor.replay_timed_frame(&options)?;
    guard.generation += 1;
    Ok(bytes)
}

/// Disposes all GPU resources owned by `session_id` and removes it from the registry.
pub fn close_session(session_id: u64) -> bool {
    let removed = session_registry().lock().remove(&session_id);
    if let Some(entry_arc) = removed {
        entry_arc.lock().executor.table.dispose();
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use forgeax_rhi_tape_recorder::{RhiCaptureOptions, RhiTapeRecorderController};
    use serde_json::json;
    use wgpu::util::DeviceExt;

    fn request_test_device(require_ray_query: bool) -> Option<(wgpu::Device, wgpu::Queue)> {
        let backends = wgpu::Backends::from_env()
            .unwrap_or(wgpu::Backends::METAL | wgpu::Backends::DX12 | wgpu::Backends::VULKAN);
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends,
            flags: wgpu::InstanceFlags::empty(),
            memory_budget_thresholds: wgpu::MemoryBudgetThresholds::default(),
            backend_options: wgpu::BackendOptions::from_env_or_default(),
            display: None,
        });
        let rq_mask = wgpu::Features::EXPERIMENTAL_RAY_QUERY;
        let adapters: Vec<wgpu::Adapter> =
            pollster::block_on(instance.enumerate_adapters(backends));
        let adapter = if require_ray_query {
            adapters
                .into_iter()
                .find(|a| a.features().contains(rq_mask))?
        } else {
            adapters.into_iter().next()?
        };
        let mut required_features = wgpu::Features::empty();
        if require_ray_query {
            required_features |= rq_mask;
        }
        if adapter.features().contains(wgpu::Features::TIMESTAMP_QUERY) {
            required_features |= wgpu::Features::TIMESTAMP_QUERY;
        }
        let experimental_features = if require_ray_query {
            unsafe { wgpu::ExperimentalFeatures::enabled() }
        } else {
            wgpu::ExperimentalFeatures::disabled()
        };
        pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("rhi-tape-replayer.test-recorder"),
            required_features,
            required_limits: adapter.limits(),
            experimental_features,
            memory_hints: wgpu::MemoryHints::Performance,
            trace: wgpu::Trace::Off,
        }))
        .ok()
    }

    #[test]
    fn decode_rejects_invalid_and_unsupported_versions() {
        let err_short = decode_v7_tape(b"SHORT").expect_err("short bytes must fail");
        assert_eq!(err_short.code, "tape-invalid");

        let mut bad_ver = Vec::from(&b"RHITAPE\0"[..]);
        bad_ver.extend_from_slice(&6u32.to_le_bytes());
        bad_ver.extend_from_slice(&0u32.to_le_bytes());
        bad_ver.extend_from_slice(&2u32.to_le_bytes());
        bad_ver.extend_from_slice(b"{}");
        let err_ver = decode_v7_tape(&bad_ver).expect_err("v6 must fail");
        assert_eq!(err_ver.code, "tape-version-unsupported");
    }

    #[test]
    fn replay_compute_render_depth_and_timing_roundtrip() {
        let Some((device, queue)) = request_test_device(false) else {
            return;
        };
        let recorder = RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

        // Pre-capture bootstrap buffer + compute shader + render pipeline + non-COPY_SRC depth!
        let seed_words: [u32; 4] = [10, 20, 30, 40];
        let src_buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("boot-src"),
            contents: bytemuck_u32_slice(&seed_words),
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
        });
        let dst_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("boot-dst"),
            size: 16,
            usage: wgpu::BufferUsages::STORAGE, // Note: intentionally lacks COPY_SRC in capture!
            mapped_at_creation: false,
        });

        let comp_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("comp-double"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
                @group(0) @binding(0) var<storage, read> src_data: array<u32, 4>;
                @group(0) @binding(1) var<storage, read_write> dst_data: array<u32, 4>;
                @compute @workgroup_size(4)
                fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
                    dst_data[gid.x] = src_data[gid.x] * 3u + 1u;
                }
                "#
                .into(),
            ),
        });
        let comp_pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("comp-pipe"),
            layout: None,
            module: &comp_shader,
            entry_point: Some("main"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });
        let comp_bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("comp-bg"),
            layout: &comp_pipe.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: src_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: dst_buf.as_entire_binding(),
                },
            ],
        });

        // Odd 17x9 dimensions verify 256-byte row-padding stripping on readback!
        let color_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("odd-color"),
            size: wgpu::Extent3d {
                width: 17,
                height: 9,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT, // lacks COPY_SRC in capture!
            view_formats: &[],
        });
        let color_view = color_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let depth_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("odd-depth"),
            size: wgpu::Extent3d {
                width: 17,
                height: 9,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Depth32Float,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT, // non-COPY_SRC depth!
            view_formats: &[],
        });
        let depth_view = depth_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let ren_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ren-tri"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
                @vertex
                fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
                    let x = f32((vi << 1u) & 2u);
                    let y = f32(vi & 2u);
                    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.25, 1.0);
                }
                @fragment
                fn fs() -> @location(0) vec4<f32> {
                    return vec4<f32>(0.0, 1.0, 0.0, 1.0);
                }
                "#
                .into(),
            ),
        });
        let ren_pipe = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("ren-pipe"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &ren_shader,
                entry_point: Some("vs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: Some(wgpu::DepthStencilState {
                format: wgpu::TextureFormat::Depth32Float,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::LessEqual),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &ren_shader,
                entry_point: Some("fs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });

        let cap_id = recorder.arm(RhiCaptureOptions::default()).expect("arm");
        recorder.on_frame_begin(&device, &queue);
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("frame-enc"),
        });
        {
            let mut cpass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("double-pass"),
                timestamp_writes: None,
            });
            cpass.set_pipeline(&comp_pipe);
            cpass.set_bind_group(0, &comp_bg, &[]);
            cpass.dispatch_workgroups(1, 1, 1);
        }
        {
            let mut rpass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("green-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &color_view,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                    depth_slice: None,
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            rpass.set_pipeline(&ren_pipe);
            rpass.draw(0..3, 0..1);
        }
        queue.submit([enc.finish()]);
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        recorder.on_frame_end();

        let tape_bytes = recorder
            .take_capture(cap_id)
            .expect("capture completed")
            .expect("capture ok");

        let decoded = decode_v7_tape(&tape_bytes).expect("decode v7");
        assert_eq!(decoded.works.len(), 2);

        // Locate handle IDs from bootstrap entries by label.
        let find_boot = |lbl: &str| -> String {
            decoded
                .bootstrap
                .iter()
                .find(|b| {
                    b.create
                        .get("desc")
                        .and_then(|d| d.get("label"))
                        .and_then(|l| l.as_str())
                        == Some(lbl)
                })
                .map(|b| b.handle_id.clone())
                .unwrap_or_else(|| panic!("missing bootstrap resource {lbl}"))
        };
        let src_id = find_boot("boot-src");
        let dst_id = find_boot("boot-dst");
        let color_id = find_boot("odd-color");
        let depth_id = find_boot("odd-depth");

        let sess = open_session(&tape_bytes).expect("open_session");
        let info: ReplaySessionInfo =
            serde_json::from_str(&session_info_json(sess).expect("info")).expect("parse info");
        assert_eq!(info.work_count, 2);
        assert_eq!(info.closed_pass_count, 2);

        let req_json = json!([
            {
                "items": [{ "resourceId": src_id }]
            },
            {
                "workIndex": 0,
                "items": [{ "resourceId": dst_id }]
            },
            {
                "workIndex": 1,
                "items": [
                    { "resourceId": color_id },
                    { "resourceId": depth_id, "subresource": { "aspect": "depth-only" } }
                ]
            }
        ])
        .to_string();

        let packed = read_resources_batch(sess, &req_json).expect("read_resources_batch");
        let (metas, raw) = unpack_read_batch(&packed).expect("unpack");
        assert_eq!(metas.len(), 4);
        assert!(metas[0].ok);
        let boot_bytes = &raw[metas[0].byte_offset..metas[0].byte_offset + metas[0].byte_length];
        assert_eq!(read_u32_vec(boot_bytes), vec![10, 20, 30, 40]);

        assert!(metas[1].ok);
        assert_eq!(metas[1].selected_work_index, Some(0));
        let comp_bytes = &raw[metas[1].byte_offset..metas[1].byte_offset + metas[1].byte_length];
        assert_eq!(read_u32_vec(comp_bytes), vec![31, 61, 91, 121]);

        assert!(metas[2].ok);
        assert_eq!(metas[2].width, Some(17));
        assert_eq!(metas[2].height, Some(9));
        assert_eq!(metas[2].byte_length, 17 * 9 * 4);
        let color_bytes = &raw[metas[2].byte_offset..metas[2].byte_offset + metas[2].byte_length];
        assert_eq!(&color_bytes[0..4], &[0, 255, 0, 255]);
        assert_eq!(&color_bytes[color_bytes.len() - 4..], &[0, 255, 0, 255]);

        assert!(metas[3].ok);
        assert_eq!(metas[3].byte_length, 17 * 9 * 4);
        let depth_bytes = &raw[metas[3].byte_offset..metas[3].byte_offset + metas[3].byte_length];
        let d0 = f32::from_le_bytes(depth_bytes[0..4].try_into().unwrap());
        assert!((d0 - 0.25).abs() < 1e-4, "expected depth 0.25, got {d0}");

        if info.timestamp_query_supported {
            let timed = time_frame(sess, "{}").expect("time_frame");
            assert_eq!(timed.len(), 8 + 16 * 2);
            let period = f64::from_le_bytes(timed[0..8].try_into().unwrap());
            assert!(period > 0.0);
        }

        assert!(close_session(sess));
        assert!(!close_session(sess));
    }

    #[test]
    fn replay_hwrt_blas_tlas_ray_query_roundtrip() {
        let Some((device, queue)) = request_test_device(true) else {
            return;
        };
        let recorder = RhiTapeRecorderController::install(&device, wgpu::TextureFormat::Rgba8Unorm);

        let vertices: [f32; 9] = [-1.0, -1.0, 2.0, 1.0, -1.0, 2.0, 0.0, 1.0, 2.0];
        let vbuf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("rt-vbuf"),
            contents: bytemuck_f32_slice(&vertices),
            usage: wgpu::BufferUsages::BLAS_INPUT
                | wgpu::BufferUsages::COPY_SRC
                | wgpu::BufferUsages::COPY_DST,
        });
        let geom_size = wgpu::BlasTriangleGeometrySizeDescriptor {
            vertex_format: wgpu::VertexFormat::Float32x3,
            vertex_count: 3,
            index_format: None,
            index_count: None,
            flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
        };
        let blas = device.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some("rt-blas"),
                flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
                update_mode: wgpu::AccelerationStructureUpdateMode::Build,
            },
            wgpu::BlasGeometrySizeDescriptors::Triangles {
                descriptors: vec![geom_size.clone()],
            },
        );
        let mut tlas = device.create_tlas(&wgpu::CreateTlasDescriptor {
            label: Some("rt-tlas"),
            max_instances: 1,
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        });
        tlas[0] = Some(wgpu::TlasInstance::new(
            &blas,
            [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            42,
            0xff,
        ));

        let out_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("rt-out"),
            size: 16,
            usage: wgpu::BufferUsages::STORAGE,
            mapped_at_creation: false,
        });

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("rt-rq-wgsl"),
            source: wgpu::ShaderSource::Wgsl(
                r#"
                enable wgpu_ray_query;
                @group(0) @binding(0) var acc: acceleration_structure;
                @group(0) @binding(1) var<storage, read_write> out_words: array<u32, 4>;

                @compute @workgroup_size(1)
                fn main() {
                    var rq: ray_query;
                    rayQueryInitialize(
                        &rq,
                        acc,
                        RayDesc(0u, 0xffu, 0.01, 100.0, vec3<f32>(0.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0))
                    );
                    rayQueryProceed(&rq);
                    let hit = rayQueryGetCommittedIntersection(&rq);
                    out_words[0] = hit.kind;
                    out_words[1] = u32(round(hit.t * 1000.0));
                    out_words[2] = hit.instance_custom_data;
                    out_words[3] = 777u;
                }
                "#
                .into(),
            ),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("rt-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::AccelerationStructure {
                        vertex_return: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("rt-pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let pipe = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("rt-pipe"),
            layout: Some(&pl),
            module: &shader,
            entry_point: Some("main"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("rt-bg"),
            layout: &bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::AccelerationStructure(&tlas),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: out_buf.as_entire_binding(),
                },
            ],
        });

        // Pre-build AS before capture so bootstrap AS seeding is exercised too!
        {
            let mut pre = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
            pre.build_acceleration_structures(
                std::iter::once(&wgpu::BlasBuildEntry {
                    blas: &blas,
                    geometry: wgpu::BlasGeometries::TriangleGeometries(vec![
                        wgpu::BlasTriangleGeometry {
                            size: &geom_size,
                            vertex_buffer: &vbuf,
                            first_vertex: 0,
                            vertex_stride: 12,
                            index_buffer: None,
                            first_index: None,
                            transform_buffer: None,
                            transform_buffer_offset: None,
                        },
                    ]),
                }),
                std::iter::once(&tlas),
            );
            queue.submit([pre.finish()]);
            let _ = device.poll(wgpu::PollType::wait_indefinitely());
        }

        let cap_id = recorder.arm(RhiCaptureOptions::default()).expect("arm");
        recorder.on_frame_begin(&device, &queue);
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("rt-frame-enc"),
        });
        {
            let mut cpass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some("rt-trace-pass"),
                timestamp_writes: None,
            });
            cpass.set_pipeline(&pipe);
            cpass.set_bind_group(0, &bg, &[]);
            cpass.dispatch_workgroups(1, 1, 1);
        }
        queue.submit([enc.finish()]);
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        recorder.on_frame_end();

        let tape_bytes = recorder
            .take_capture(cap_id)
            .expect("rt capture completed")
            .expect("rt capture ok");

        let decoded = decode_v7_tape(&tape_bytes).expect("decode rt tape");
        assert!(decoded.uses_acceleration_structures);
        let out_id = decoded
            .bootstrap
            .iter()
            .find(|b| {
                b.create
                    .get("desc")
                    .and_then(|d| d.get("label"))
                    .and_then(|l| l.as_str())
                    == Some("rt-out")
            })
            .expect("rt-out in bootstrap")
            .handle_id
            .clone();

        let sess = open_session(&tape_bytes).expect("open rt replay session");
        let req = json!([{ "workIndex": 0, "items": [{ "resourceId": out_id }] }]).to_string();
        let packed = read_resources_batch(sess, &req).expect("read rt-out");
        let (metas, raw) = unpack_read_batch(&packed).expect("unpack rt-out");
        assert_eq!(metas.len(), 1);
        assert!(
            metas[0].ok,
            "rt readback failed: {:?}",
            metas[0].error_cause
        );
        let words =
            read_u32_vec(&raw[metas[0].byte_offset..metas[0].byte_offset + metas[0].byte_length]);
        assert_eq!(words, vec![1, 2000, 42, 777]);
        assert!(close_session(sess));
    }

    fn bytemuck_u32_slice(words: &[u32]) -> &[u8] {
        unsafe { std::slice::from_raw_parts(words.as_ptr() as *const u8, words.len() * 4) }
    }

    fn bytemuck_f32_slice(floats: &[f32]) -> &[u8] {
        unsafe { std::slice::from_raw_parts(floats.as_ptr() as *const u8, floats.len() * 4) }
    }

    fn read_u32_vec(bytes: &[u8]) -> Vec<u32> {
        bytes
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect()
    }
}
