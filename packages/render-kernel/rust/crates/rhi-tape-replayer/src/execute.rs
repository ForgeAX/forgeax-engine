//! Native `wgpu` resource table, bootstrap seeding, command-prefix replay, and timestamp-query pass timing.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc;

use forgeax_rhi_tape_recorder::texel_layout::compute_texture_layout;
use serde::Deserialize;
use serde_json::Value;

use crate::decode::{is_command_closure_kind, DecodedTape, ReplayError, TapeWorkEntry};
use crate::descriptors::{
    parse_address_mode, parse_as_flags_and_mode, parse_bind_group_layout_entries,
    parse_blend_component, parse_color, parse_compare_function, parse_extent_3d, parse_filter_mode,
    parse_index_format, parse_mipmap_filter_mode, parse_origin_3d, parse_primitive_topology,
    parse_stencil_face, parse_texture_aspect, parse_texture_dimension, parse_texture_format,
    parse_vertex_format, parse_view_dimension, replay_buffer_usages, replay_texture_usages,
};
use crate::steady::{plan_steady_state, SteadyPlan, SteadySnapshot, SteadySummary};

pub const QUERIES_PER_SET: u32 = 4096;

const SEED_DEPTH_WGSL: &str = r#"
@group(0) @binding(0) var savedDepth: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
    let p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
    return vec4<f32>(p[index], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4<f32>) -> @builtin(frag_depth) f32 {
    return textureLoad(savedDepth, vec2<i32>(p.xy), 0).r;
}
"#;

pub struct BufferRecord {
    pub buffer: wgpu::Buffer,
    pub size: u64,
}

pub struct TextureRecord {
    pub texture: wgpu::Texture,
    pub format_str: String,
    pub width: u32,
    pub height: u32,
    pub depth_or_array_layers: u32,
    pub mip_level_count: u32,
    pub sample_count: u32,
    pub dimension: wgpu::TextureDimension,
}

pub struct TextureViewRecord {
    pub view: wgpu::TextureView,
    pub source_handle_id: String,
    pub format_override: Option<String>,
    pub aspect: Option<String>,
    pub base_mip_level: u32,
    pub mip_level_count: Option<u32>,
    pub base_array_layer: u32,
    pub array_layer_count: Option<u32>,
}

pub struct BlasRecord {
    pub blas: wgpu::Blas,
    pub sizes: Vec<wgpu::BlasTriangleGeometrySizeDescriptor>,
}

pub struct TlasRecord {
    pub tlas: wgpu::Tlas,
    pub max_instances: u32,
}

#[derive(Default)]
pub struct ReplayTable {
    pub generation: u64,
    pub buffers: HashMap<String, BufferRecord>,
    pub textures: HashMap<String, TextureRecord>,
    pub texture_views: HashMap<String, TextureViewRecord>,
    pub samplers: HashMap<String, wgpu::Sampler>,
    pub bind_group_layouts: HashMap<String, wgpu::BindGroupLayout>,
    pub pipeline_layouts: HashMap<String, wgpu::PipelineLayout>,
    pub shader_modules: HashMap<String, wgpu::ShaderModule>,
    pub render_pipelines: HashMap<String, wgpu::RenderPipeline>,
    pub compute_pipelines: HashMap<String, wgpu::ComputePipeline>,
    pub bind_groups: HashMap<String, wgpu::BindGroup>,
    pub query_sets: HashMap<String, wgpu::QuerySet>,
    pub blas: HashMap<String, BlasRecord>,
    pub tlas: HashMap<String, TlasRecord>,
    pub encoders: HashMap<String, wgpu::CommandEncoder>,
    pub command_buffers: HashMap<String, wgpu::CommandBuffer>,
    pub render_passes: HashMap<String, wgpu::RenderPass<'static>>,
    pub compute_passes: HashMap<String, wgpu::ComputePass<'static>>,
}

impl ReplayTable {
    pub fn has_handle(&self, id: &str) -> bool {
        self.buffers.contains_key(id)
            || self.textures.contains_key(id)
            || self.texture_views.contains_key(id)
            || self.samplers.contains_key(id)
            || self.bind_group_layouts.contains_key(id)
            || self.pipeline_layouts.contains_key(id)
            || self.shader_modules.contains_key(id)
            || self.render_pipelines.contains_key(id)
            || self.compute_pipelines.contains_key(id)
            || self.bind_groups.contains_key(id)
            || self.query_sets.contains_key(id)
            || self.blas.contains_key(id)
            || self.tlas.contains_key(id)
    }

    pub fn reset(&mut self, retained: &HashSet<String>) {
        // Drop active passes and transient command buffers/encoders before destroying non-retained resources.
        self.render_passes.clear();
        self.compute_passes.clear();
        self.encoders.clear();
        self.command_buffers.clear();
        self.bind_groups.retain(|k, _| retained.contains(k));
        self.texture_views.retain(|k, _| retained.contains(k));
        self.query_sets.retain(|k, qs| {
            if retained.contains(k) {
                true
            } else {
                qs.destroy();
                false
            }
        });
        self.tlas.retain(|k, _| retained.contains(k));
        self.blas.retain(|k, _| retained.contains(k));
        self.buffers.retain(|k, rec| {
            if retained.contains(k) {
                true
            } else {
                rec.buffer.destroy();
                false
            }
        });
        self.textures.retain(|k, rec| {
            if retained.contains(k) {
                true
            } else {
                rec.texture.destroy();
                false
            }
        });
        self.samplers.retain(|k, _| retained.contains(k));
        self.render_pipelines.retain(|k, _| retained.contains(k));
        self.compute_pipelines.retain(|k, _| retained.contains(k));
        self.pipeline_layouts.retain(|k, _| retained.contains(k));
        self.bind_group_layouts.retain(|k, _| retained.contains(k));
        self.shader_modules.retain(|k, _| retained.contains(k));
        self.generation = self.generation.saturating_add(1);
    }

    pub fn dispose(&mut self) {
        self.reset(&HashSet::new());
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimedRunOptions {
    #[serde(default)]
    pub isolate: bool,
    #[serde(default)]
    pub skip_pass_indices: Vec<usize>,
    #[serde(default)]
    pub skip_event_indices: Vec<usize>,
    #[serde(default = "default_true")]
    pub steady: bool,
}

impl Default for TimedRunOptions {
    fn default() -> Self {
        Self {
            isolate: false,
            skip_pass_indices: Vec::new(),
            skip_event_indices: Vec::new(),
            steady: true,
        }
    }
}

struct CachedTimingResources {
    total_queries: u32,
    query_sets: Vec<wgpu::QuerySet>,
    resolve_buf: wgpu::Buffer,
    readback_buf: wgpu::Buffer,
}

impl CachedTimingResources {
    fn new(device: &wgpu::Device, total_queries: u32) -> Self {
        let set_count = if total_queries == 0 {
            0
        } else {
            total_queries.div_ceil(QUERIES_PER_SET)
        };
        let mut query_sets = Vec::with_capacity(set_count as usize);
        for s in 0..set_count {
            let count = (total_queries - s * QUERIES_PER_SET).min(QUERIES_PER_SET);
            query_sets.push(device.create_query_set(&wgpu::QuerySetDescriptor {
                label: Some("rhi-tape-replayer.timing.qs"),
                ty: wgpu::QueryType::Timestamp,
                count,
            }));
        }
        let byte_size = ((total_queries as u64) * 8).max(8);
        let resolve_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("rhi-tape-replayer.timing.resolve"),
            size: byte_size,
            usage: wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let readback_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("rhi-tape-replayer.timing.readback"),
            size: byte_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        Self {
            total_queries,
            query_sets,
            resolve_buf,
            readback_buf,
        }
    }

    fn dispose(&mut self) {
        for qs in self.query_sets.drain(..) {
            qs.destroy();
        }
        self.resolve_buf.destroy();
        self.readback_buf.destroy();
    }
}

impl Drop for CachedTimingResources {
    fn drop(&mut self) {
        self.dispose();
    }
}

struct SeedDepthPipeline {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
}

impl SeedDepthPipeline {
    fn new(device: &wgpu::Device) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("rhi-tape-replayer.seed-depth.wgsl"),
            source: wgpu::ShaderSource::Wgsl(SEED_DEPTH_WGSL.into()),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("rhi-tape-replayer.seed-depth.bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: false },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            }],
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("rhi-tape-replayer.seed-depth.pl"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("rhi-tape-replayer.seed-depth.pipe"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: Some(wgpu::DepthStencilState {
                format: wgpu::TextureFormat::Depth32Float,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::Always),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[],
            }),
            multiview_mask: None,
            cache: None,
        });
        Self { bgl, pipeline }
    }
}

pub struct ReplayExecutor {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_info: wgpu::AdapterInfo,
    pub ray_query_supported: bool,
    pub timestamp_query_supported: bool,
    pub tape: DecodedTape,
    pub table: ReplayTable,
    prepared: bool,
    dirty: bool,
    steady_plan: Option<Result<SteadyPlan, String>>,
    steady: Option<SteadySnapshot>,
    timing_cache: Option<CachedTimingResources>,
    seed_depth: Option<SeedDepthPipeline>,
}

#[cfg(target_os = "windows")]
fn find_windows_dxc_dll() -> Option<String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let candidate = dir.join("dxcompiler.dll");
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    let kits_root = std::path::Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    if let Ok(entries) = std::fs::read_dir(kits_root) {
        let mut versions: Vec<std::path::PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        versions.sort();
        for dir in versions.into_iter().rev() {
            let candidate = dir.join("x64").join("dxcompiler.dll");
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("dxcompiler.dll");
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn configure_windows_dx12_options(dx12: &mut wgpu::Dx12BackendOptions) {
    if std::env::var_os("WGPU_DX12_COMPILER").is_none() {
        if let Some(dxc_path) = find_windows_dxc_dll() {
            dx12.shader_compiler = wgpu::Dx12Compiler::DynamicDxc { dxc_path };
        }
    }
    *dx12 = dx12.clone().with_env();
}

impl ReplayExecutor {
    pub fn open(tape: DecodedTape) -> Result<Self, ReplayError> {
        let backends = wgpu::Backends::from_env()
            .unwrap_or(wgpu::Backends::METAL | wgpu::Backends::DX12 | wgpu::Backends::VULKAN);
        #[allow(unused_mut)]
        let mut backend_options = wgpu::BackendOptions::from_env_or_default();
        #[cfg(target_os = "windows")]
        configure_windows_dx12_options(&mut backend_options.dx12);
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends,
            flags: wgpu::InstanceFlags::empty(),
            memory_budget_thresholds: wgpu::MemoryBudgetThresholds::default(),
            backend_options,
            display: None,
        });
        let adapters: Vec<wgpu::Adapter> =
            pollster::block_on(instance.enumerate_adapters(backends));
        let adapter = if tape.uses_acceleration_structures {
            adapters
                .into_iter()
                .find(|a| {
                    a.features()
                        .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY)
                })
                .or_else(|| {
                    pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                        power_preference: wgpu::PowerPreference::HighPerformance,
                        compatible_surface: None,
                        force_fallback_adapter: false,
                        apply_limit_buckets: false,
                    }))
                    .ok()
                })
        } else {
            pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                compatible_surface: None,
                force_fallback_adapter: false,
                apply_limit_buckets: false,
            }))
            .ok()
            .or_else(|| adapters.into_iter().next())
        }
        .ok_or_else(|| {
            ReplayError::capability_mismatch("no native wgpu adapter available for replay")
        })?;

        let adapter_info = adapter.get_info();
        let supported = adapter.features();
        let rq_mask = wgpu::Features::EXPERIMENTAL_RAY_QUERY;
        if tape.uses_acceleration_structures && !supported.contains(rq_mask) {
            return Err(ReplayError::capability_mismatch(format!(
                "tape builds acceleration structures; native adapter '{}' ({:?}) lacks EXPERIMENTAL_RAY_QUERY",
                adapter_info.name, adapter_info.backend
            )));
        }

        let optional_mask = rq_mask
            | wgpu::Features::EXPERIMENTAL_RAY_HIT_VERTEX_RETURN
            | wgpu::Features::TIMESTAMP_QUERY
            | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS
            | wgpu::Features::TIMESTAMP_QUERY_INSIDE_PASSES
            | wgpu::Features::FLOAT32_FILTERABLE
            | wgpu::Features::TEXTURE_FORMAT_16BIT_NORM
            | wgpu::Features::RG11B10UFLOAT_RENDERABLE
            | wgpu::Features::DEPTH32FLOAT_STENCIL8
            | wgpu::Features::INDIRECT_FIRST_INSTANCE
            | wgpu::Features::PRIMITIVE_INDEX
            | wgpu::Features::TEXTURE_COMPRESSION_BC
            | wgpu::Features::TEXTURE_COMPRESSION_BC_SLICED_3D
            | wgpu::Features::TEXTURE_COMPRESSION_ETC2
            | wgpu::Features::TEXTURE_COMPRESSION_ASTC
            | wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES
            | wgpu::Features::CLEAR_TEXTURE
            | wgpu::Features::SHADER_F16
            | wgpu::Features::BGRA8UNORM_STORAGE
            | wgpu::Features::ADDRESS_MODE_CLAMP_TO_BORDER
            | wgpu::Features::DUAL_SOURCE_BLENDING
            | wgpu::Features::TEXTURE_BINDING_ARRAY
            | wgpu::Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING
            | wgpu::Features::PARTIALLY_BOUND_BINDING_ARRAY;
        let required_features = supported & optional_mask;
        let experimental_features = if required_features.intersects(rq_mask) {
            unsafe { wgpu::ExperimentalFeatures::enabled() }
        } else {
            wgpu::ExperimentalFeatures::disabled()
        };

        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("forgeax-rhi-tape-replayer"),
            required_features,
            required_limits: adapter.limits(),
            experimental_features,
            memory_hints: wgpu::MemoryHints::Performance,
            trace: wgpu::Trace::Off,
        }))
        .map_err(|e| ReplayError::capability_mismatch(format!("request_device failed: {e}")))?;

        // Prevent uncaptured validation errors from panicking the host process; scoped checks catch them per replay.
        device.on_uncaptured_error(std::sync::Arc::new(|_err| {}));

        let ray_query_supported = device.features().contains(rq_mask);
        let timestamp_query_supported = device.features().contains(wgpu::Features::TIMESTAMP_QUERY);

        Ok(Self {
            device,
            queue,
            adapter_info,
            ray_query_supported,
            timestamp_query_supported,
            tape,
            table: ReplayTable::default(),
            prepared: false,
            dirty: false,
            steady_plan: None,
            steady: None,
            timing_cache: None,
            seed_depth: None,
        })
    }

    pub fn steady_summary(&self) -> Option<&SteadySummary> {
        match self.steady_plan.as_ref()? {
            Ok(plan) => Some(&plan.summary),
            Err(_) => None,
        }
    }

    pub fn steady_blocker(&self) -> Option<&str> {
        match self.steady_plan.as_ref()? {
            Ok(_) => None,
            Err(reason) => Some(reason.as_str()),
        }
    }

    pub fn dispose(&mut self) {
        if let Some(mut s) = self.steady.take() {
            s.dispose();
        }
        if let Some(mut t) = self.timing_cache.take() {
            t.dispose();
        }
        self.table.dispose();
    }

    fn check_validation_scope(
        &self,
        scope: wgpu::ErrorScopeGuard,
        event_index: i64,
        kind: &str,
        stage: &'static str,
    ) -> Result<(), ReplayError> {
        if let Some(err) = pollster::block_on(scope.pop()) {
            return Err(ReplayError::event_failed(
                event_index,
                kind,
                stage,
                err.to_string(),
            ));
        }
        Ok(())
    }

    pub fn reset_and_prepare(&mut self) -> Result<(), ReplayError> {
        if self.prepared && !self.dirty {
            return Ok(());
        }
        if let Some(mut s) = self.steady.take() {
            s.dispose();
        }
        let retained = self.tape.retained_handles.clone();
        self.table.reset(&retained);
        self.prepared = false;
        self.prepare_bootstrap()
    }

    pub fn prepare_for_run(
        &mut self,
        prefer_steady: bool,
        full_unskipped_frame: bool,
    ) -> Result<(), ReplayError> {
        if self.prepared && !self.dirty {
            if prefer_steady && self.steady.is_none() {
                if let Some(Ok(plan)) = self.steady_plan.as_ref() {
                    if full_unskipped_frame || plan.can_clear_all_written_textures {
                        let snap =
                            SteadySnapshot::capture(&self.device, &self.queue, &self.table, plan)?;
                        self.steady = Some(snap);
                    }
                }
            }
            return Ok(());
        }

        if prefer_steady {
            if let Some(steady) = self.steady.as_ref() {
                if full_unskipped_frame || steady.can_clear_all_written_textures {
                    let retained = self.tape.steady_retained_handles.clone();
                    self.table.reset(&retained);
                    self.restore_steady_internal(full_unskipped_frame)?;
                    self.dirty = false;
                    return Ok(());
                }
            }
        }

        self.reset_and_prepare()?;
        if prefer_steady && self.steady.is_none() {
            if let Some(Ok(plan)) = self.steady_plan.as_ref() {
                if full_unskipped_frame || plan.can_clear_all_written_textures {
                    let snap =
                        SteadySnapshot::capture(&self.device, &self.queue, &self.table, plan)?;
                    self.steady = Some(snap);
                }
            }
        }
        Ok(())
    }

    fn restore_steady_internal(&mut self, full_unskipped_frame: bool) -> Result<(), ReplayError> {
        let Some(steady) = self.steady.as_ref() else {
            return Ok(());
        };
        let needs_resources = steady.needs_resource_work(full_unskipped_frame);
        let as_indices = steady.mutated_as_bootstrap_indices.clone();
        if !needs_resources && as_indices.is_empty() {
            return Ok(());
        }
        let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("rhi-tape-replayer.steady-restore"),
            });
        let encode_res = (|| -> Result<(), ReplayError> {
            if needs_resources {
                if let Some(steady) = self.steady.as_ref() {
                    steady.encode_restores(&mut enc, &self.table, full_unskipped_frame)?;
                }
            }
            if !as_indices.is_empty() {
                let mut blas_builds = Vec::new();
                let mut tlas_builds = Vec::new();
                for boot_idx in as_indices {
                    let entry = &self.tape.bootstrap[boot_idx];
                    let create_kind = entry
                        .create
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if let Some(build_val) = entry.create.get("build").filter(|v| !v.is_null()) {
                        let mut single = build_val.clone();
                        if create_kind == "createBlas" {
                            if let Some(obj) = single.as_object_mut() {
                                obj.insert(
                                    "blasHandleId".to_owned(),
                                    Value::String(entry.handle_id.clone()),
                                );
                            }
                            blas_builds.push(single);
                        } else if create_kind == "createTlas" {
                            if let Some(obj) = single.as_object_mut() {
                                obj.insert(
                                    "tlasHandleId".to_owned(),
                                    Value::String(entry.handle_id.clone()),
                                );
                            }
                            tlas_builds.push(single);
                        }
                    }
                }
                if !blas_builds.is_empty() || !tlas_builds.is_empty() {
                    self.encode_as_build(
                        &mut enc,
                        &blas_builds,
                        &tlas_builds,
                        -1,
                        "steadyRestoreAs",
                    )?;
                }
            }
            Ok(())
        })();
        if let Err(e) = encode_res {
            let _ = pollster::block_on(scope.pop());
            return Err(e);
        }
        self.queue.submit([enc.finish()]);
        self.check_validation_scope(scope, -1, "steady-restore", "submit")
    }

    fn prepare_bootstrap(&mut self) -> Result<(), ReplayError> {
        if self.prepared {
            return Ok(());
        }
        let fast_res = self.prepare_bootstrap_batched();
        if fast_res.is_ok() {
            if self.steady_plan.is_none() {
                self.steady_plan = Some(plan_steady_state(&self.device, &self.tape, &self.table));
            }
            self.prepared = true;
            self.dirty = false;
            return Ok(());
        }
        // Fallback on validation failure: replay bootstrap per-entry with per-entry scopes
        // so the exact failing handle & stage are reported identically.
        let retained = self.tape.retained_handles.clone();
        self.table.reset(&retained);
        self.prepare_bootstrap_per_entry()?;
        if self.steady_plan.is_none() {
            self.steady_plan = Some(plan_steady_state(&self.device, &self.tape, &self.table));
        }
        self.prepared = true;
        self.dirty = false;
        Ok(())
    }

    fn prepare_bootstrap_batched(&mut self) -> Result<(), ReplayError> {
        let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let bootstrap_len = self.tape.bootstrap.len();
        let mut pending_blas: Vec<Value> = Vec::new();
        let mut pending_tlas: Vec<Value> = Vec::new();

        let body_res = (|| -> Result<(), ReplayError> {
            for idx in 0..bootstrap_len {
                let handle_id = self.tape.bootstrap[idx].handle_id.as_str();
                if self.tape.retained_handles.contains(handle_id)
                    && self.table.has_handle(handle_id)
                {
                    continue;
                }
                let ev_idx = -(idx as i64) - 1;
                let create = self.tape.bootstrap[idx].create.clone();
                self.execute_event(&create, ev_idx, None)?;

                let create_kind = self.tape.bootstrap[idx]
                    .create
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if matches!(create_kind, "createBlas" | "createTlas") {
                    if let Some(build_val) = self.tape.bootstrap[idx]
                        .create
                        .get("build")
                        .filter(|v| !v.is_null())
                    {
                        let mut single = build_val.clone();
                        let hid = self.tape.bootstrap[idx].handle_id.clone();
                        if create_kind == "createBlas" {
                            if let Some(obj) = single.as_object_mut() {
                                obj.insert("blasHandleId".to_owned(), Value::String(hid));
                            }
                            pending_blas.push(single);
                        } else {
                            if let Some(obj) = single.as_object_mut() {
                                obj.insert("tlasHandleId".to_owned(), Value::String(hid));
                            }
                            pending_tlas.push(single);
                        }
                    }
                    continue;
                }

                self.seed_bootstrap_data_by_index(idx, ev_idx)?;
            }

            if !pending_blas.is_empty() || !pending_tlas.is_empty() {
                let mut enc = self
                    .device
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("rhi-tape-replayer.bootstrap-as-batch"),
                    });
                self.encode_as_build(&mut enc, &pending_blas, &pending_tlas, -1, "bootstrapAs")?;
                self.queue.submit([enc.finish()]);
            }
            Ok(())
        })();

        let scope_res = self.check_validation_scope(scope, -1, "bootstrap", "create");
        body_res?;
        scope_res?;
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        Ok(())
    }

    fn prepare_bootstrap_per_entry(&mut self) -> Result<(), ReplayError> {
        let bootstrap_len = self.tape.bootstrap.len();
        for idx in 0..bootstrap_len {
            let entry = self.tape.bootstrap[idx].clone();
            if self.tape.retained_handles.contains(&entry.handle_id)
                && self.table.has_handle(&entry.handle_id)
            {
                continue;
            }
            let ev_idx = -(idx as i64) - 1;
            let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
            let create_res = self.execute_event(&entry.create, ev_idx, None);
            let scope_res = self.check_validation_scope(
                scope,
                ev_idx,
                entry
                    .create
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("bootstrap"),
                "create",
            );
            create_res?;
            scope_res?;

            self.seed_bootstrap_entry_per_entry(idx, ev_idx)?;
        }
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        Ok(())
    }

    fn seed_bootstrap_data_by_index(&mut self, idx: usize, ev_idx: i64) -> Result<(), ReplayError> {
        let entry = &self.tape.bootstrap[idx];
        if entry.initial_data.is_empty() {
            return Ok(());
        }
        let create_kind = entry
            .create
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("");

        if let Some(buf_rec) = self.table.buffers.get(&entry.handle_id) {
            for slice in &entry.initial_data {
                let bytes = self.tape.slice_bytes(slice, ev_idx, create_kind)?;
                if (bytes.len() as u64) > buf_rec.size {
                    return Err(ReplayError::event_failed(
                        ev_idx,
                        create_kind,
                        "write",
                        "initialData exceeds buffer size",
                    ));
                }
                if !bytes.is_empty() {
                    if bytes.len() % 4 == 0 {
                        self.queue.write_buffer(&buf_rec.buffer, 0, bytes);
                    } else {
                        let mut padded = bytes.to_vec();
                        padded.resize(bytes.len().div_ceil(4) * 4, 0);
                        self.queue.write_buffer(&buf_rec.buffer, 0, &padded);
                    }
                }
            }
            return Ok(());
        }

        if let Some(tex_rec) = self.table.textures.get(&entry.handle_id) {
            let fmt = parse_texture_format(&tex_rec.format_str).ok_or_else(|| {
                ReplayError::event_failed(
                    ev_idx,
                    create_kind,
                    "lookup",
                    format!("unknown bootstrap texture format '{}'", tex_rec.format_str),
                )
            })?;
            let layout = compute_texture_layout(
                fmt,
                tex_rec.width,
                tex_rec.height,
                tex_rec.depth_or_array_layers,
                tex_rec.mip_level_count,
                tex_rec.dimension,
            )
            .ok_or_else(|| {
                ReplayError::event_failed(
                    ev_idx,
                    create_kind,
                    "lookup",
                    format!(
                        "texture format '{}' has no known bootstrap byte layout",
                        tex_rec.format_str
                    ),
                )
            })?;

            let tex_clone = tex_rec.texture.clone();
            let width = tex_rec.width;
            let height = tex_rec.height;
            let layers = tex_rec.depth_or_array_layers;
            let mips = tex_rec.mip_level_count;

            for slice in &entry.initial_data {
                let bytes = self.tape.slice_bytes(slice, ev_idx, create_kind)?;
                if bytes.len() != layout.total_bytes {
                    return Err(ReplayError::event_failed(
                        ev_idx,
                        create_kind,
                        "lookup",
                        format!(
                            "texture initialData has {} bytes; expected {}",
                            bytes.len(),
                            layout.total_bytes
                        ),
                    ));
                }
                if fmt == wgpu::TextureFormat::Depth32Float {
                    seed_depth32_initial_data(
                        &self.device,
                        &self.queue,
                        &mut self.seed_depth,
                        &tex_clone,
                        width,
                        height,
                        layers,
                        mips,
                        bytes,
                        &layout,
                        ev_idx,
                    )?;
                    continue;
                }
                for sub in &layout.slices {
                    let sub_bytes = &bytes[sub.byte_offset..sub.byte_offset + sub.byte_length];
                    self.queue.write_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture: &tex_clone,
                            mip_level: sub.mip,
                            origin: wgpu::Origin3d {
                                x: 0,
                                y: 0,
                                z: sub.layer,
                            },
                            aspect: wgpu::TextureAspect::All,
                        },
                        sub_bytes,
                        wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(sub.tight_bytes_per_row),
                            rows_per_image: Some(sub.blocks_y),
                        },
                        wgpu::Extent3d {
                            width: sub.blocks_x * layout.block_width,
                            height: sub.blocks_y * layout.block_height,
                            depth_or_array_layers: 1,
                        },
                    );
                }
            }
            return Ok(());
        }

        Err(ReplayError::event_failed(
            ev_idx,
            create_kind,
            "lookup",
            "bootstrap initialData requires a buffer or supported texture resource",
        ))
    }

    fn seed_bootstrap_entry_per_entry(
        &mut self,
        idx: usize,
        ev_idx: i64,
    ) -> Result<(), ReplayError> {
        let create_kind = self.tape.bootstrap[idx]
            .create
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("");
        if matches!(create_kind, "createBlas" | "createTlas") {
            let create_kind_owned = create_kind.to_owned();
            if let Some(build_val) = self.tape.bootstrap[idx]
                .create
                .get("build")
                .filter(|v| !v.is_null())
                .cloned()
            {
                let hid = self.tape.bootstrap[idx].handle_id.clone();
                let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
                let mut enc = self
                    .device
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("rhi-tape-replayer.bootstrap-as"),
                    });
                let encode_res = if create_kind_owned == "createBlas" {
                    let mut single = build_val;
                    if let Some(obj) = single.as_object_mut() {
                        obj.insert("blasHandleId".to_owned(), Value::String(hid));
                    }
                    self.encode_as_build(&mut enc, &[single], &[], ev_idx, &create_kind_owned)
                } else {
                    let mut single = build_val;
                    if let Some(obj) = single.as_object_mut() {
                        obj.insert("tlasHandleId".to_owned(), Value::String(hid));
                    }
                    self.encode_as_build(&mut enc, &[], &[single], ev_idx, &create_kind_owned)
                };
                if let Err(e) = encode_res {
                    let _ = pollster::block_on(scope.pop());
                    return Err(e);
                }
                self.queue.submit([enc.finish()]);
                let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
                self.check_validation_scope(scope, ev_idx, &create_kind_owned, "submit")?;
            }
            return Ok(());
        }

        self.seed_bootstrap_data_by_index(idx, ev_idx)
    }

    pub fn replay_through_work(&mut self, work_index: usize) -> Result<(), ReplayError> {
        let available = self.tape.works.len();
        if work_index >= available {
            return Err(ReplayError::position_invalid(work_index, available));
        }
        let work: TapeWorkEntry = self.tape.works[work_index].clone();
        self.prepare_for_run(true, false)?;
        self.dirty = true;

        let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let run_res = (|| -> Result<(), ReplayError> {
            for event_idx in 0..=work.event_index {
                let ev = self.tape.events[event_idx].clone();
                if self.is_retained_event_create(&ev) {
                    continue;
                }
                self.execute_event(&ev, event_idx as i64, None)?;
            }
            self.finalize_work_pass(&work)
        })();
        let scope_res =
            self.check_validation_scope(scope, work.event_index as i64, &work.kind, "submit");
        run_res?;
        scope_res?;
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        Ok(())
    }

    fn is_retained_event_create(&self, ev: &Value) -> bool {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        if !kind.starts_with("create") && kind != "getBindGroupLayout" {
            return false;
        }
        let Some(hid) = ev.get("handleId").and_then(Value::as_str) else {
            return false;
        };
        self.tape.retained_handles.contains(hid) && self.table.has_handle(hid)
    }

    fn finalize_work_pass(&mut self, work: &TapeWorkEntry) -> Result<(), ReplayError> {
        let Some(pass) = self.tape.passes.get(work.pass_index).cloned() else {
            return Ok(());
        };
        // Close active occlusion query and debug groups on render pass if open.
        if let Some(mut rpass) = self.table.render_passes.remove(&pass.pass_handle_id) {
            if self.has_active_occlusion_query(
                &pass.pass_handle_id,
                pass.begin_event_index,
                work.event_index,
            ) {
                rpass.end_occlusion_query();
            }
            let open_pass_groups = self.count_open_debug_groups(
                &pass.pass_handle_id,
                work.event_index,
                "passPushDebugGroup",
                "passPopDebugGroup",
                "passHandleId",
            );
            for _ in 0..open_pass_groups {
                rpass.pop_debug_group();
            }
            drop(rpass);
        } else if let Some(cpass) = self.table.compute_passes.remove(&pass.pass_handle_id) {
            drop(cpass);
        }

        let finish_idx =
            self.find_next_cmd_event(pass.begin_event_index, "finish", &pass.cmd_handle_id);
        let closure_start = pass.end_event_index.unwrap_or(work.event_index) + 1;
        let closure_end = finish_idx.unwrap_or(self.tape.events.len());
        for idx in closure_start..closure_end {
            let ev = self.tape.events[idx].clone();
            let k = ev.get("kind").and_then(Value::as_str).unwrap_or("");
            if is_command_closure_kind(k)
                && ev.get("cmdHandleId").and_then(Value::as_str)
                    == Some(pass.cmd_handle_id.as_str())
            {
                self.execute_event(&ev, idx as i64, None)?;
            }
        }

        let open_enc_groups = self.count_open_debug_groups(
            &pass.cmd_handle_id,
            work.event_index,
            "pushDebugGroup",
            "popDebugGroup",
            "cmdHandleId",
        );
        if let Some(enc) = self.table.encoders.get_mut(&pass.cmd_handle_id) {
            for _ in 0..open_enc_groups {
                enc.pop_debug_group();
            }
        }
        let Some(enc) = self.table.encoders.remove(&pass.cmd_handle_id) else {
            return Err(ReplayError::event_failed(
                work.event_index as i64,
                &work.kind,
                "finish",
                format!("encoder {} is not open", pass.cmd_handle_id),
            ));
        };
        let finished = enc.finish();

        let submit_idx = self.find_next_cmd_event(
            finish_idx.unwrap_or(pass.begin_event_index),
            "submit",
            &pass.cmd_handle_id,
        );
        let upload_end = submit_idx.unwrap_or(work.event_index + 1);
        for idx in (work.event_index + 1)..upload_end {
            let ev = self.tape.events[idx].clone();
            let k = ev.get("kind").and_then(Value::as_str).unwrap_or("");
            if k == "writeBuffer" {
                if let Some(hid) = ev.get("handleId").and_then(Value::as_str) {
                    if self.table.buffers.contains_key(hid) {
                        self.execute_event(&ev, idx as i64, None)?;
                    }
                }
            } else if k == "writeTexture" {
                if let Some(hid) = ev
                    .get("destination")
                    .and_then(|d| d.get("textureHandleId"))
                    .and_then(Value::as_str)
                {
                    if self.table.textures.contains_key(hid) {
                        self.execute_event(&ev, idx as i64, None)?;
                    }
                }
            }
        }

        // Collect any preceding already-finished command buffers in the same submit batch.
        let mut to_submit = Vec::new();
        if let Some(sidx) = submit_idx {
            if let Some(arr) = self.tape.events[sidx]
                .get("cmdHandleIds")
                .and_then(Value::as_array)
            {
                for item in arr {
                    let cid = item.as_str().unwrap_or("");
                    if cid == pass.cmd_handle_id {
                        break;
                    }
                    if let Some(cb) = self.table.command_buffers.remove(cid) {
                        to_submit.push(cb);
                    } else if let Some(prev_enc) = self.table.encoders.remove(cid) {
                        to_submit.push(prev_enc.finish());
                    }
                }
            }
        }
        to_submit.push(finished);
        self.queue.submit(to_submit);
        Ok(())
    }

    fn has_active_occlusion_query(&self, pass_id: &str, begin: usize, through: usize) -> bool {
        let mut active = false;
        for idx in (begin + 1)..=through {
            let ev = &self.tape.events[idx];
            if ev.get("passHandleId").and_then(Value::as_str) != Some(pass_id) {
                continue;
            }
            match ev.get("kind").and_then(Value::as_str).unwrap_or("") {
                "beginOcclusionQuery" => active = true,
                "endOcclusionQuery" => active = false,
                _ => {}
            }
        }
        active
    }

    fn count_open_debug_groups(
        &self,
        handle_id: &str,
        through: usize,
        push_kind: &str,
        pop_kind: &str,
        handle_field: &str,
    ) -> usize {
        let mut depth = 0usize;
        for idx in 0..=through {
            let ev = &self.tape.events[idx];
            if ev.get(handle_field).and_then(Value::as_str) != Some(handle_id) {
                continue;
            }
            let k = ev.get("kind").and_then(Value::as_str).unwrap_or("");
            if k == push_kind {
                depth += 1;
            } else if k == pop_kind {
                depth = depth.saturating_sub(1);
            }
        }
        depth
    }

    fn find_next_cmd_event(&self, start: usize, kind: &str, cmd_id: &str) -> Option<usize> {
        for idx in (start + 1)..self.tape.events.len() {
            let ev = &self.tape.events[idx];
            if ev.get("kind").and_then(Value::as_str) != Some(kind) {
                continue;
            }
            if kind == "finish" && ev.get("cmdHandleId").and_then(Value::as_str) == Some(cmd_id) {
                return Some(idx);
            }
            if kind == "submit" {
                if let Some(arr) = ev.get("cmdHandleIds").and_then(Value::as_array) {
                    if arr.iter().any(|v| v.as_str() == Some(cmd_id)) {
                        return Some(idx);
                    }
                }
            }
        }
        None
    }

    /// Executes one full timed frame and returns `[f64 LE period_ns, u64 LE ticks...]` (`8 + 16 * closed_passes.len()` bytes).
    pub fn replay_timed_frame(
        &mut self,
        options: &TimedRunOptions,
    ) -> Result<Vec<u8>, ReplayError> {
        if !self.timestamp_query_supported {
            return Err(ReplayError::capability_mismatch(
                "per-pass timing needs a replay device with the timestamp-query feature",
            ));
        }
        let full_unskipped =
            options.skip_pass_indices.is_empty() && options.skip_event_indices.is_empty();
        self.prepare_for_run(options.steady, full_unskipped)?;
        self.dirty = true;

        let closed_passes: Vec<_> = self.tape.closed_passes().into_iter().cloned().collect();
        let total_queries = (closed_passes.len() * 2) as u32;
        if total_queries > 0 {
            let need_realloc = self
                .timing_cache
                .as_ref()
                .is_none_or(|c| c.total_queries != total_queries);
            if need_realloc {
                self.timing_cache = Some(CachedTimingResources::new(&self.device, total_queries));
            }
        }
        let timing_cache = self.timing_cache.take();

        let skipped_passes: HashSet<usize> = options.skip_pass_indices.iter().copied().collect();
        let skipped_events: HashSet<usize> = options.skip_event_indices.iter().copied().collect();
        let mut slot_by_begin: HashMap<usize, usize> = HashMap::new();
        let mut split_before: HashMap<usize, String> = HashMap::new();
        let mut split_after: HashMap<usize, String> = HashMap::new();
        for (slot, pass) in closed_passes.iter().enumerate() {
            if skipped_passes.contains(&pass.pass_index) {
                continue;
            }
            slot_by_begin.insert(pass.begin_event_index, slot);
            if options.isolate {
                split_before.insert(pass.begin_event_index, pass.cmd_handle_id.clone());
                if let Some(end_idx) = pass.end_event_index {
                    split_after.insert(end_idx, pass.cmd_handle_id.clone());
                }
            }
        }

        let mut isolated_segments: HashMap<String, Vec<wgpu::CommandBuffer>> = HashMap::new();
        let scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let exec_res = (|| -> Result<(), ReplayError> {
            for event_idx in 0..self.tape.events.len() {
                if skipped_events.contains(&event_idx) {
                    continue;
                }
                let ev = self.tape.events[event_idx].clone();
                if self.is_retained_event_create(&ev) {
                    continue;
                }
                let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
                if options.isolate {
                    if matches!(
                        kind,
                        "pushDebugGroup" | "popDebugGroup" | "insertDebugMarker"
                    ) {
                        continue;
                    }
                    if kind == "submit" {
                        if let Some(arr) = ev.get("cmdHandleIds").and_then(Value::as_array) {
                            for item in arr {
                                let cid = item.as_str().unwrap_or("");
                                let mut cbs = isolated_segments.remove(cid).unwrap_or_default();
                                if let Some(last) = self.table.command_buffers.remove(cid) {
                                    cbs.push(last);
                                }
                                for cb in cbs {
                                    self.queue.submit([cb]);
                                    let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
                                }
                            }
                        }
                        continue;
                    }
                    if let Some(cid) = split_before.get(&event_idx) {
                        if let Some(prev_enc) = self.table.encoders.remove(cid) {
                            isolated_segments
                                .entry(cid.clone())
                                .or_default()
                                .push(prev_enc.finish());
                            let next_enc = self.device.create_command_encoder(
                                &wgpu::CommandEncoderDescriptor { label: None },
                            );
                            self.table.encoders.insert(cid.clone(), next_enc);
                        }
                    }
                }

                let ts_override = slot_by_begin.get(&event_idx).and_then(|&slot| {
                    let cache = timing_cache.as_ref()?;
                    let begin_q = (slot * 2) as u32;
                    let set_idx = (begin_q / QUERIES_PER_SET) as usize;
                    let local_begin = begin_q % QUERIES_PER_SET;
                    Some((&cache.query_sets[set_idx], local_begin, local_begin + 1))
                });
                self.execute_event(&ev, event_idx as i64, ts_override)?;

                if options.isolate {
                    if let Some(cid) = split_after.get(&event_idx) {
                        if let Some(prev_enc) = self.table.encoders.remove(cid) {
                            isolated_segments
                                .entry(cid.clone())
                                .or_default()
                                .push(prev_enc.finish());
                            let next_enc = self.device.create_command_encoder(
                                &wgpu::CommandEncoderDescriptor { label: None },
                            );
                            self.table.encoders.insert(cid.clone(), next_enc);
                        }
                    }
                }
            }
            Ok(())
        })();
        let scope_res = self.check_validation_scope(scope, 0, "timedReplay", "submit");
        if let Err(e) = exec_res {
            self.timing_cache = timing_cache;
            return Err(e);
        }
        if let Err(e) = scope_res {
            self.timing_cache = timing_cache;
            return Err(e);
        }

        let period_ns = self.queue.get_timestamp_period() as f64;
        let mut out = Vec::with_capacity(8 + (total_queries as usize) * 8);
        out.extend_from_slice(&period_ns.to_le_bytes());
        if total_queries == 0 {
            self.timing_cache = timing_cache;
            return Ok(out);
        }

        let cache = timing_cache.unwrap();
        let byte_size = (total_queries as u64) * 8;
        let mut resolve_enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
        for (s_idx, qs) in cache.query_sets.iter().enumerate() {
            let first_slot = (s_idx as u32) * QUERIES_PER_SET;
            let count = (total_queries - first_slot).min(QUERIES_PER_SET);
            resolve_enc.resolve_query_set(
                qs,
                0..count,
                &cache.resolve_buf,
                (first_slot as u64) * 8,
            );
        }
        resolve_enc.copy_buffer_to_buffer(&cache.resolve_buf, 0, &cache.readback_buf, 0, byte_size);
        self.queue.submit([resolve_enc.finish()]);

        let (tx, rx) = mpsc::channel();
        cache
            .readback_buf
            .slice(0..byte_size)
            .map_async(wgpu::MapMode::Read, move |res| {
                let _ = tx.send(res);
            });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        let read_res = match rx.recv() {
            Ok(Ok(())) => {
                let mapped = cache
                    .readback_buf
                    .slice(0..byte_size)
                    .get_mapped_range()
                    .map_err(|e| {
                        ReplayError::readback_failed(format!("timing get_mapped_range failed: {e}"))
                    });
                match mapped {
                    Ok(view) => {
                        out.extend_from_slice(&view[..byte_size as usize]);
                        drop(view);
                        cache.readback_buf.unmap();
                        Ok(out)
                    }
                    Err(e) => {
                        cache.readback_buf.unmap();
                        Err(e)
                    }
                }
            }
            Ok(Err(e)) => Err(ReplayError::readback_failed(format!(
                "timing buffer map failed: {e}"
            ))),
            Err(e) => Err(ReplayError::readback_failed(format!(
                "timing channel closed: {e}"
            ))),
        };
        self.timing_cache = Some(cache);
        read_res
    }

    fn execute_event(
        &mut self,
        ev: &Value,
        event_index: i64,
        ts_override: Option<(&wgpu::QuerySet, u32, u32)>,
    ) -> Result<(), ReplayError> {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("");
        match kind {
            "frameMark" => Ok(()),
            "createBuffer" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let desc = req_obj(ev, "desc", event_index, kind)?;
                let logical_size = desc.get("size").and_then(Value::as_u64).unwrap_or(0);
                let alloc_size = logical_size.max(4).div_ceil(4) * 4;
                let raw_usage = desc.get("usage").and_then(Value::as_u64).unwrap_or(0) as u32;
                let usage = replay_buffer_usages(raw_usage, self.ray_query_supported);
                let label = desc.get("label").and_then(Value::as_str);
                let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
                    label,
                    size: alloc_size,
                    usage,
                    mapped_at_creation: false,
                });
                self.table.buffers.insert(
                    id.to_owned(),
                    BufferRecord {
                        buffer,
                        size: logical_size,
                    },
                );
                Ok(())
            }
            "createTexture" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let desc = req_obj(ev, "desc", event_index, kind)?;
                let size_val = desc.get("size").ok_or_else(|| {
                    ReplayError::event_failed(event_index, kind, "create", "missing size")
                })?;
                let size = parse_extent_3d(size_val).ok_or_else(|| {
                    ReplayError::event_failed(event_index, kind, "create", "invalid size")
                })?;
                let mip_level_count = desc
                    .get("mipLevelCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(1) as u32;
                let sample_count =
                    desc.get("sampleCount").and_then(Value::as_u64).unwrap_or(1) as u32;
                let dimension =
                    parse_texture_dimension(desc.get("dimension").and_then(Value::as_str));
                let fmt_str = desc.get("format").and_then(Value::as_str).ok_or_else(|| {
                    ReplayError::event_failed(event_index, kind, "create", "missing format")
                })?;
                let format = parse_texture_format(fmt_str).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "create",
                        format!("unsupported texture format '{fmt_str}'"),
                    )
                })?;
                let raw_usage = desc.get("usage").and_then(Value::as_u64).unwrap_or(0) as u32;
                let usage = replay_texture_usages(raw_usage, format, sample_count);
                let mut view_formats = Vec::new();
                if let Some(arr) = desc.get("viewFormats").and_then(Value::as_array) {
                    for vf in arr {
                        if let Some(f) = vf.as_str().and_then(parse_texture_format) {
                            view_formats.push(f);
                        }
                    }
                }
                let label = desc.get("label").and_then(Value::as_str);
                let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                    label,
                    size,
                    mip_level_count,
                    sample_count,
                    dimension,
                    format,
                    usage,
                    view_formats: &view_formats,
                });
                self.table.textures.insert(
                    id.to_owned(),
                    TextureRecord {
                        texture,
                        format_str: fmt_str.to_owned(),
                        width: size.width,
                        height: size.height,
                        depth_or_array_layers: size.depth_or_array_layers,
                        mip_level_count,
                        sample_count,
                        dimension,
                    },
                );
                Ok(())
            }
            "createTextureView" => {
                let src_id = req_str(ev, "sourceHandleId", event_index, kind)?;
                let res_id = req_str(ev, "resultHandleId", event_index, kind)?;
                let tex = self.table.textures.get(src_id).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing source texture {src_id}"),
                    )
                })?;
                let desc = ev.get("desc");
                let label = desc.and_then(|d| d.get("label")).and_then(Value::as_str);
                let fmt_str = desc.and_then(|d| d.get("format")).and_then(Value::as_str);
                let format = fmt_str.and_then(parse_texture_format);
                let dimension = parse_view_dimension(
                    desc.and_then(|d| d.get("dimension"))
                        .and_then(Value::as_str),
                );
                let usage = desc
                    .and_then(|d| d.get("usage"))
                    .and_then(Value::as_u64)
                    .map(|u| wgpu::TextureUsages::from_bits_truncate((u as u32) & 0x1f));
                let aspect_str = desc.and_then(|d| d.get("aspect")).and_then(Value::as_str);
                let aspect = parse_texture_aspect(aspect_str);
                let base_mip_level = desc
                    .and_then(|d| d.get("baseMipLevel"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let mip_level_count = desc
                    .and_then(|d| d.get("mipLevelCount"))
                    .and_then(Value::as_u64)
                    .map(|v| v as u32);
                let base_array_layer = desc
                    .and_then(|d| d.get("baseArrayLayer"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let array_layer_count = desc
                    .and_then(|d| d.get("arrayLayerCount"))
                    .and_then(Value::as_u64)
                    .map(|v| v as u32);

                let view = tex.texture.create_view(&wgpu::TextureViewDescriptor {
                    label,
                    format,
                    dimension,
                    usage,
                    aspect,
                    base_mip_level,
                    mip_level_count,
                    base_array_layer,
                    array_layer_count,
                });
                self.table.texture_views.insert(
                    res_id.to_owned(),
                    TextureViewRecord {
                        view,
                        source_handle_id: src_id.to_owned(),
                        format_override: fmt_str.map(ToOwned::to_owned),
                        aspect: aspect_str.map(ToOwned::to_owned),
                        base_mip_level,
                        mip_level_count,
                        base_array_layer,
                        array_layer_count,
                    },
                );
                Ok(())
            }
            "createSampler" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let desc = ev.get("desc");
                let label = desc.and_then(|d| d.get("label")).and_then(Value::as_str);
                let sampler = self.device.create_sampler(&wgpu::SamplerDescriptor {
                    label,
                    address_mode_u: parse_address_mode(
                        desc.and_then(|d| d.get("addressModeU"))
                            .and_then(Value::as_str),
                    ),
                    address_mode_v: parse_address_mode(
                        desc.and_then(|d| d.get("addressModeV"))
                            .and_then(Value::as_str),
                    ),
                    address_mode_w: parse_address_mode(
                        desc.and_then(|d| d.get("addressModeW"))
                            .and_then(Value::as_str),
                    ),
                    mag_filter: parse_filter_mode(
                        desc.and_then(|d| d.get("magFilter"))
                            .and_then(Value::as_str),
                    ),
                    min_filter: parse_filter_mode(
                        desc.and_then(|d| d.get("minFilter"))
                            .and_then(Value::as_str),
                    ),
                    mipmap_filter: parse_mipmap_filter_mode(
                        desc.and_then(|d| d.get("mipmapFilter"))
                            .and_then(Value::as_str),
                    ),
                    lod_min_clamp: desc
                        .and_then(|d| d.get("lodMinClamp"))
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0) as f32,
                    lod_max_clamp: desc
                        .and_then(|d| d.get("lodMaxClamp"))
                        .and_then(Value::as_f64)
                        .unwrap_or(32.0) as f32,
                    compare: desc
                        .and_then(|d| d.get("compare"))
                        .and_then(Value::as_str)
                        .and_then(parse_compare_function),
                    anisotropy_clamp: desc
                        .and_then(|d| d.get("maxAnisotropy"))
                        .and_then(Value::as_u64)
                        .unwrap_or(1)
                        .max(1) as u16,
                    border_color: None,
                });
                self.table.samplers.insert(id.to_owned(), sampler);
                Ok(())
            }
            "createQuerySet" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let desc = req_obj(ev, "desc", event_index, kind)?;
                let label = desc.get("label").and_then(Value::as_str);
                let count = desc.get("count").and_then(Value::as_u64).unwrap_or(1) as u32;
                let ty = match desc
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("occlusion")
                {
                    "timestamp" => wgpu::QueryType::Timestamp,
                    _ => wgpu::QueryType::Occlusion,
                };
                let qs =
                    self.device
                        .create_query_set(&wgpu::QuerySetDescriptor { label, ty, count });
                self.table.query_sets.insert(id.to_owned(), qs);
                Ok(())
            }
            "createBlas" => {
                if !self.ray_query_supported {
                    return Err(ReplayError::capability_mismatch(
                        "replay device does not support createBlas",
                    ));
                }
                let id = req_str(ev, "handleId", event_index, kind)?;
                let desc = req_obj(ev, "desc", event_index, kind)?;
                let label = desc.get("label").and_then(Value::as_str);
                let geoms = desc
                    .get("geometries")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        ReplayError::event_failed(event_index, kind, "create", "missing geometries")
                    })?;
                let mut sizes = Vec::with_capacity(geoms.len());
                for g in geoms {
                    let vf_str = g
                        .get("vertexFormat")
                        .and_then(Value::as_str)
                        .unwrap_or("float32x3");
                    let vertex_format =
                        parse_vertex_format(vf_str).unwrap_or(wgpu::VertexFormat::Float32x3);
                    let vertex_count =
                        g.get("vertexCount").and_then(Value::as_u64).unwrap_or(0) as u32;
                    let opaque = g.get("opaque").and_then(Value::as_bool).unwrap_or(true);
                    let flags = if opaque {
                        wgpu::AccelerationStructureGeometryFlags::OPAQUE
                    } else {
                        wgpu::AccelerationStructureGeometryFlags::empty()
                    };
                    let (index_format, index_count) =
                        if let Some(idx_obj) = g.get("index").and_then(Value::as_object) {
                            let ifmt = idx_obj
                                .get("format")
                                .and_then(Value::as_str)
                                .and_then(parse_index_format);
                            let icnt = idx_obj
                                .get("count")
                                .and_then(Value::as_u64)
                                .map(|v| v as u32);
                            (ifmt, icnt)
                        } else {
                            (None, None)
                        };
                    sizes.push(wgpu::BlasTriangleGeometrySizeDescriptor {
                        vertex_format,
                        vertex_count,
                        index_format,
                        index_count,
                        flags,
                    });
                }
                let (flags, update_mode) = parse_as_flags_and_mode(desc);
                let blas = self.device.create_blas(
                    &wgpu::CreateBlasDescriptor {
                        label,
                        flags,
                        update_mode,
                    },
                    wgpu::BlasGeometrySizeDescriptors::Triangles {
                        descriptors: sizes.clone(),
                    },
                );
                self.table
                    .blas
                    .insert(id.to_owned(), BlasRecord { blas, sizes });
                Ok(())
            }
            "createTlas" => {
                if !self.ray_query_supported {
                    return Err(ReplayError::capability_mismatch(
                        "replay device does not support createTlas",
                    ));
                }
                let id = req_str(ev, "handleId", event_index, kind)?;
                let desc = req_obj(ev, "desc", event_index, kind)?;
                let label = desc.get("label").and_then(Value::as_str);
                let max_instances = desc
                    .get("maxInstances")
                    .and_then(Value::as_u64)
                    .unwrap_or(1) as u32;
                let (flags, update_mode) = parse_as_flags_and_mode(desc);
                let tlas = self.device.create_tlas(&wgpu::CreateTlasDescriptor {
                    label,
                    max_instances,
                    flags,
                    update_mode,
                });
                self.table.tlas.insert(
                    id.to_owned(),
                    TlasRecord {
                        tlas,
                        max_instances,
                    },
                );
                Ok(())
            }
            "createBindGroupLayout" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let desc = req_obj(ev, "desc", event_index, kind)?;
                let label = desc.get("label").and_then(Value::as_str);
                let entries = parse_bind_group_layout_entries(desc, event_index)?;
                let bgl = self
                    .device
                    .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                        label,
                        entries: &entries,
                    });
                self.table.bind_group_layouts.insert(id.to_owned(), bgl);
                Ok(())
            }
            "getBindGroupLayout" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let pipe_id = req_str(ev, "pipelineHandleId", event_index, kind)?;
                let index = ev.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;
                let bgl = if let Some(rp) = self.table.render_pipelines.get(pipe_id) {
                    rp.get_bind_group_layout(index)
                } else if let Some(cp) = self.table.compute_pipelines.get(pipe_id) {
                    cp.get_bind_group_layout(index)
                } else {
                    return Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing pipeline {pipe_id}"),
                    ));
                };
                self.table.bind_group_layouts.insert(id.to_owned(), bgl);
                Ok(())
            }
            "createPipelineLayout" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let arr = ev
                    .get("bglHandleIds")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            "missing bglHandleIds",
                        )
                    })?;
                let mut refs: Vec<Option<&wgpu::BindGroupLayout>> = Vec::with_capacity(arr.len());
                for item in arr {
                    if item.is_null() {
                        refs.push(None);
                    } else {
                        let bid = item.as_str().unwrap_or("");
                        let bgl = self.table.bind_group_layouts.get(bid).ok_or_else(|| {
                            ReplayError::event_failed(
                                event_index,
                                kind,
                                "lookup",
                                format!("missing bind group layout {bid}"),
                            )
                        })?;
                        refs.push(Some(bgl));
                    }
                }
                let pl = self
                    .device
                    .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                        label: None,
                        bind_group_layouts: &refs,
                        immediate_size: 0,
                    });
                self.table.pipeline_layouts.insert(id.to_owned(), pl);
                Ok(())
            }
            "createShaderModule" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let code = req_str(ev, "wgslCode", event_index, kind)?;
                if code.contains("wgpu_ray_query") && !self.ray_query_supported {
                    return Err(ReplayError::capability_mismatch(
                        "shader module enables wgpu_ray_query without hardware Ray Query support",
                    ));
                }
                let sm = self
                    .device
                    .create_shader_module(wgpu::ShaderModuleDescriptor {
                        label: Some(id),
                        source: wgpu::ShaderSource::Wgsl(code.into()),
                    });
                self.table.shader_modules.insert(id.to_owned(), sm);
                Ok(())
            }
            "createComputePipeline" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let layout_id = req_str(ev, "layoutHandleId", event_index, kind)?;
                let sm_id = req_str(ev, "computeShaderModuleHandleId", event_index, kind)?;
                let desc = req_obj(ev, "desc", event_index, kind)?;
                let label = desc.get("label").and_then(Value::as_str);
                let layout = if layout_id == "layout:auto" {
                    None
                } else {
                    Some(self.table.pipeline_layouts.get(layout_id).ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing pipeline layout {layout_id}"),
                        )
                    })?)
                };
                let module = self.table.shader_modules.get(sm_id).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing compute shader module {sm_id}"),
                    )
                })?;
                let compute_obj = desc.get("compute");
                let entry_point = compute_obj
                    .and_then(|c| c.get("entryPoint"))
                    .and_then(Value::as_str);
                let constants_vec =
                    parse_pipeline_constants(compute_obj.and_then(|c| c.get("constants")));
                let constants_refs: Vec<(&str, f64)> = constants_vec
                    .iter()
                    .map(|(k, v)| (k.as_str(), *v))
                    .collect();
                let cp = self
                    .device
                    .create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                        label,
                        layout,
                        module,
                        entry_point,
                        compilation_options: wgpu::PipelineCompilationOptions {
                            constants: &constants_refs,
                            zero_initialize_workgroup_memory: true,
                        },
                        cache: None,
                    });
                self.table.compute_pipelines.insert(id.to_owned(), cp);
                Ok(())
            }
            "createRenderPipeline" => self.exec_create_render_pipeline(ev, event_index),
            "createBindGroup" => self.exec_create_bind_group(ev, event_index),
            "createCommandEncoder" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let label = ev
                    .get("desc")
                    .and_then(|d| d.get("label"))
                    .and_then(Value::as_str);
                let enc = self
                    .device
                    .create_command_encoder(&wgpu::CommandEncoderDescriptor { label });
                self.table.encoders.insert(cid.to_owned(), enc);
                Ok(())
            }
            "destroyBuffer" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                if let Some(rec) = self.table.buffers.remove(id) {
                    rec.buffer.destroy();
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing buffer {id}"),
                    ))
                }
            }
            "destroyTexture" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                if let Some(rec) = self.table.textures.remove(id) {
                    rec.texture.destroy();
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing texture {id}"),
                    ))
                }
            }
            "destroyQuerySet" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                if let Some(qs) = self.table.query_sets.remove(id) {
                    qs.destroy();
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing querySet {id}"),
                    ))
                }
            }
            "destroyBlas" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                if self.table.blas.remove(id).is_some() {
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing blas {id}"),
                    ))
                }
            }
            "destroyTlas" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                if self.table.tlas.remove(id).is_some() {
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing tlas {id}"),
                    ))
                }
            }
            "writeBuffer" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let hash = req_str(ev, "dataHash", event_index, kind)?;
                let offset = ev.get("bufferOffset").and_then(Value::as_u64).unwrap_or(0);
                let rec = self.table.buffers.get(id).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing buffer {id}"),
                    )
                })?;
                let bytes = self.tape.blob_bytes(hash, event_index, kind)?;
                let size = ev
                    .get("size")
                    .and_then(Value::as_u64)
                    .map(|v| v as usize)
                    .unwrap_or(bytes.len())
                    .min(bytes.len());
                let slice = &bytes[..size];
                if !slice.is_empty() {
                    if slice.len() % 4 == 0 {
                        self.queue.write_buffer(&rec.buffer, offset, slice);
                    } else {
                        let mut padded = slice.to_vec();
                        padded.resize(slice.len().div_ceil(4) * 4, 0);
                        self.queue.write_buffer(&rec.buffer, offset, &padded);
                    }
                }
                Ok(())
            }
            "writeTexture" => {
                let dst = req_obj(ev, "destination", event_index, kind)?;
                let tid = req_str(dst, "textureHandleId", event_index, kind)?;
                let hash = req_str(ev, "dataHash", event_index, kind)?;
                let size_val = ev.get("size").ok_or_else(|| {
                    ReplayError::event_failed(event_index, kind, "write", "missing size")
                })?;
                let size = parse_extent_3d(size_val).ok_or_else(|| {
                    ReplayError::event_failed(event_index, kind, "write", "invalid size")
                })?;
                let tex = self.table.textures.get(tid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing texture {tid}"),
                    )
                })?;
                let bytes = self.tape.blob_bytes(hash, event_index, kind)?;
                let dl = ev.get("dataLayout");
                let offset = dl
                    .and_then(|d| d.get("offset"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let bytes_per_row = dl
                    .and_then(|d| d.get("bytesPerRow"))
                    .and_then(Value::as_u64)
                    .map(|v| v as u32);
                let rows_per_image = dl
                    .and_then(|d| d.get("rowsPerImage"))
                    .and_then(Value::as_u64)
                    .map(|v| v as u32);
                self.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &tex.texture,
                        mip_level: dst.get("mipLevel").and_then(Value::as_u64).unwrap_or(0) as u32,
                        origin: parse_origin_3d(dst.get("origin")),
                        aspect: parse_texture_aspect(dst.get("aspect").and_then(Value::as_str)),
                    },
                    bytes,
                    wgpu::TexelCopyBufferLayout {
                        offset,
                        bytes_per_row,
                        rows_per_image,
                    },
                    size,
                );
                Ok(())
            }
            "initialData" => {
                let id = req_str(ev, "handleId", event_index, kind)?;
                let hash = req_str(ev, "dataHash", event_index, kind)?;
                let rec = self.table.buffers.get(id).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing buffer {id}"),
                    )
                })?;
                let bytes = self.tape.blob_bytes(hash, event_index, kind)?;
                if !bytes.is_empty() {
                    if bytes.len() % 4 == 0 {
                        self.queue.write_buffer(&rec.buffer, 0, bytes);
                    } else {
                        let mut padded = bytes.to_vec();
                        padded.resize(bytes.len().div_ceil(4) * 4, 0);
                        self.queue.write_buffer(&rec.buffer, 0, &padded);
                    }
                }
                Ok(())
            }
            "buildAccelerationStructures" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let blas_arr = ev
                    .get("blas")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let tlas_arr = ev
                    .get("tlas")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut enc = self.table.encoders.remove(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                let res = self.encode_as_build(&mut enc, &blas_arr, &tlas_arr, event_index, kind);
                self.table.encoders.insert(cid.to_owned(), enc);
                res
            }
            "beginRenderPass" => self.exec_begin_render_pass(ev, event_index, ts_override),
            "endRenderPass" => {
                let pid = req_str(ev, "passHandleId", event_index, kind)?;
                if self.table.render_passes.remove(pid).is_some() {
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    ))
                }
            }
            "beginComputePass" => self.exec_begin_compute_pass(ev, event_index, ts_override),
            "endComputePass" => {
                let pid = req_str(ev, "passHandleId", event_index, kind)?;
                if self.table.compute_passes.remove(pid).is_some() {
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing compute pass {pid}"),
                    ))
                }
            }
            "copyBufferToBuffer"
            | "copyBufferToTexture"
            | "copyTextureToBuffer"
            | "copyTextureToTexture" => self.exec_copy(ev, event_index, kind),
            "clearBuffer" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let bid = req_str(ev, "handleId", event_index, kind)?;
                let offset = ev.get("offset").and_then(Value::as_u64).unwrap_or(0);
                let size = ev.get("size").and_then(Value::as_u64);
                let buf = &self
                    .table
                    .buffers
                    .get(bid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {bid}"),
                        )
                    })?
                    .buffer;
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.clear_buffer(buf, offset, size);
                Ok(())
            }
            "resolveQuerySet" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let qid = req_str(ev, "querySetHandleId", event_index, kind)?;
                let did = req_str(ev, "destinationHandleId", event_index, kind)?;
                let first = ev.get("firstQuery").and_then(Value::as_u64).unwrap_or(0) as u32;
                let count = ev.get("queryCount").and_then(Value::as_u64).unwrap_or(0) as u32;
                let dst_offset = ev
                    .get("destinationOffset")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let qs = self.table.query_sets.get(qid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing querySet {qid}"),
                    )
                })?;
                let dst = &self
                    .table
                    .buffers
                    .get(did)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {did}"),
                        )
                    })?
                    .buffer;
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.resolve_query_set(qs, first..(first + count), dst, dst_offset);
                Ok(())
            }
            "pushDebugGroup" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let label = ev.get("groupLabel").and_then(Value::as_str).unwrap_or("");
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.push_debug_group(label);
                Ok(())
            }
            "popDebugGroup" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.pop_debug_group();
                Ok(())
            }
            "insertDebugMarker" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let label = ev.get("markerLabel").and_then(Value::as_str).unwrap_or("");
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.insert_debug_marker(label);
                Ok(())
            }
            "finish" => {
                let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
                let enc = self.table.encoders.remove(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                self.table
                    .command_buffers
                    .insert(cid.to_owned(), enc.finish());
                Ok(())
            }
            "submit" => {
                let arr = ev
                    .get("cmdHandleIds")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            "missing cmdHandleIds",
                        )
                    })?;
                let mut cbs = Vec::with_capacity(arr.len());
                for item in arr {
                    let cid = item.as_str().unwrap_or("");
                    let cb = self.table.command_buffers.remove(cid).ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing command buffer {cid}"),
                        )
                    })?;
                    cbs.push(cb);
                }
                self.queue.submit(cbs);
                Ok(())
            }
            _ => self.exec_pass_command(ev, event_index, kind),
        }
    }

    fn exec_create_render_pipeline(
        &mut self,
        ev: &Value,
        event_index: i64,
    ) -> Result<(), ReplayError> {
        let kind = "createRenderPipeline";
        let id = req_str(ev, "handleId", event_index, kind)?;
        let layout_id = req_str(ev, "layoutHandleId", event_index, kind)?;
        let desc = req_obj(ev, "desc", event_index, kind)?;
        let label = desc.get("label").and_then(Value::as_str);
        let layout = if layout_id == "layout:auto" {
            None
        } else {
            Some(self.table.pipeline_layouts.get(layout_id).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing pipeline layout {layout_id}"),
                )
            })?)
        };

        let vs_id = req_str(ev, "vertexShaderModuleHandleId", event_index, kind)?;
        let vs_module = self.table.shader_modules.get(vs_id).ok_or_else(|| {
            ReplayError::event_failed(
                event_index,
                kind,
                "lookup",
                format!("missing vertex shader module {vs_id}"),
            )
        })?;
        let vertex_obj = desc.get("vertex");
        let vs_entry = vertex_obj
            .and_then(|v| v.get("entryPoint"))
            .and_then(Value::as_str);
        let vs_const_vec = parse_pipeline_constants(vertex_obj.and_then(|v| v.get("constants")));
        let vs_const_refs: Vec<(&str, f64)> =
            vs_const_vec.iter().map(|(k, v)| (k.as_str(), *v)).collect();

        let mut vb_attrs: Vec<Vec<wgpu::VertexAttribute>> = Vec::new();
        let mut vb_meta: Vec<Option<(u64, wgpu::VertexStepMode)>> = Vec::new();
        if let Some(buffers) = vertex_obj
            .and_then(|v| v.get("buffers"))
            .and_then(Value::as_array)
        {
            for b in buffers {
                if b.is_null() {
                    vb_attrs.push(Vec::new());
                    vb_meta.push(None);
                } else {
                    let stride = b.get("arrayStride").and_then(Value::as_u64).unwrap_or(0);
                    let step = match b
                        .get("stepMode")
                        .and_then(Value::as_str)
                        .unwrap_or("vertex")
                    {
                        "instance" => wgpu::VertexStepMode::Instance,
                        _ => wgpu::VertexStepMode::Vertex,
                    };
                    let mut attrs = Vec::new();
                    if let Some(a_arr) = b.get("attributes").and_then(Value::as_array) {
                        for a in a_arr {
                            let fmt_str = a
                                .get("format")
                                .and_then(Value::as_str)
                                .unwrap_or("float32x4");
                            let format = parse_vertex_format(fmt_str).ok_or_else(|| {
                                ReplayError::event_failed(
                                    event_index,
                                    kind,
                                    "create",
                                    format!("unsupported vertex format '{fmt_str}'"),
                                )
                            })?;
                            attrs.push(wgpu::VertexAttribute {
                                format,
                                offset: a.get("offset").and_then(Value::as_u64).unwrap_or(0),
                                shader_location: a
                                    .get("shaderLocation")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0)
                                    as u32,
                            });
                        }
                    }
                    vb_attrs.push(attrs);
                    vb_meta.push(Some((stride, step)));
                }
            }
        }
        let vb_layouts: Vec<Option<wgpu::VertexBufferLayout<'_>>> = vb_meta
            .iter()
            .enumerate()
            .map(|(i, meta)| {
                meta.map(|(stride, step)| wgpu::VertexBufferLayout {
                    array_stride: stride,
                    step_mode: step,
                    attributes: &vb_attrs[i],
                })
            })
            .collect();

        let prim_obj = desc.get("primitive");
        let topology = parse_primitive_topology(
            prim_obj
                .and_then(|p| p.get("topology"))
                .and_then(Value::as_str),
        );
        let strip_index_format = prim_obj
            .and_then(|p| p.get("stripIndexFormat"))
            .and_then(Value::as_str)
            .and_then(parse_index_format);
        let front_face = match prim_obj
            .and_then(|p| p.get("frontFace"))
            .and_then(Value::as_str)
            .unwrap_or("ccw")
        {
            "cw" => wgpu::FrontFace::Cw,
            _ => wgpu::FrontFace::Ccw,
        };
        let cull_mode = match prim_obj
            .and_then(|p| p.get("cullMode"))
            .and_then(Value::as_str)
            .unwrap_or("none")
        {
            "front" => Some(wgpu::Face::Front),
            "back" => Some(wgpu::Face::Back),
            _ => None,
        };
        let unclipped_depth = prim_obj
            .and_then(|p| p.get("unclippedDepth"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let depth_stencil = if let Some(ds) = desc.get("depthStencil").filter(|v| !v.is_null()) {
            let fmt_str = ds.get("format").and_then(Value::as_str).unwrap_or("");
            let format = parse_texture_format(fmt_str).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "create",
                    format!("unsupported depthStencil format '{fmt_str}'"),
                )
            })?;
            Some(wgpu::DepthStencilState {
                format,
                depth_write_enabled: ds.get("depthWriteEnabled").and_then(Value::as_bool),
                depth_compare: ds
                    .get("depthCompare")
                    .and_then(Value::as_str)
                    .and_then(parse_compare_function),
                stencil: wgpu::StencilState {
                    front: parse_stencil_face(ds.get("stencilFront")),
                    back: parse_stencil_face(ds.get("stencilBack")),
                    read_mask: ds
                        .get("stencilReadMask")
                        .and_then(Value::as_u64)
                        .unwrap_or(0xffff_ffff) as u32,
                    write_mask: ds
                        .get("stencilWriteMask")
                        .and_then(Value::as_u64)
                        .unwrap_or(0xffff_ffff) as u32,
                },
                bias: wgpu::DepthBiasState {
                    constant: ds.get("depthBias").and_then(Value::as_i64).unwrap_or(0) as i32,
                    slope_scale: ds
                        .get("depthBiasSlopeScale")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0) as f32,
                    clamp: ds
                        .get("depthBiasClamp")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0) as f32,
                },
            })
        } else {
            None
        };

        let ms_obj = desc.get("multisample");
        let multisample = wgpu::MultisampleState {
            count: ms_obj
                .and_then(|m| m.get("count"))
                .and_then(Value::as_u64)
                .unwrap_or(1) as u32,
            mask: ms_obj
                .and_then(|m| m.get("mask"))
                .and_then(Value::as_u64)
                .unwrap_or(0xffff_ffff),
            alpha_to_coverage_enabled: ms_obj
                .and_then(|m| m.get("alphaToCoverageEnabled"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        };

        let mut fs_const_vec = Vec::new();
        let mut color_targets: Vec<Option<wgpu::ColorTargetState>> = Vec::new();
        let fs_info = if let Some(fs_obj) = desc.get("fragment").filter(|v| !v.is_null()) {
            let fs_id = req_str(ev, "fragmentShaderModuleHandleId", event_index, kind)?;
            let fs_mod = self.table.shader_modules.get(fs_id).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing fragment shader module {fs_id}"),
                )
            })?;
            let ep = fs_obj.get("entryPoint").and_then(Value::as_str);
            fs_const_vec = parse_pipeline_constants(fs_obj.get("constants"));
            if let Some(t_arr) = fs_obj.get("targets").and_then(Value::as_array) {
                for t in t_arr {
                    if t.is_null() {
                        color_targets.push(None);
                    } else {
                        let fmt_str = t.get("format").and_then(Value::as_str).unwrap_or("");
                        let format = parse_texture_format(fmt_str).ok_or_else(|| {
                            ReplayError::event_failed(
                                event_index,
                                kind,
                                "create",
                                format!("unsupported color target format '{fmt_str}'"),
                            )
                        })?;
                        let blend =
                            t.get("blend")
                                .filter(|b| !b.is_null())
                                .map(|b| wgpu::BlendState {
                                    color: parse_blend_component(
                                        b.get("color"),
                                        wgpu::BlendFactor::Zero,
                                    ),
                                    alpha: parse_blend_component(
                                        b.get("alpha"),
                                        wgpu::BlendFactor::Zero,
                                    ),
                                });
                        let write_mask = wgpu::ColorWrites::from_bits_truncate(
                            (t.get("writeMask").and_then(Value::as_u64).unwrap_or(0x0f) as u32)
                                & 0x0f,
                        );
                        color_targets.push(Some(wgpu::ColorTargetState {
                            format,
                            blend,
                            write_mask,
                        }));
                    }
                }
            }
            Some((fs_mod, ep))
        } else {
            None
        };
        let fs_const_refs: Vec<(&str, f64)> =
            fs_const_vec.iter().map(|(k, v)| (k.as_str(), *v)).collect();

        let rp = self
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label,
                layout,
                vertex: wgpu::VertexState {
                    module: vs_module,
                    entry_point: vs_entry,
                    compilation_options: wgpu::PipelineCompilationOptions {
                        constants: &vs_const_refs,
                        zero_initialize_workgroup_memory: true,
                    },
                    buffers: &vb_layouts,
                },
                primitive: wgpu::PrimitiveState {
                    topology,
                    strip_index_format,
                    front_face,
                    cull_mode,
                    unclipped_depth,
                    polygon_mode: wgpu::PolygonMode::Fill,
                    conservative: false,
                },
                depth_stencil,
                multisample,
                fragment: fs_info.map(|(fs_mod, ep)| wgpu::FragmentState {
                    module: fs_mod,
                    entry_point: ep,
                    compilation_options: wgpu::PipelineCompilationOptions {
                        constants: &fs_const_refs,
                        zero_initialize_workgroup_memory: true,
                    },
                    targets: &color_targets,
                }),
                multiview_mask: None,
                cache: None,
            });
        self.table.render_pipelines.insert(id.to_owned(), rp);
        Ok(())
    }

    fn exec_create_bind_group(&mut self, ev: &Value, event_index: i64) -> Result<(), ReplayError> {
        let kind = "createBindGroup";
        let id = req_str(ev, "handleId", event_index, kind)?;
        let layout_id = req_str(ev, "layoutHandleId", event_index, kind)?;
        let layout = self
            .table
            .bind_group_layouts
            .get(layout_id)
            .ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing bind group layout {layout_id}"),
                )
            })?;
        let entries_arr = ev.get("entries").and_then(Value::as_array).ok_or_else(|| {
            ReplayError::event_failed(event_index, kind, "lookup", "missing entries")
        })?;
        let handle_arr = ev
            .get("resourceHandleIds")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                ReplayError::event_failed(event_index, kind, "lookup", "missing resourceHandleIds")
            })?;

        let mut view_arrays: Vec<(usize, Vec<&wgpu::TextureView>)> = Vec::new();
        for (idx, item) in entries_arr.iter().enumerate() {
            if item.get("resourceKind").and_then(Value::as_str) == Some("textureViewArray") {
                let ids = item
                    .get("viewHandleIds")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            "missing viewHandleIds for textureViewArray",
                        )
                    })?;
                let mut views = Vec::with_capacity(ids.len());
                for vid_val in ids {
                    let vid = vid_val.as_str().ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            "non-string handleId in textureViewArray",
                        )
                    })?;
                    let view = self.table.texture_views.get(vid).ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing textureView {vid} in textureViewArray"),
                        )
                    })?;
                    views.push(&view.view);
                }
                view_arrays.push((idx, views));
            }
        }

        let mut entries = Vec::with_capacity(entries_arr.len());
        for (idx, item) in entries_arr.iter().enumerate() {
            let binding = item.get("binding").and_then(Value::as_u64).unwrap_or(0) as u32;
            let rkind = item
                .get("resourceKind")
                .and_then(Value::as_str)
                .unwrap_or("");
            if rkind == "textureViewArray" {
                let (_, views) = view_arrays.iter().find(|(i, _)| *i == idx).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        "missing resolved textureViewArray",
                    )
                })?;
                entries.push(wgpu::BindGroupEntry {
                    binding,
                    resource: wgpu::BindingResource::TextureViewArray(views.as_slice()),
                });
                continue;
            }
            let rid = handle_arr.get(idx).and_then(Value::as_str).ok_or_else(|| {
                ReplayError::event_failed(event_index, kind, "lookup", "missing resourceHandleId")
            })?;

            let resource = match rkind {
                "buffer" => {
                    let rec = self.table.buffers.get(rid).ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {rid}"),
                        )
                    })?;
                    let offset = item
                        .get("bufferOffset")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let size = item
                        .get("bufferSize")
                        .and_then(Value::as_u64)
                        .or_else(|| {
                            // Clamp binding to logical buffer size when alloc_size was rounded up to 4B.
                            let rem = rec.size.saturating_sub(offset);
                            if rem > 0 && rec.buffer.size() > rec.size {
                                Some(rem)
                            } else {
                                None
                            }
                        })
                        .and_then(std::num::NonZeroU64::new);
                    wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &rec.buffer,
                        offset,
                        size,
                    })
                }
                "sampler" => {
                    let samp = self.table.samplers.get(rid).ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing sampler {rid}"),
                        )
                    })?;
                    wgpu::BindingResource::Sampler(samp)
                }
                "textureView" => {
                    let view = self.table.texture_views.get(rid).ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing textureView {rid}"),
                        )
                    })?;
                    wgpu::BindingResource::TextureView(&view.view)
                }
                "accelerationStructure" => {
                    let tlas = self.table.tlas.get(rid).ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing tlas {rid}"),
                        )
                    })?;
                    wgpu::BindingResource::AccelerationStructure(&tlas.tlas)
                }
                other => {
                    return Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("unsupported bind group resourceKind '{other}'"),
                    ));
                }
            };
            entries.push(wgpu::BindGroupEntry { binding, resource });
        }

        let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout,
            entries: &entries,
        });
        self.table.bind_groups.insert(id.to_owned(), bg);
        Ok(())
    }

    fn encode_as_build(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        blas_builds: &[Value],
        tlas_builds: &[Value],
        event_index: i64,
        kind: &str,
    ) -> Result<(), ReplayError> {
        // Populate TLAS instance slots first before borrowing immutable BLAS references.
        for tb in tlas_builds {
            let tid = req_str(tb, "tlasHandleId", event_index, kind)?;
            let instances = tb
                .get("instances")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    ReplayError::event_failed(event_index, kind, "encode", "missing tlas instances")
                })?;
            let mut built_instances: Vec<Option<wgpu::TlasInstance>> =
                Vec::with_capacity(instances.len());
            for inst in instances {
                let bid = req_str(inst, "blasHandleId", event_index, kind)?;
                let blas_rec = self.table.blas.get(bid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing blas {bid}"),
                    )
                })?;
                let tf_arr = inst
                    .get("transform")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        ReplayError::event_failed(event_index, kind, "encode", "missing transform")
                    })?;
                if tf_arr.len() < 12 {
                    return Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "encode",
                        "tlas transform requires 12 numbers",
                    ));
                }
                let mut transform = [0.0f32; 12];
                for (i, v) in tf_arr.iter().take(12).enumerate() {
                    transform[i] = v.as_f64().unwrap_or(0.0) as f32;
                }
                let custom_index =
                    inst.get("customIndex").and_then(Value::as_u64).unwrap_or(0) as u32;
                let mask = (inst.get("mask").and_then(Value::as_u64).unwrap_or(0xff) & 0xff) as u8;
                built_instances.push(Some(wgpu::TlasInstance::new(
                    &blas_rec.blas,
                    transform,
                    custom_index,
                    mask,
                )));
            }
            let tlas_rec = self.table.tlas.get_mut(tid).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing tlas {tid}"),
                )
            })?;
            let max_slots = tlas_rec.max_instances as usize;
            for slot in 0..max_slots {
                tlas_rec.tlas[slot] = built_instances.get(slot).cloned().flatten();
            }
        }

        let mut blas_entries = Vec::with_capacity(blas_builds.len());
        for bb in blas_builds {
            let bid = req_str(bb, "blasHandleId", event_index, kind)?;
            let blas_rec = self.table.blas.get(bid).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing blas {bid}"),
                )
            })?;
            let geoms = bb
                .get("geometries")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "encode",
                        "missing blas geometries",
                    )
                })?;
            if geoms.len() != blas_rec.sizes.len() {
                return Err(ReplayError::event_failed(
                    event_index,
                    kind,
                    "encode",
                    format!(
                        "blas {bid} build geometry count {} differs from creation {}",
                        geoms.len(),
                        blas_rec.sizes.len()
                    ),
                ));
            }
            let mut tri_geoms = Vec::with_capacity(geoms.len());
            for (g, size_desc) in geoms.iter().zip(&blas_rec.sizes) {
                let vbid = req_str(g, "vertexBufferHandleId", event_index, kind)?;
                let vb = &self
                    .table
                    .buffers
                    .get(vbid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {vbid}"),
                        )
                    })?
                    .buffer;
                let first_vertex = g.get("firstVertex").and_then(Value::as_u64).unwrap_or(0) as u32;
                let vertex_stride = g.get("vertexStride").and_then(Value::as_u64).unwrap_or(12);
                let (index_buffer, first_index) =
                    if let Some(idx_obj) = g.get("index").filter(|v| !v.is_null()) {
                        let ibid = req_str(idx_obj, "bufferHandleId", event_index, kind)?;
                        let ib = &self
                            .table
                            .buffers
                            .get(ibid)
                            .ok_or_else(|| {
                                ReplayError::event_failed(
                                    event_index,
                                    kind,
                                    "lookup",
                                    format!("missing index buffer {ibid}"),
                                )
                            })?
                            .buffer;
                        let fi = idx_obj
                            .get("firstIndex")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as u32;
                        (Some(ib), Some(fi))
                    } else {
                        (None, None)
                    };
                tri_geoms.push(wgpu::BlasTriangleGeometry {
                    size: size_desc,
                    vertex_buffer: vb,
                    first_vertex,
                    vertex_stride,
                    index_buffer,
                    first_index,
                    transform_buffer: None,
                    transform_buffer_offset: None,
                });
            }
            blas_entries.push(wgpu::BlasBuildEntry {
                blas: &blas_rec.blas,
                geometry: wgpu::BlasGeometries::TriangleGeometries(tri_geoms),
            });
        }

        let mut tlas_refs = Vec::with_capacity(tlas_builds.len());
        for tb in tlas_builds {
            let tid = req_str(tb, "tlasHandleId", event_index, kind)?;
            let tlas_rec = self.table.tlas.get(tid).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing tlas {tid}"),
                )
            })?;
            tlas_refs.push(&tlas_rec.tlas);
        }

        encoder.build_acceleration_structures(blas_entries.iter(), tlas_refs);
        Ok(())
    }

    fn exec_begin_render_pass(
        &mut self,
        ev: &Value,
        event_index: i64,
        ts_override: Option<(&wgpu::QuerySet, u32, u32)>,
    ) -> Result<(), ReplayError> {
        let kind = "beginRenderPass";
        let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
        let pid = req_str(ev, "passHandleId", event_index, kind)?;
        let desc = req_obj(ev, "desc", event_index, kind)?;
        let label = desc.get("label").and_then(Value::as_str);

        let color_descs = desc
            .get("colorAttachments")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                ReplayError::event_failed(event_index, kind, "encode", "missing colorAttachments")
            })?;
        let view_ids = ev
            .get("colorAttachmentViewHandleIds")
            .and_then(Value::as_array);
        let resolve_ids = ev
            .get("colorAttachmentResolveTargetHandleIds")
            .and_then(Value::as_array);

        let mut color_attachments = Vec::with_capacity(color_descs.len());
        for (i, ca) in color_descs.iter().enumerate() {
            if ca.is_null() {
                color_attachments.push(None);
                continue;
            }
            let vid = view_ids
                .and_then(|arr| arr.get(i))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        "missing color attachment view id",
                    )
                })?;
            let view = &self
                .table
                .texture_views
                .get(vid)
                .ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing view {vid}"),
                    )
                })?
                .view;
            let resolve_target = match resolve_ids
                .and_then(|arr| arr.get(i))
                .and_then(Value::as_str)
            {
                Some(rid) => Some(
                    &self
                        .table
                        .texture_views
                        .get(rid)
                        .ok_or_else(|| {
                            ReplayError::event_failed(
                                event_index,
                                kind,
                                "lookup",
                                format!("missing resolve view {rid}"),
                            )
                        })?
                        .view,
                ),
                None => None,
            };
            let load = match ca.get("loadOp").and_then(Value::as_str).unwrap_or("load") {
                "clear" => wgpu::LoadOp::Clear(parse_color(ca.get("clearValue"))),
                _ => wgpu::LoadOp::Load,
            };
            let store = match ca.get("storeOp").and_then(Value::as_str).unwrap_or("store") {
                "discard" => wgpu::StoreOp::Discard,
                _ => wgpu::StoreOp::Store,
            };
            let depth_slice = ca
                .get("depthSlice")
                .and_then(Value::as_u64)
                .map(|v| v as u32);
            color_attachments.push(Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice,
                resolve_target,
                ops: wgpu::Operations { load, store },
            }));
        }

        let depth_stencil_attachment =
            if let Some(dsa) = desc.get("depthStencilAttachment").filter(|v| !v.is_null()) {
                let dvid = req_str(ev, "depthStencilViewHandleId", event_index, kind)?;
                let dview = &self
                    .table
                    .texture_views
                    .get(dvid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing depth view {dvid}"),
                        )
                    })?
                    .view;
                let depth_ops =
                    if dsa.get("depthLoadOp").is_some() || dsa.get("depthStoreOp").is_some() {
                        let load = match dsa
                            .get("depthLoadOp")
                            .and_then(Value::as_str)
                            .unwrap_or("load")
                        {
                            "clear" => wgpu::LoadOp::Clear(
                                dsa.get("depthClearValue")
                                    .and_then(Value::as_f64)
                                    .unwrap_or(1.0) as f32,
                            ),
                            _ => wgpu::LoadOp::Load,
                        };
                        let store = match dsa
                            .get("depthStoreOp")
                            .and_then(Value::as_str)
                            .unwrap_or("store")
                        {
                            "discard" => wgpu::StoreOp::Discard,
                            _ => wgpu::StoreOp::Store,
                        };
                        Some(wgpu::Operations { load, store })
                    } else {
                        None
                    };
                let stencil_ops =
                    if dsa.get("stencilLoadOp").is_some() || dsa.get("stencilStoreOp").is_some() {
                        let load = match dsa
                            .get("stencilLoadOp")
                            .and_then(Value::as_str)
                            .unwrap_or("load")
                        {
                            "clear" => wgpu::LoadOp::Clear(
                                dsa.get("stencilClearValue")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0) as u32,
                            ),
                            _ => wgpu::LoadOp::Load,
                        };
                        let store = match dsa
                            .get("stencilStoreOp")
                            .and_then(Value::as_str)
                            .unwrap_or("store")
                        {
                            "discard" => wgpu::StoreOp::Discard,
                            _ => wgpu::StoreOp::Store,
                        };
                        Some(wgpu::Operations { load, store })
                    } else {
                        None
                    };
                Some(wgpu::RenderPassDepthStencilAttachment {
                    view: dview,
                    depth_ops,
                    stencil_ops,
                })
            } else {
                None
            };

        let occlusion_query_set = match ev.get("occlusionQuerySetHandleId").and_then(Value::as_str)
        {
            Some(qid) => Some(self.table.query_sets.get(qid).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing occlusion querySet {qid}"),
                )
            })?),
            None => None,
        };

        let timestamp_writes = if let Some((qs, begin_idx, end_idx)) = ts_override {
            Some(wgpu::RenderPassTimestampWrites {
                query_set: qs,
                beginning_of_pass_write_index: Some(begin_idx),
                end_of_pass_write_index: Some(end_idx),
            })
        } else if let Some(tw) = desc.get("timestampWrites").filter(|v| !v.is_null()) {
            let qid = req_str(ev, "timestampQuerySetHandleId", event_index, kind)?;
            let qs = self.table.query_sets.get(qid).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing timestamp querySet {qid}"),
                )
            })?;
            Some(wgpu::RenderPassTimestampWrites {
                query_set: qs,
                beginning_of_pass_write_index: tw
                    .get("beginningOfPassWriteIndex")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32),
                end_of_pass_write_index: tw
                    .get("endOfPassWriteIndex")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32),
            })
        } else {
            None
        };

        let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
            ReplayError::event_failed(
                event_index,
                kind,
                "lookup",
                format!("missing encoder {cid}"),
            )
        })?;
        let rpass = enc
            .begin_render_pass(&wgpu::RenderPassDescriptor {
                label,
                color_attachments: &color_attachments,
                depth_stencil_attachment,
                timestamp_writes,
                occlusion_query_set,
                multiview_mask: None,
            })
            .forget_lifetime();
        self.table.render_passes.insert(pid.to_owned(), rpass);
        Ok(())
    }

    fn exec_begin_compute_pass(
        &mut self,
        ev: &Value,
        event_index: i64,
        ts_override: Option<(&wgpu::QuerySet, u32, u32)>,
    ) -> Result<(), ReplayError> {
        let kind = "beginComputePass";
        let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
        let pid = req_str(ev, "passHandleId", event_index, kind)?;
        let desc = ev.get("desc");
        let label = desc.and_then(|d| d.get("label")).and_then(Value::as_str);

        let timestamp_writes = if let Some((qs, begin_idx, end_idx)) = ts_override {
            Some(wgpu::ComputePassTimestampWrites {
                query_set: qs,
                beginning_of_pass_write_index: Some(begin_idx),
                end_of_pass_write_index: Some(end_idx),
            })
        } else if let Some(tw) = desc
            .and_then(|d| d.get("timestampWrites"))
            .filter(|v| !v.is_null())
        {
            let qid = req_str(ev, "timestampQuerySetHandleId", event_index, kind)?;
            let qs = self.table.query_sets.get(qid).ok_or_else(|| {
                ReplayError::event_failed(
                    event_index,
                    kind,
                    "lookup",
                    format!("missing timestamp querySet {qid}"),
                )
            })?;
            Some(wgpu::ComputePassTimestampWrites {
                query_set: qs,
                beginning_of_pass_write_index: tw
                    .get("beginningOfPassWriteIndex")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32),
                end_of_pass_write_index: tw
                    .get("endOfPassWriteIndex")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32),
            })
        } else {
            None
        };

        let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
            ReplayError::event_failed(
                event_index,
                kind,
                "lookup",
                format!("missing encoder {cid}"),
            )
        })?;
        let cpass = enc
            .begin_compute_pass(&wgpu::ComputePassDescriptor {
                label,
                timestamp_writes,
            })
            .forget_lifetime();
        self.table.compute_passes.insert(pid.to_owned(), cpass);
        Ok(())
    }

    fn exec_copy(&mut self, ev: &Value, event_index: i64, kind: &str) -> Result<(), ReplayError> {
        let cid = req_str(ev, "cmdHandleId", event_index, kind)?;
        match kind {
            "copyBufferToBuffer" => {
                let sid = req_str(ev, "sourceHandleId", event_index, kind)?;
                let did = req_str(ev, "destinationHandleId", event_index, kind)?;
                let src_off = ev.get("sourceOffset").and_then(Value::as_u64).unwrap_or(0);
                let dst_off = ev
                    .get("destinationOffset")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let size = ev.get("size").and_then(Value::as_u64).unwrap_or(0);
                let src = &self
                    .table
                    .buffers
                    .get(sid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {sid}"),
                        )
                    })?
                    .buffer;
                let dst = &self
                    .table
                    .buffers
                    .get(did)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {did}"),
                        )
                    })?
                    .buffer;
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.copy_buffer_to_buffer(src, src_off, dst, dst_off, size);
                Ok(())
            }
            "copyBufferToTexture" => {
                let src_obj = req_obj(ev, "source", event_index, kind)?;
                let dst_obj = req_obj(ev, "destination", event_index, kind)?;
                let bid = req_str(src_obj, "bufferHandleId", event_index, kind)?;
                let tid = req_str(dst_obj, "textureHandleId", event_index, kind)?;
                let copy_size = ev
                    .get("copySize")
                    .and_then(parse_extent_3d)
                    .ok_or_else(|| {
                        ReplayError::event_failed(event_index, kind, "encode", "invalid copySize")
                    })?;
                let buf = &self
                    .table
                    .buffers
                    .get(bid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {bid}"),
                        )
                    })?
                    .buffer;
                let tex = &self
                    .table
                    .textures
                    .get(tid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing texture {tid}"),
                        )
                    })?
                    .texture;
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.copy_buffer_to_texture(
                    wgpu::TexelCopyBufferInfo {
                        buffer: buf,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: src_obj.get("offset").and_then(Value::as_u64).unwrap_or(0),
                            bytes_per_row: src_obj
                                .get("bytesPerRow")
                                .and_then(Value::as_u64)
                                .map(|v| v as u32),
                            rows_per_image: src_obj
                                .get("rowsPerImage")
                                .and_then(Value::as_u64)
                                .map(|v| v as u32),
                        },
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: tex,
                        mip_level: dst_obj.get("mipLevel").and_then(Value::as_u64).unwrap_or(0)
                            as u32,
                        origin: parse_origin_3d(dst_obj.get("origin")),
                        aspect: parse_texture_aspect(dst_obj.get("aspect").and_then(Value::as_str)),
                    },
                    copy_size,
                );
                Ok(())
            }
            "copyTextureToBuffer" => {
                let src_obj = req_obj(ev, "source", event_index, kind)?;
                let dst_obj = req_obj(ev, "destination", event_index, kind)?;
                let tid = req_str(src_obj, "textureHandleId", event_index, kind)?;
                let bid = req_str(dst_obj, "bufferHandleId", event_index, kind)?;
                let copy_size = ev
                    .get("copySize")
                    .and_then(parse_extent_3d)
                    .ok_or_else(|| {
                        ReplayError::event_failed(event_index, kind, "encode", "invalid copySize")
                    })?;
                let tex = &self
                    .table
                    .textures
                    .get(tid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing texture {tid}"),
                        )
                    })?
                    .texture;
                let buf = &self
                    .table
                    .buffers
                    .get(bid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {bid}"),
                        )
                    })?
                    .buffer;
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.copy_texture_to_buffer(
                    wgpu::TexelCopyTextureInfo {
                        texture: tex,
                        mip_level: src_obj.get("mipLevel").and_then(Value::as_u64).unwrap_or(0)
                            as u32,
                        origin: parse_origin_3d(src_obj.get("origin")),
                        aspect: parse_texture_aspect(src_obj.get("aspect").and_then(Value::as_str)),
                    },
                    wgpu::TexelCopyBufferInfo {
                        buffer: buf,
                        layout: wgpu::TexelCopyBufferLayout {
                            offset: dst_obj.get("offset").and_then(Value::as_u64).unwrap_or(0),
                            bytes_per_row: dst_obj
                                .get("bytesPerRow")
                                .and_then(Value::as_u64)
                                .map(|v| v as u32),
                            rows_per_image: dst_obj
                                .get("rowsPerImage")
                                .and_then(Value::as_u64)
                                .map(|v| v as u32),
                        },
                    },
                    copy_size,
                );
                Ok(())
            }
            "copyTextureToTexture" => {
                let src_obj = req_obj(ev, "source", event_index, kind)?;
                let dst_obj = req_obj(ev, "destination", event_index, kind)?;
                let stid = req_str(src_obj, "textureHandleId", event_index, kind)?;
                let dtid = req_str(dst_obj, "textureHandleId", event_index, kind)?;
                let copy_size = ev
                    .get("copySize")
                    .and_then(parse_extent_3d)
                    .ok_or_else(|| {
                        ReplayError::event_failed(event_index, kind, "encode", "invalid copySize")
                    })?;
                let stex = &self
                    .table
                    .textures
                    .get(stid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing texture {stid}"),
                        )
                    })?
                    .texture;
                let dtex = &self
                    .table
                    .textures
                    .get(dtid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing texture {dtid}"),
                        )
                    })?
                    .texture;
                let enc = self.table.encoders.get_mut(cid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing encoder {cid}"),
                    )
                })?;
                enc.copy_texture_to_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: stex,
                        mip_level: src_obj.get("mipLevel").and_then(Value::as_u64).unwrap_or(0)
                            as u32,
                        origin: parse_origin_3d(src_obj.get("origin")),
                        aspect: parse_texture_aspect(src_obj.get("aspect").and_then(Value::as_str)),
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: dtex,
                        mip_level: dst_obj.get("mipLevel").and_then(Value::as_u64).unwrap_or(0)
                            as u32,
                        origin: parse_origin_3d(dst_obj.get("origin")),
                        aspect: parse_texture_aspect(dst_obj.get("aspect").and_then(Value::as_str)),
                    },
                    copy_size,
                );
                Ok(())
            }
            _ => unreachable!(),
        }
    }

    fn exec_pass_command(
        &mut self,
        ev: &Value,
        event_index: i64,
        kind: &str,
    ) -> Result<(), ReplayError> {
        let pid = req_str(ev, "passHandleId", event_index, kind)?;
        match kind {
            "setPipeline" => {
                let pipe_id = req_str(ev, "pipelineHandleId", event_index, kind)?;
                let pipe = self.table.render_pipelines.get(pipe_id).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pipeline {pipe_id}"),
                    )
                })?;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.set_pipeline(pipe);
                Ok(())
            }
            "setComputePipeline" => {
                let pipe_id = req_str(ev, "pipelineHandleId", event_index, kind)?;
                let pipe = self.table.compute_pipelines.get(pipe_id).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing compute pipeline {pipe_id}"),
                    )
                })?;
                let cpass = self.table.compute_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing compute pass {pid}"),
                    )
                })?;
                cpass.set_pipeline(pipe);
                Ok(())
            }
            "setBindGroup" => {
                let index = ev.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;
                let bg_id = req_str(ev, "bindGroupHandleId", event_index, kind)?;
                let bg = self.table.bind_groups.get(bg_id).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing bind group {bg_id}"),
                    )
                })?;
                let mut dyn_offs = Vec::new();
                if let Some(arr) = ev.get("dynamicOffsets").and_then(Value::as_array) {
                    for o in arr {
                        dyn_offs.push(o.as_u64().unwrap_or(0) as u32);
                    }
                }
                if let Some(rpass) = self.table.render_passes.get_mut(pid) {
                    rpass.set_bind_group(index, Some(bg), &dyn_offs);
                    Ok(())
                } else if let Some(cpass) = self.table.compute_passes.get_mut(pid) {
                    cpass.set_bind_group(index, Some(bg), &dyn_offs);
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing pass {pid}"),
                    ))
                }
            }
            "setVertexBuffer" => {
                let slot = ev.get("slot").and_then(Value::as_u64).unwrap_or(0) as u32;
                let bid = req_str(ev, "bufferHandleId", event_index, kind)?;
                let rec = self.table.buffers.get(bid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing buffer {bid}"),
                    )
                })?;
                let offset = ev.get("offset").and_then(Value::as_u64).unwrap_or(0);
                let end = match ev.get("size").and_then(Value::as_u64) {
                    Some(sz) => offset + sz,
                    None => rec.size,
                }
                .min(rec.buffer.size());
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.set_vertex_buffer(slot, rec.buffer.slice(offset..end));
                Ok(())
            }
            "setIndexBuffer" => {
                let bid = req_str(ev, "bufferHandleId", event_index, kind)?;
                let rec = self.table.buffers.get(bid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing buffer {bid}"),
                    )
                })?;
                let fmt_str = ev.get("format").and_then(Value::as_str).unwrap_or("uint32");
                let format = parse_index_format(fmt_str).unwrap_or(wgpu::IndexFormat::Uint32);
                let offset = ev.get("offset").and_then(Value::as_u64).unwrap_or(0);
                let end = match ev.get("size").and_then(Value::as_u64) {
                    Some(sz) => offset + sz,
                    None => rec.size,
                }
                .min(rec.buffer.size());
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.set_index_buffer(rec.buffer.slice(offset..end), format);
                Ok(())
            }
            "draw" => {
                let vc = ev.get("vertexCount").and_then(Value::as_u64).unwrap_or(0) as u32;
                let ic = ev.get("instanceCount").and_then(Value::as_u64).unwrap_or(1) as u32;
                let fv = ev.get("firstVertex").and_then(Value::as_u64).unwrap_or(0) as u32;
                let fi = ev.get("firstInstance").and_then(Value::as_u64).unwrap_or(0) as u32;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.draw(fv..(fv + vc), fi..(fi + ic));
                Ok(())
            }
            "drawIndexed" => {
                let icnt = ev.get("indexCount").and_then(Value::as_u64).unwrap_or(0) as u32;
                let inst = ev.get("instanceCount").and_then(Value::as_u64).unwrap_or(1) as u32;
                let findex = ev.get("firstIndex").and_then(Value::as_u64).unwrap_or(0) as u32;
                let base_v = ev.get("baseVertex").and_then(Value::as_i64).unwrap_or(0) as i32;
                let finst = ev.get("firstInstance").and_then(Value::as_u64).unwrap_or(0) as u32;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.draw_indexed(findex..(findex + icnt), base_v, finst..(finst + inst));
                Ok(())
            }
            "drawIndirect" | "drawIndexedIndirect" => {
                let bid = req_str(ev, "indirectBufferHandleId", event_index, kind)?;
                let off = ev
                    .get("indirectOffset")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let buf = &self
                    .table
                    .buffers
                    .get(bid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {bid}"),
                        )
                    })?
                    .buffer;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                if kind == "drawIndirect" {
                    rpass.draw_indirect(buf, off);
                } else {
                    rpass.draw_indexed_indirect(buf, off);
                }
                Ok(())
            }
            "setViewport" => {
                let x = ev.get("x").and_then(Value::as_f64).unwrap_or(0.0) as f32;
                let y = ev.get("y").and_then(Value::as_f64).unwrap_or(0.0) as f32;
                let w = ev.get("w").and_then(Value::as_f64).unwrap_or(0.0) as f32;
                let h = ev.get("h").and_then(Value::as_f64).unwrap_or(0.0) as f32;
                let min_d = ev.get("minDepth").and_then(Value::as_f64).unwrap_or(0.0) as f32;
                let max_d = ev.get("maxDepth").and_then(Value::as_f64).unwrap_or(1.0) as f32;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.set_viewport(x, y, w, h, min_d, max_d);
                Ok(())
            }
            "setScissorRect" => {
                let x = ev.get("x").and_then(Value::as_u64).unwrap_or(0) as u32;
                let y = ev.get("y").and_then(Value::as_u64).unwrap_or(0) as u32;
                let w = ev.get("w").and_then(Value::as_u64).unwrap_or(0) as u32;
                let h = ev.get("h").and_then(Value::as_u64).unwrap_or(0) as u32;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.set_scissor_rect(x, y, w, h);
                Ok(())
            }
            "setStencilReference" => {
                let reference = ev.get("reference").and_then(Value::as_u64).unwrap_or(0) as u32;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.set_stencil_reference(reference);
                Ok(())
            }
            "setBlendConstant" => {
                let color = parse_color(ev.get("color"));
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.set_blend_constant(color);
                Ok(())
            }
            "resetRenderState" => {
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.execute_bundles(std::iter::empty());
                Ok(())
            }
            "beginOcclusionQuery" => {
                let qi = ev.get("queryIndex").and_then(Value::as_u64).unwrap_or(0) as u32;
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.begin_occlusion_query(qi);
                Ok(())
            }
            "endOcclusionQuery" => {
                let rpass = self.table.render_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing render pass {pid}"),
                    )
                })?;
                rpass.end_occlusion_query();
                Ok(())
            }
            "passPushDebugGroup" => {
                let label = ev.get("groupLabel").and_then(Value::as_str).unwrap_or("");
                if let Some(rpass) = self.table.render_passes.get_mut(pid) {
                    rpass.push_debug_group(label);
                    Ok(())
                } else if let Some(cpass) = self.table.compute_passes.get_mut(pid) {
                    cpass.push_debug_group(label);
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing pass {pid}"),
                    ))
                }
            }
            "passPopDebugGroup" => {
                if let Some(rpass) = self.table.render_passes.get_mut(pid) {
                    rpass.pop_debug_group();
                    Ok(())
                } else if let Some(cpass) = self.table.compute_passes.get_mut(pid) {
                    cpass.pop_debug_group();
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing pass {pid}"),
                    ))
                }
            }
            "passInsertDebugMarker" => {
                let label = ev.get("markerLabel").and_then(Value::as_str).unwrap_or("");
                if let Some(rpass) = self.table.render_passes.get_mut(pid) {
                    rpass.insert_debug_marker(label);
                    Ok(())
                } else if let Some(cpass) = self.table.compute_passes.get_mut(pid) {
                    cpass.insert_debug_marker(label);
                    Ok(())
                } else {
                    Err(ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing pass {pid}"),
                    ))
                }
            }
            "dispatchWorkgroups" => {
                let x = ev.get("x").and_then(Value::as_u64).unwrap_or(1) as u32;
                let y = ev.get("y").and_then(Value::as_u64).unwrap_or(1) as u32;
                let z = ev.get("z").and_then(Value::as_u64).unwrap_or(1) as u32;
                let cpass = self.table.compute_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing compute pass {pid}"),
                    )
                })?;
                cpass.dispatch_workgroups(x, y, z);
                Ok(())
            }
            "dispatchWorkgroupsIndirect" => {
                let bid = req_str(ev, "indirectBufferHandleId", event_index, kind)?;
                let off = ev
                    .get("indirectOffset")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let buf = &self
                    .table
                    .buffers
                    .get(bid)
                    .ok_or_else(|| {
                        ReplayError::event_failed(
                            event_index,
                            kind,
                            "lookup",
                            format!("missing buffer {bid}"),
                        )
                    })?
                    .buffer;
                let cpass = self.table.compute_passes.get_mut(pid).ok_or_else(|| {
                    ReplayError::event_failed(
                        event_index,
                        kind,
                        "lookup",
                        format!("missing compute pass {pid}"),
                    )
                })?;
                cpass.dispatch_workgroups_indirect(buf, off);
                Ok(())
            }
            other => Err(ReplayError::event_failed(
                event_index,
                other,
                "lookup",
                format!("event kind '{other}' has no native replay executor"),
            )),
        }
    }
}

fn req_str<'a>(
    obj: &'a Value,
    key: &str,
    event_index: i64,
    kind: &str,
) -> Result<&'a str, ReplayError> {
    obj.get(key).and_then(Value::as_str).ok_or_else(|| {
        ReplayError::event_failed(
            event_index,
            kind,
            "lookup",
            format!("missing string field '{key}'"),
        )
    })
}

fn req_obj<'a>(
    obj: &'a Value,
    key: &str,
    event_index: i64,
    kind: &str,
) -> Result<&'a Value, ReplayError> {
    obj.get(key).filter(|v| v.is_object()).ok_or_else(|| {
        ReplayError::event_failed(
            event_index,
            kind,
            "lookup",
            format!("missing object field '{key}'"),
        )
    })
}

fn parse_pipeline_constants(val: Option<&Value>) -> Vec<(String, f64)> {
    let Some(obj) = val.and_then(Value::as_object) else {
        return Vec::new();
    };
    obj.iter()
        .filter_map(|(k, v)| v.as_f64().map(|f| (k.clone(), f)))
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn seed_depth32_initial_data(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    seed_depth: &mut Option<SeedDepthPipeline>,
    texture: &wgpu::Texture,
    width: u32,
    height: u32,
    layers: u32,
    mips: u32,
    bytes: &[u8],
    layout: &forgeax_rhi_tape_recorder::texel_layout::TextureLayout,
    ev_idx: i64,
) -> Result<(), ReplayError> {
    if seed_depth.is_none() {
        *seed_depth = Some(SeedDepthPipeline::new(device));
    }
    let helper = seed_depth.as_ref().unwrap();
    let upload = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("rhi-tape-replayer.seed-depth.upload"),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: layers,
        },
        mip_level_count: mips,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::R32Float,
        usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
        label: Some("rhi-tape-replayer.seed-depth.enc"),
    });
    for sub in &layout.slices {
        let sub_bytes = &bytes[sub.byte_offset..sub.byte_offset + sub.byte_length];
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &upload,
                mip_level: sub.mip,
                origin: wgpu::Origin3d {
                    x: 0,
                    y: 0,
                    z: sub.layer,
                },
                aspect: wgpu::TextureAspect::All,
            },
            sub_bytes,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(sub.width * 4),
                rows_per_image: Some(sub.height),
            },
            wgpu::Extent3d {
                width: sub.width,
                height: sub.height,
                depth_or_array_layers: 1,
            },
        );
        let src_view = upload.create_view(&wgpu::TextureViewDescriptor {
            label: None,
            format: None,
            dimension: Some(wgpu::TextureViewDimension::D2),
            usage: None,
            aspect: wgpu::TextureAspect::All,
            base_mip_level: sub.mip,
            mip_level_count: Some(1),
            base_array_layer: sub.layer,
            array_layer_count: Some(1),
        });
        let dst_view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: None,
            format: None,
            dimension: Some(wgpu::TextureViewDimension::D2),
            usage: None,
            aspect: wgpu::TextureAspect::DepthOnly,
            base_mip_level: sub.mip,
            mip_level_count: Some(1),
            base_array_layer: sub.layer,
            array_layer_count: Some(1),
        });
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &helper.bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(&src_view),
            }],
        });
        let mut rpass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: None,
            color_attachments: &[],
            depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                view: &dst_view,
                depth_ops: Some(wgpu::Operations {
                    load: wgpu::LoadOp::Clear(0.0),
                    store: wgpu::StoreOp::Store,
                }),
                stencil_ops: None,
            }),
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        rpass.set_pipeline(&helper.pipeline);
        rpass.set_bind_group(0, &bg, &[]);
        rpass.draw(0..3, 0..1);
    }
    queue.submit([enc.finish()]);
    let _ = device.poll(wgpu::PollType::wait_indefinitely());
    upload.destroy();
    let _ = ev_idx;
    Ok(())
}
