//! Two-phase Reverse-Z HZB occlusion pyramid and GPU-driven compute culling controller
//! for `WgpuKernelExecutor`.
//!
//! Owns the persistent `r32float` HZB mip pyramids (`prev_hzb`, `curr_hzb`), indirect draw
//! argument buffers (`early_indirect_buf`, `late_indirect_buf`), atomic telemetry/occlusion
//! flags buffer (`occluded_flags_buf`), and compute-only per-object temporal bounds buffer
//! (`object_bounds_buf`, `bounds_mode = 1`).
//!
//! Consumes the canonical WGSL shaders directly from `packages/shader/src/`.

const WGSL_HZB_MIP0: &str = include_str!("../../../../../shader/src/hzb-occlusion-mip0.wgsl");
const WGSL_HZB_DOWNSAMPLE: &str =
    include_str!("../../../../../shader/src/hzb-occlusion-downsample.wgsl");
const WGSL_GPU_OCCLUSION_CULL: &str =
    include_str!("../../../../../shader/src/gpu-driven-occlusion-cull.wgsl");

/// Maximum indirect draws handled by two-phase G-buffer / opaque HZB occlusion culling.
pub const MAX_GBUFFER_OCCLUSION_DRAWS: usize = 4096;

const CULL_UBO_BYTES: u64 = 160; // 2 * mat4 (128) + hzb_dims (16) + flags (16)
const CULL_COUNTER_WORDS: usize = 4; // [earlyVisible, earlyCulled, lateDisoccluded, lateOccluded]
pub const CULL_COUNTER_BYTES: u64 = (CULL_COUNTER_WORDS * 4) as u64;
const HZB_BYTES_PER_TEXEL: u64 = 4; // r32float

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HzbPyramidLevelDesc {
    pub level: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HzbPyramidPlan {
    pub width: u32,
    pub height: u32,
    pub mip_count: u32,
    pub levels: Vec<HzbPyramidLevelDesc>,
    pub total_bytes: u64,
}

/// Derives the complete WebGPU floor-halved HZB mip pyramid plan and exact byte budget.
pub fn build_hzb_pyramid_plan(width: u32, height: u32) -> HzbPyramidPlan {
    let w0 = width.max(1);
    let h0 = height.max(1);
    let mut levels = Vec::new();
    let mut w = w0;
    let mut h = h0;
    let mut level = 0u32;
    let mut total_texels = 0u64;
    loop {
        levels.push(HzbPyramidLevelDesc {
            level,
            width: w,
            height: h,
        });
        total_texels += u64::from(w) * u64::from(h);
        if w == 1 && h == 1 {
            break;
        }
        w = (w >> 1).max(1);
        h = (h >> 1).max(1);
        level += 1;
    }
    HzbPyramidPlan {
        width: w0,
        height: h0,
        mip_count: levels.len() as u32,
        levels,
        total_bytes: total_texels * HZB_BYTES_PER_TEXEL,
    }
}

/// Exact GPU byte footprint of one `r32float` HZB mip pyramid of size `width x height`.
pub fn compute_hzb_pyramid_bytes(width: u32, height: u32) -> u64 {
    let mut w = width.max(1);
    let mut h = height.max(1);
    let mut texels = 0u64;
    loop {
        texels += u64::from(w) * u64::from(h);
        if w == 1 && h == 1 {
            break;
        }
        w = (w >> 1).max(1);
        h = (h >> 1).max(1);
    }
    texels * HZB_BYTES_PER_TEXEL
}

/// Returns true when the active wgpu device supports compute-driven HZB pyramid + indirect culling.
pub fn supports_hzb_occlusion(device: &wgpu::Device, backend_name: &str) -> bool {
    if backend_name.eq_ignore_ascii_case("gl") {
        return false;
    }
    let limits = device.limits();
    limits.max_compute_workgroups_per_dimension > 0
        && limits.max_storage_buffers_per_shader_stage >= 6
        && limits.max_storage_textures_per_shader_stage >= 1
}

/// Per-frame two-phase HZB occlusion culling setup armed before `execute_physical_stream`.
#[derive(Clone, Debug)]
pub struct TwoPhaseHzbPending {
    pub width: u32,
    pub height: u32,
    pub curr_vp: [f32; 16],
    pub prev_vp: [f32; 16],
    pub reset_hzb: bool,
    /// `0` = deferred visible-surface candidate index (`obj.params1.w`), `1` = direct scene row.
    pub bounds_mode: u32,
    pub frustum_cull_enabled: bool,
    pub require_visible_surface_target: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HzbPyramidInfo {
    pub width: u32,
    pub height: u32,
    pub mip_count: u32,
}

struct HzbPyramid {
    id: u64,
    texture: wgpu::Texture,
    all_mips_view: wgpu::TextureView,
    mip_views: Vec<wgpu::TextureView>,
    down_bgs: Vec<wgpu::BindGroup>,
    width: u32,
    height: u32,
    mip_count: u32,
    bytes: u64,
}

struct CachedCullBg {
    key: (u64, u64, u64, u64), // (scene_objects_ver, instance_rows_ver, bounds_ver, pyramid_id)
    bg: wgpu::BindGroup,
}

struct HzbPipelines {
    mip0_bgl: wgpu::BindGroupLayout,
    mip0_pipeline: wgpu::ComputePipeline,
    down_bgl: wgpu::BindGroupLayout,
    down_pipeline: wgpu::ComputePipeline,
    cull_bgl: wgpu::BindGroupLayout,
    cull_pipeline: wgpu::ComputePipeline,
    template_buf: wgpu::Buffer,
    occluded_flags_buf: wgpu::Buffer,
    early_indirect_buf: wgpu::Buffer,
    late_indirect_buf: wgpu::Buffer,
    early_cull_ubo_buf: wgpu::Buffer,
    late_cull_ubo_buf: wgpu::Buffer,
}

fn next_pow2_u64(min_value: u64, floor: u64) -> u64 {
    let mut cap = floor.max(1);
    while cap < min_value {
        cap = cap.saturating_mul(2);
    }
    cap
}

fn pack_cull_ubo(
    curr_vp: &[f32; 16],
    prev_vp: &[f32; 16],
    width: u32,
    height: u32,
    mip_count: u32,
    draw_count: u32,
    phase: u32,
    prev_hzb_valid: bool,
    bounds_mode: u32,
    frustum_cull_enabled: bool,
) -> [u8; CULL_UBO_BYTES as usize] {
    let mut out = [0u8; CULL_UBO_BYTES as usize];
    for (i, f) in curr_vp.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&f.to_le_bytes());
    }
    for (i, f) in prev_vp.iter().enumerate() {
        out[(16 + i) * 4..(17 + i) * 4].copy_from_slice(&f.to_le_bytes());
    }
    let u32_words: [u32; 8] = [
        width,
        height,
        mip_count,
        draw_count,
        phase,
        u32::from(prev_hzb_valid),
        bounds_mode,
        u32::from(frustum_cull_enabled),
    ];
    for (i, w) in u32_words.iter().enumerate() {
        out[(32 + i) * 4..(33 + i) * 4].copy_from_slice(&w.to_le_bytes());
    }
    out
}

/// GPU-driven Reverse-Z HZB occlusion pyramid and two-phase indirect culling controller.
pub struct HzbOcclusionController {
    pipelines: Option<HzbPipelines>,

    // Compute-only per-object temporal bounds buffer for general scene-row culling (boundsMode = 1).
    object_bounds_buf: Option<wgpu::Buffer>,
    object_bounds_cap_bytes: u64,
    object_bounds_ver: u64,

    prev_hzb: Option<HzbPyramid>,
    curr_hzb: Option<HzbPyramid>,
    prev_hzb_valid: bool,
    next_pyramid_id: u64,

    early_cull_bg_cache: Option<CachedCullBg>,
    late_cull_bg_cache: Option<CachedCullBg>,

    // Pre-allocated CPU staging buffer for DrawIndexedIndirectArgs templates (zero per-frame allocs).
    template_words: Vec<u32>,
    early_count: usize,
    late_count: usize,
    active_in_frame: bool,
    frame_width: u32,
    frame_height: u32,
    bounds_mode: u32,
    frustum_cull_enabled: bool,
    curr_vp: [f32; 16],
    prev_vp: [f32; 16],
}

impl Default for HzbOcclusionController {
    fn default() -> Self {
        Self::new()
    }
}

impl HzbOcclusionController {
    pub fn new() -> Self {
        Self {
            pipelines: None,
            object_bounds_buf: None,
            object_bounds_cap_bytes: 0,
            object_bounds_ver: 0,
            prev_hzb: None,
            curr_hzb: None,
            prev_hzb_valid: false,
            next_pyramid_id: 1,
            early_cull_bg_cache: None,
            late_cull_bg_cache: None,
            template_words: vec![0u32; MAX_GBUFFER_OCCLUSION_DRAWS * 5],
            early_count: 0,
            late_count: 0,
            active_in_frame: false,
            frame_width: 0,
            frame_height: 0,
            bounds_mode: 0,
            frustum_cull_enabled: true,
            curr_vp: [0.0; 16],
            prev_vp: [0.0; 16],
        }
    }

    fn ensure_initialized(&mut self, device: &wgpu::Device) -> bool {
        if self.pipelines.is_some() {
            return true;
        }
        let mip0_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.gbuffer.hzb.mip0.bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Depth,
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: wgpu::TextureFormat::R32Float,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
            ],
        });
        let down_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.gbuffer.hzb.down.bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: wgpu::TextureFormat::R32Float,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
            ],
        });
        let cull_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.gbuffer.hzb.cull.bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 5,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 6,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 7,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });

        let mip0_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.gbuffer.hzb.mip0.pl"),
            bind_group_layouts: &[Some(&mip0_bgl)],
            immediate_size: 0,
        });
        let down_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.gbuffer.hzb.down.pl"),
            bind_group_layouts: &[Some(&down_bgl)],
            immediate_size: 0,
        });
        let cull_pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.gbuffer.hzb.cull.pl"),
            bind_group_layouts: &[Some(&cull_bgl)],
            immediate_size: 0,
        });

        let mip0_mod = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("kernel.gbuffer.hzb.mip0"),
            source: wgpu::ShaderSource::Wgsl(WGSL_HZB_MIP0.into()),
        });
        let down_mod = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("kernel.gbuffer.hzb.down"),
            source: wgpu::ShaderSource::Wgsl(WGSL_HZB_DOWNSAMPLE.into()),
        });
        let cull_mod = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("kernel.gbuffer.hzb.cull"),
            source: wgpu::ShaderSource::Wgsl(WGSL_GPU_OCCLUSION_CULL.into()),
        });

        let mip0_pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("kernel.gbuffer.hzb.mip0.pso"),
            layout: Some(&mip0_pl),
            module: &mip0_mod,
            entry_point: Some("cs_hzb_mip0"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });
        let down_pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("kernel.gbuffer.hzb.down.pso"),
            layout: Some(&down_pl),
            module: &down_mod,
            entry_point: Some("cs_hzb_downsample"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });
        let cull_pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("kernel.gbuffer.hzb.cull.pso"),
            layout: Some(&cull_pl),
            module: &cull_mod,
            entry_point: Some("cs_gbuffer_cull"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });

        let template_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.gbuffer.hzb.templates"),
            size: (MAX_GBUFFER_OCCLUSION_DRAWS * 20) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let occluded_flags_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.gbuffer.hzb.occludedFlags"),
            size: ((CULL_COUNTER_WORDS + MAX_GBUFFER_OCCLUSION_DRAWS) * 4) as u64,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST
                | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let early_indirect_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.gbuffer.hzb.earlyIndirect"),
            size: (MAX_GBUFFER_OCCLUSION_DRAWS * 20) as u64,
            usage: wgpu::BufferUsages::INDIRECT
                | wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let late_indirect_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.gbuffer.hzb.lateIndirect"),
            size: (MAX_GBUFFER_OCCLUSION_DRAWS * 20) as u64,
            usage: wgpu::BufferUsages::INDIRECT
                | wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let early_cull_ubo_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.gbuffer.hzb.earlyUbo"),
            size: CULL_UBO_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let late_cull_ubo_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.gbuffer.hzb.lateUbo"),
            size: CULL_UBO_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        self.pipelines = Some(HzbPipelines {
            mip0_bgl,
            mip0_pipeline,
            down_bgl,
            down_pipeline,
            cull_bgl,
            cull_pipeline,
            template_buf,
            occluded_flags_buf,
            early_indirect_buf,
            late_indirect_buf,
            early_cull_ubo_buf,
            late_cull_ubo_buf,
        });
        true
    }

    /// Uploads compute-only per-object temporal bounds table (`PrevObjectTemporalGpu`, 112 B/row)
    /// for `bounds_mode = 1`.
    pub fn upload_object_bounds_table(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        bytes: &[u8],
        byte_len: usize,
    ) {
        let aligned_len = ((byte_len + 3) & !3).max(112) as u64;
        if self.object_bounds_buf.is_none() || aligned_len > self.object_bounds_cap_bytes {
            let next_cap = next_pow2_u64(aligned_len, 1024);
            let buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.hzb.objectBounds"),
                size: next_cap,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            if let Some(old) = self.object_bounds_buf.replace(buf) {
                if let Some(list) = deferred_buffers {
                    list.push(old);
                } else {
                    old.destroy();
                }
            }
            self.object_bounds_cap_bytes = next_cap;
            self.object_bounds_ver = self.object_bounds_ver.wrapping_add(1).max(1);
            self.invalidate_cull_bind_groups();
        }
        if let Some(ref buf) = self.object_bounds_buf {
            let write_len = bytes.len().min(aligned_len as usize) & !3;
            if write_len > 0 {
                queue.write_buffer(buf, 0, &bytes[..write_len]);
            }
        }
    }

    pub fn object_bounds_buffer(&self) -> Option<(&wgpu::Buffer, u64)> {
        self.object_bounds_buf
            .as_ref()
            .map(|b| (b, self.object_bounds_ver))
    }

    fn invalidate_cull_bind_groups(&mut self) {
        self.early_cull_bg_cache = None;
        self.late_cull_bg_cache = None;
    }

    fn create_pyramid(
        device: &wgpu::Device,
        down_bgl: &wgpu::BindGroupLayout,
        id: u64,
        width: u32,
        height: u32,
        label: &str,
    ) -> HzbPyramid {
        let plan = build_hzb_pyramid_plan(width, height);
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width: plan.width,
                height: plan.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: plan.mip_count,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::STORAGE_BINDING
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let all_mips_view = texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some(label),
            format: Some(wgpu::TextureFormat::R32Float),
            dimension: Some(wgpu::TextureViewDimension::D2),
            usage: None,
            aspect: wgpu::TextureAspect::All,
            base_mip_level: 0,
            mip_level_count: Some(plan.mip_count),
            base_array_layer: 0,
            array_layer_count: Some(1),
        });
        let mut mip_views = Vec::with_capacity(plan.mip_count as usize);
        for m in 0..plan.mip_count {
            mip_views.push(texture.create_view(&wgpu::TextureViewDescriptor {
                label: Some(label),
                format: Some(wgpu::TextureFormat::R32Float),
                dimension: Some(wgpu::TextureViewDimension::D2),
                usage: None,
                aspect: wgpu::TextureAspect::All,
                base_mip_level: m,
                mip_level_count: Some(1),
                base_array_layer: 0,
                array_layer_count: Some(1),
            }));
        }
        let mut down_bgs = Vec::with_capacity((plan.mip_count as usize).saturating_sub(1));
        for m in 1..(plan.mip_count as usize) {
            let bg_label = format!("{label}.mip{m}.bg");
            down_bgs.push(device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some(&bg_label),
                layout: down_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&mip_views[m - 1]),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&mip_views[m]),
                    },
                ],
            }));
        }
        HzbPyramid {
            id,
            texture,
            all_mips_view,
            mip_views,
            down_bgs,
            width: plan.width,
            height: plan.height,
            mip_count: plan.mip_count,
            bytes: plan.total_bytes,
        }
    }

    fn ensure_pyramids(
        &mut self,
        device: &wgpu::Device,
        mut deferred_textures: Option<&mut Vec<wgpu::Texture>>,
        width: u32,
        height: u32,
    ) -> bool {
        let w = width.max(1);
        let h = height.max(1);
        if let (Some(prev), Some(_curr)) = (self.prev_hzb.as_ref(), self.curr_hzb.as_ref()) {
            if prev.width == w && prev.height == h {
                return true;
            }
        }
        if let Some(old) = self.prev_hzb.take() {
            if let Some(list) = deferred_textures.as_deref_mut() {
                list.push(old.texture);
            } else {
                old.texture.destroy();
            }
        }
        if let Some(old) = self.curr_hzb.take() {
            if let Some(list) = deferred_textures.as_deref_mut() {
                list.push(old.texture);
            } else {
                old.texture.destroy();
            }
        }
        self.prev_hzb_valid = false;
        self.invalidate_cull_bind_groups();

        let Some(ref p) = self.pipelines else {
            return false;
        };
        let prev_id = self.next_pyramid_id;
        self.next_pyramid_id = self.next_pyramid_id.wrapping_add(1).max(1);
        let curr_id = self.next_pyramid_id;
        self.next_pyramid_id = self.next_pyramid_id.wrapping_add(1).max(1);

        let prev = Self::create_pyramid(
            device,
            &p.down_bgl,
            prev_id,
            w,
            h,
            "kernel.gbuffer.hzb.prev",
        );
        let curr = Self::create_pyramid(
            device,
            &p.down_bgl,
            curr_id,
            w,
            h,
            "kernel.gbuffer.hzb.curr",
        );
        self.prev_hzb = Some(prev);
        self.curr_hzb = Some(curr);
        true
    }

    pub fn prepare_frame(
        &mut self,
        device: &wgpu::Device,
        deferred_textures: Option<&mut Vec<wgpu::Texture>>,
        pending: &TwoPhaseHzbPending,
    ) -> bool {
        if !self.ensure_initialized(device)
            || !self.ensure_pyramids(device, deferred_textures, pending.width, pending.height)
        {
            self.active_in_frame = false;
            return false;
        }
        if pending.reset_hzb {
            self.prev_hzb_valid = false;
        }
        self.frame_width = pending.width.max(1);
        self.frame_height = pending.height.max(1);
        self.bounds_mode = pending.bounds_mode;
        self.frustum_cull_enabled = pending.frustum_cull_enabled;
        self.curr_vp = pending.curr_vp;
        self.prev_vp = pending.prev_vp;
        self.early_count = 0;
        self.late_count = 0;
        self.active_in_frame = true;
        true
    }

    #[inline]
    pub fn is_active_in_frame(&self) -> bool {
        self.active_in_frame
    }

    #[inline]
    pub fn is_history_valid(&self) -> bool {
        self.prev_hzb_valid
    }

    #[inline]
    pub fn early_draw_count(&self) -> usize {
        self.early_count
    }

    #[inline]
    pub fn late_draw_count(&self) -> usize {
        self.late_count
    }

    pub fn early_indirect_buffer(&self) -> Option<&wgpu::Buffer> {
        self.pipelines.as_ref().map(|p| &p.early_indirect_buf)
    }

    pub fn late_indirect_buffer(&self) -> Option<&wgpu::Buffer> {
        self.pipelines.as_ref().map(|p| &p.late_indirect_buf)
    }

    pub fn occluded_flags_buffer(&self) -> Option<&wgpu::Buffer> {
        self.pipelines.as_ref().map(|p| &p.occluded_flags_buf)
    }

    pub fn prev_hzb_texture(&self) -> Option<(&wgpu::Texture, HzbPyramidInfo)> {
        self.prev_hzb.as_ref().map(|pyr| {
            (
                &pyr.texture,
                HzbPyramidInfo {
                    width: pyr.width,
                    height: pyr.height,
                    mip_count: pyr.mip_count,
                },
            )
        })
    }

    pub fn prev_hzb_info(&self) -> Option<HzbPyramidInfo> {
        self.prev_hzb.as_ref().map(|pyr| HzbPyramidInfo {
            width: pyr.width,
            height: pyr.height,
            mip_count: pyr.mip_count,
        })
    }

    /// Exact byte footprint of the two persistent `r32float` HZB mip pyramids (`prev_hzb` + `curr_hzb`).
    pub fn pyramid_memory_bytes(&self) -> u64 {
        self.prev_hzb.as_ref().map_or(0, |p| p.bytes)
            + self.curr_hzb.as_ref().map_or(0, |p| p.bytes)
    }

    /// Total GPU memory owned by the HZB controller (pyramids + transient bounds buffer).
    pub fn gpu_memory_bytes(&self) -> u64 {
        self.pyramid_memory_bytes()
            .saturating_add(self.object_bounds_cap_bytes)
    }

    pub fn reset_history(&mut self) {
        self.prev_hzb_valid = false;
    }

    pub fn cancel_frame(&mut self) {
        self.active_in_frame = false;
        self.early_count = 0;
        self.late_count = 0;
    }

    #[allow(clippy::too_many_arguments)]
    fn build_cull_bg(
        device: &wgpu::Device,
        p: &HzbPipelines,
        label: &str,
        ubo_buf: &wgpu::Buffer,
        out_indirect_buf: &wgpu::Buffer,
        scene_objects_buf: &wgpu::Buffer,
        instance_rows_buf: &wgpu::Buffer,
        bounds_buf: &wgpu::Buffer,
        pyramid: &HzbPyramid,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some(label),
            layout: &p.cull_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: ubo_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: p.template_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: scene_objects_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: instance_rows_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: bounds_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: p.occluded_flags_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: out_indirect_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 7,
                    resource: wgpu::BindingResource::TextureView(&pyramid.all_mips_view),
                },
            ],
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn encode_early_cull(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        scene_objects: (&wgpu::Buffer, u64),
        instance_rows: (&wgpu::Buffer, u64),
        external_bounds: Option<(&wgpu::Buffer, u64)>,
    ) {
        if !self.active_in_frame {
            return;
        }
        let (Some(ref p), Some(ref prev_hzb)) = (self.pipelines.as_ref(), self.prev_hzb.as_ref())
        else {
            return;
        };
        let bounds = match external_bounds {
            Some(b) => b,
            None => match self.object_bounds_buf.as_ref() {
                Some(b) => (b, self.object_bounds_ver),
                None => return,
            },
        };
        let key = (scene_objects.1, instance_rows.1, bounds.1, prev_hzb.id);
        let cache_hit = self
            .early_cull_bg_cache
            .as_ref()
            .is_some_and(|c| c.key == key);
        if !cache_hit {
            let bg = Self::build_cull_bg(
                device,
                p,
                "kernel.gbuffer.hzb.earlyCull.bg",
                &p.early_cull_ubo_buf,
                &p.early_indirect_buf,
                scene_objects.0,
                instance_rows.0,
                bounds.0,
                prev_hzb,
            );
            self.early_cull_bg_cache = Some(CachedCullBg { key, bg });
        }
        let Some(ref cached) = self.early_cull_bg_cache else {
            return;
        };
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("gbuffer-early-cull"),
            timestamp_writes: None,
        });
        pass.set_pipeline(&p.cull_pipeline);
        pass.set_bind_group(0, &cached.bg, &[]);
        pass.dispatch_workgroups((MAX_GBUFFER_OCCLUSION_DRAWS as u32 + 63) / 64, 1, 1);
    }

    /// Records an early-phase indirect draw template and returns its byte offset in
    /// `early_indirect_buf`, or `None` when inactive/exhausted. Zero heap allocations.
    pub fn record_early_draw(
        &mut self,
        index_count: u32,
        instance_count: u32,
        first_index: u32,
        base_vertex: i32,
        first_instance: u32,
    ) -> Option<u64> {
        if !self.active_in_frame
            || self.pipelines.is_none()
            || self.early_count >= MAX_GBUFFER_OCCLUSION_DRAWS
        {
            return None;
        }
        let idx = self.early_count;
        let base = idx * 5;
        self.template_words[base] = index_count;
        self.template_words[base + 1] = instance_count;
        self.template_words[base + 2] = first_index;
        self.template_words[base + 3] = base_vertex as u32;
        self.template_words[base + 4] = first_instance;
        self.early_count = idx + 1;
        Some((idx * 20) as u64)
    }

    /// Claims the corresponding late-phase indirect draw byte offset in `late_indirect_buf`,
    /// or `None` when inactive/exhausted. Zero heap allocations.
    pub fn record_late_draw(&mut self) -> Option<u64> {
        if !self.active_in_frame
            || self.pipelines.is_none()
            || self.late_count >= self.early_count
            || self.late_count >= MAX_GBUFFER_OCCLUSION_DRAWS
        {
            return None;
        }
        let idx = self.late_count;
        self.late_count = idx + 1;
        Some((idx * 20) as u64)
    }

    fn encode_build_pyramid(
        device: &wgpu::Device,
        p: &HzbPipelines,
        encoder: &mut wgpu::CommandEncoder,
        depth_view: &wgpu::TextureView,
        target: &HzbPyramid,
        label_prefix: &str,
    ) {
        let Some(mip0_view) = target.mip_views.first() else {
            return;
        };
        let bg0_label = format!("{label_prefix}.mip0.bg");
        let bg0 = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some(&bg0_label),
            layout: &p.mip0_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(depth_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(mip0_view),
                },
            ],
        });
        {
            let pass0_label = format!("{label_prefix}-mip0");
            let mut pass0 = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some(&pass0_label),
                timestamp_writes: None,
            });
            pass0.set_pipeline(&p.mip0_pipeline);
            pass0.set_bind_group(0, &bg0, &[]);
            pass0.dispatch_workgroups((target.width + 7) / 8, (target.height + 7) / 8, 1);
        }

        for m in 1..(target.mip_count as usize) {
            let Some(bg) = target.down_bgs.get(m - 1) else {
                continue;
            };
            let mw = (target.width >> m).max(1);
            let mh = (target.height >> m).max(1);
            let pass_label = format!("{label_prefix}-mip{m}");
            let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                label: Some(&pass_label),
                timestamp_writes: None,
            });
            pass.set_pipeline(&p.down_pipeline);
            pass.set_bind_group(0, bg, &[]);
            pass.dispatch_workgroups((mw + 7) / 8, (mh + 7) / 8, 1);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn encode_build_curr_hzb_and_late_cull(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        depth_view: &wgpu::TextureView,
        scene_objects: (&wgpu::Buffer, u64),
        instance_rows: (&wgpu::Buffer, u64),
        external_bounds: Option<(&wgpu::Buffer, u64)>,
    ) {
        if !self.active_in_frame {
            return;
        }
        let (Some(ref p), Some(ref curr_hzb)) = (self.pipelines.as_ref(), self.curr_hzb.as_ref())
        else {
            return;
        };
        let bounds = match external_bounds {
            Some(b) => b,
            None => match self.object_bounds_buf.as_ref() {
                Some(b) => (b, self.object_bounds_ver),
                None => return,
            },
        };
        Self::encode_build_pyramid(
            device,
            p,
            encoder,
            depth_view,
            curr_hzb,
            "gbuffer-hzb-early",
        );

        let key = (scene_objects.1, instance_rows.1, bounds.1, curr_hzb.id);
        let cache_hit = self
            .late_cull_bg_cache
            .as_ref()
            .is_some_and(|c| c.key == key);
        if !cache_hit {
            let bg = Self::build_cull_bg(
                device,
                p,
                "kernel.gbuffer.hzb.lateCull.bg",
                &p.late_cull_ubo_buf,
                &p.late_indirect_buf,
                scene_objects.0,
                instance_rows.0,
                bounds.0,
                curr_hzb,
            );
            self.late_cull_bg_cache = Some(CachedCullBg { key, bg });
        }
        let Some(ref cached) = self.late_cull_bg_cache else {
            return;
        };
        let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
            label: Some("gbuffer-late-cull"),
            timestamp_writes: None,
        });
        pass.set_pipeline(&p.cull_pipeline);
        pass.set_bind_group(0, &cached.bg, &[]);
        let groups = ((self.early_count as u32).max(1) + 63) / 64;
        pass.dispatch_workgroups(groups, 1, 1);
    }

    pub fn encode_update_prev_hzb(
        &mut self,
        device: &wgpu::Device,
        encoder: &mut wgpu::CommandEncoder,
        depth_view: &wgpu::TextureView,
    ) {
        if !self.active_in_frame {
            return;
        }
        let (Some(ref p), Some(ref prev_hzb)) = (self.pipelines.as_ref(), self.prev_hzb.as_ref())
        else {
            return;
        };
        Self::encode_build_pyramid(
            device,
            p,
            encoder,
            depth_view,
            prev_hzb,
            "gbuffer-hzb-post",
        );
    }

    /// Uploads counter reset, draw templates, and early/late cull uniforms right before `queue.submit`.
    pub fn upload_before_submit(&self, queue: &wgpu::Queue) {
        if !self.active_in_frame {
            return;
        }
        let (Some(ref p), Some(ref prev_hzb)) = (self.pipelines.as_ref(), self.prev_hzb.as_ref())
        else {
            return;
        };
        let zero_counters = [0u8; CULL_COUNTER_BYTES as usize];
        queue.write_buffer(&p.occluded_flags_buf, 0, &zero_counters);

        if self.early_count > 0 {
            let word_count = self.early_count * 5;
            let byte_slice: &[u8] = unsafe {
                std::slice::from_raw_parts(
                    self.template_words.as_ptr() as *const u8,
                    word_count * std::mem::size_of::<u32>(),
                )
            };
            queue.write_buffer(&p.template_buf, 0, byte_slice);
        }

        let mip_count = prev_hzb.mip_count;
        let early_ubo = pack_cull_ubo(
            &self.curr_vp,
            &self.prev_vp,
            self.frame_width,
            self.frame_height,
            mip_count,
            self.early_count as u32,
            0, // phase = early
            self.prev_hzb_valid,
            self.bounds_mode,
            self.frustum_cull_enabled,
        );
        let late_ubo = pack_cull_ubo(
            &self.curr_vp,
            &self.prev_vp,
            self.frame_width,
            self.frame_height,
            mip_count,
            self.early_count as u32,
            1, // phase = late
            true,
            self.bounds_mode,
            self.frustum_cull_enabled,
        );
        queue.write_buffer(&p.early_cull_ubo_buf, 0, &early_ubo);
        queue.write_buffer(&p.late_cull_ubo_buf, 0, &late_ubo);
    }

    pub fn commit_submitted_frame(&mut self) {
        if self.active_in_frame {
            self.prev_hzb_valid = true;
            self.active_in_frame = false;
        }
    }

    /// Reclaims persistent HZB pyramid textures and transient object-bounds buffer while preserving
    /// compiled compute pipelines so the next frame recovers cleanly with conservative early visibility.
    pub fn trim(&mut self) -> u64 {
        let mut freed = 0u64;
        if let Some(prev) = self.prev_hzb.take() {
            freed = freed.saturating_add(prev.bytes);
            prev.texture.destroy();
        }
        if let Some(curr) = self.curr_hzb.take() {
            freed = freed.saturating_add(curr.bytes);
            curr.texture.destroy();
        }
        self.prev_hzb_valid = false;
        if let Some(bounds) = self.object_bounds_buf.take() {
            freed = freed.saturating_add(self.object_bounds_cap_bytes);
            bounds.destroy();
            self.object_bounds_cap_bytes = 0;
        }
        self.invalidate_cull_bind_groups();
        self.active_in_frame = false;
        self.early_count = 0;
        self.late_count = 0;
        freed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hzb_pyramid_plan_matches_pot_and_odd_npot_budgets() {
        let pot = build_hzb_pyramid_plan(96, 96);
        assert_eq!(pot.mip_count, 7);
        assert_eq!(pot.levels[0], HzbPyramidLevelDesc { level: 0, width: 96, height: 96 });
        assert_eq!(pot.levels[6], HzbPyramidLevelDesc { level: 6, width: 1, height: 1 });
        assert_eq!(pot.total_bytes, compute_hzb_pyramid_bytes(96, 96));

        // Deliberately odd NPOT dimensions: 95x63 -> 47x31 -> 23x15 -> 11x7 -> 5x3 -> 2x1 -> 1x1.
        let npot = build_hzb_pyramid_plan(95, 63);
        assert_eq!(npot.mip_count, 7);
        let dims: Vec<(u32, u32)> = npot.levels.iter().map(|l| (l.width, l.height)).collect();
        assert_eq!(
            dims,
            vec![(95, 63), (47, 31), (23, 15), (11, 7), (5, 3), (2, 1), (1, 1)]
        );
        assert_eq!(npot.total_bytes, compute_hzb_pyramid_bytes(95, 63));
    }

    #[test]
    fn cull_ubo_packs_expected_fields() {
        let mut curr = [0.0f32; 16];
        let mut prev = [0.0f32; 16];
        curr[0] = 1.5;
        prev[15] = 2.25;
        let bytes = pack_cull_ubo(&curr, &prev, 95, 63, 7, 12, 1, true, 1, true);
        assert_eq!(bytes.len(), CULL_UBO_BYTES as usize);
        assert_eq!(f32::from_le_bytes(bytes[0..4].try_into().unwrap()), 1.5);
        assert_eq!(f32::from_le_bytes(bytes[124..128].try_into().unwrap()), 2.25);
        assert_eq!(u32::from_le_bytes(bytes[128..132].try_into().unwrap()), 95);
        assert_eq!(u32::from_le_bytes(bytes[132..136].try_into().unwrap()), 63);
        assert_eq!(u32::from_le_bytes(bytes[136..140].try_into().unwrap()), 7);
        assert_eq!(u32::from_le_bytes(bytes[140..144].try_into().unwrap()), 12);
        assert_eq!(u32::from_le_bytes(bytes[144..148].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(bytes[148..152].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(bytes[152..156].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(bytes[156..160].try_into().unwrap()), 1);
    }

    #[test]
    fn wgsl_shaders_embedded_from_single_authority() {
        assert!(WGSL_HZB_MIP0.contains("fn cs_hzb_mip0"));
        assert!(WGSL_HZB_DOWNSAMPLE.contains("fn cs_hzb_downsample"));
        assert!(WGSL_GPU_OCCLUSION_CULL.contains("fn cs_gbuffer_cull"));
    }
}
