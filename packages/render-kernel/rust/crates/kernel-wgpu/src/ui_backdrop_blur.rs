//! Decoupled GPU backdrop-filter Gaussian blur + rounded-rect SDF composite pass.
//!
//! Executes live separable half-resolution Gaussian blur directly onto the 3D render target
//! immediately before the cached Vello UI texture is alpha-composited on top, avoiding full
//! per-frame Vello vector re-rasterization when the UI itself has not changed.

use std::collections::HashMap;
use wgpu::util::DeviceExt;

/// Decoupled screen-space backdrop blur region in UI pixel coordinates.
#[derive(Debug, Clone, PartialEq)]
pub struct UiBackdropBlurRect {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
    pub clip_x0: f32,
    pub clip_y0: f32,
    pub clip_x1: f32,
    pub clip_y1: f32,
    /// Corner radii in UI pixels: `[top_left, top_right, bottom_right, bottom_left]`.
    pub radii: [f32; 4],
    /// Gaussian blur standard deviation in UI pixels.
    pub std_deviation: f32,
    /// Layer opacity in `(0, 1]`.
    pub opacity: f32,
    /// Linear 3x4 RGB color matrix rows `[r, g, b, bias]` applied after blur.
    pub color_matrix_rows: [[f32; 4]; 3],
}

const UNIFORM_STRIDE: usize = 256;
const BLUR_UNIFORM_BYTES: u64 = (6 * 4 * 4) as u64;
const COMPOSITE_UNIFORM_BYTES: u64 = (4 * 4) as u64;
const INSTANCE_STRIDE_BYTES: usize = 7 * 4 * 4;

fn write_f32s(dst: &mut Vec<u8>, values: &[f32]) {
    for &v in values {
        dst.extend_from_slice(&v.to_le_bytes());
    }
}

fn push_blur_params(
    dst: &mut Vec<u8>,
    step_and_min: [f32; 4],
    max_and_pad: [f32; 4],
    offsets0: [f32; 4],
    offsets1: [f32; 4],
    weights0: [f32; 4],
    weights1: [f32; 4],
) {
    let start = dst.len();
    write_f32s(dst, &step_and_min);
    write_f32s(dst, &max_and_pad);
    write_f32s(dst, &offsets0);
    write_f32s(dst, &offsets1);
    write_f32s(dst, &weights0);
    write_f32s(dst, &weights1);
    dst.resize(start + UNIFORM_STRIDE, 0);
}

#[derive(Clone, Copy)]
struct SigmaBucket {
    start_instance: u32,
    end_instance: u32,
    h_uniform_offset: u32,
    v_uniform_offset: u32,
    h_scissor: [u32; 4],
    v_scissor: [u32; 4],
}

const WGSL_BACKDROP_BLUR: &str = r#"
struct BlurParams {
    step_and_min: vec4<f32>,
    max_and_pad: vec4<f32>,
    offsets0: vec4<f32>,
    offsets1: vec4<f32>,
    weights0: vec4<f32>,
    weights1: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: BlurParams;
@group(0) @binding(1) var src_tex: texture_2d<f32>;
@group(0) @binding(2) var src_sampler: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_fullscreen(@builtin(vertex_index) vid: u32) -> VsOut {
    var out: VsOut;
    let x = f32((vid & 1u) << 2u) - 1.0;
    let y = f32((vid & 2u) << 1u) - 1.0;
    out.pos = vec4<f32>(x, y, 0.0, 1.0);
    out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
    return out;
}

@fragment
fn fs_blur(in: VsOut) -> @location(0) vec4<f32> {
    let step_uv = params.step_and_min.xy;
    let uv_min = params.step_and_min.zw;
    let uv_max = params.max_and_pad.xy;

    var acc = textureSample(src_tex, src_sampler, clamp(in.uv, uv_min, uv_max)) * params.weights0.x;

    let o1 = step_uv * params.offsets0.y;
    acc += (textureSample(src_tex, src_sampler, clamp(in.uv + o1, uv_min, uv_max))
          + textureSample(src_tex, src_sampler, clamp(in.uv - o1, uv_min, uv_max))) * params.weights0.y;

    let o2 = step_uv * params.offsets0.z;
    acc += (textureSample(src_tex, src_sampler, clamp(in.uv + o2, uv_min, uv_max))
          + textureSample(src_tex, src_sampler, clamp(in.uv - o2, uv_min, uv_max))) * params.weights0.z;

    let o3 = step_uv * params.offsets0.w;
    acc += (textureSample(src_tex, src_sampler, clamp(in.uv + o3, uv_min, uv_max))
          + textureSample(src_tex, src_sampler, clamp(in.uv - o3, uv_min, uv_max))) * params.weights0.w;

    let o4 = step_uv * params.offsets1.x;
    acc += (textureSample(src_tex, src_sampler, clamp(in.uv + o4, uv_min, uv_max))
          + textureSample(src_tex, src_sampler, clamp(in.uv - o4, uv_min, uv_max))) * params.weights1.x;

    let o5 = step_uv * params.offsets1.y;
    acc += (textureSample(src_tex, src_sampler, clamp(in.uv + o5, uv_min, uv_max))
          + textureSample(src_tex, src_sampler, clamp(in.uv - o5, uv_min, uv_max))) * params.weights1.y;

    let o6 = step_uv * params.offsets1.z;
    acc += (textureSample(src_tex, src_sampler, clamp(in.uv + o6, uv_min, uv_max))
          + textureSample(src_tex, src_sampler, clamp(in.uv - o6, uv_min, uv_max))) * params.weights1.z;

    return vec4<f32>(acc.rgb, 1.0);
}
"#;

const WGSL_BACKDROP_COMPOSITE: &str = r#"
struct CompositeParams {
    inv_and_size: vec4<f32>,
};

@group(0) @binding(0) var<uniform> cparams: CompositeParams;
@group(0) @binding(1) var blur_tex: texture_2d<f32>;
@group(0) @binding(2) var blur_sampler: sampler;

struct InstIn {
    @location(0) rect: vec4<f32>,
    @location(1) clip_rect: vec4<f32>,
    @location(2) radii: vec4<f32>,
    @location(3) params: vec4<f32>,
    @location(4) cm_r: vec4<f32>,
    @location(5) cm_g: vec4<f32>,
    @location(6) cm_b: vec4<f32>,
};

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) px: vec2<f32>,
    @location(1) center: vec2<f32>,
    @location(2) half_size: vec2<f32>,
    @location(3) clip_rect: vec4<f32>,
    @location(4) radii: vec4<f32>,
    @location(5) opacity: f32,
    @location(6) cm_r: vec4<f32>,
    @location(7) cm_g: vec4<f32>,
    @location(8) cm_b: vec4<f32>,
};

@vertex
fn vs_quad(@builtin(vertex_index) vid: u32, inst: InstIn) -> VsOut {
    var corner = vec2<f32>(0.0, 0.0);
    switch vid {
        case 0u: { corner = vec2<f32>(0.0, 0.0); }
        case 1u: { corner = vec2<f32>(1.0, 0.0); }
        case 2u: { corner = vec2<f32>(0.0, 1.0); }
        case 3u: { corner = vec2<f32>(0.0, 1.0); }
        case 4u: { corner = vec2<f32>(1.0, 0.0); }
        default: { corner = vec2<f32>(1.0, 1.0); }
    }
    let pad = 1.5;
    let ex0 = inst.rect.x - pad;
    let ey0 = inst.rect.y - pad;
    let ex1 = inst.rect.z + pad;
    let ey1 = inst.rect.w + pad;
    let px = vec2<f32>(mix(ex0, ex1, corner.x), mix(ey0, ey1, corner.y));
    let ndc = vec2<f32>(
        px.x * cparams.inv_and_size.x * 2.0 - 1.0,
        1.0 - px.y * cparams.inv_and_size.y * 2.0,
    );
    var out: VsOut;
    out.pos = vec4<f32>(ndc, 0.0, 1.0);
    out.px = px;
    out.center = vec2<f32>((inst.rect.x + inst.rect.z) * 0.5, (inst.rect.y + inst.rect.w) * 0.5);
    out.half_size = vec2<f32>((inst.rect.z - inst.rect.x) * 0.5, (inst.rect.w - inst.rect.y) * 0.5);
    out.clip_rect = inst.clip_rect;
    out.radii = inst.radii;
    out.opacity = inst.params.x;
    out.cm_r = inst.cm_r;
    out.cm_g = inst.cm_g;
    out.cm_b = inst.cm_b;
    return out;
}

@fragment
fn fs_quad(in: VsOut) -> @location(0) vec4<f32> {
    if (in.px.x < in.clip_rect.x || in.px.x > in.clip_rect.z
        || in.px.y < in.clip_rect.y || in.px.y > in.clip_rect.w) {
        discard;
    }
    let p = in.px - in.center;
    let r_pair = select(vec2<f32>(in.radii.x, in.radii.w), vec2<f32>(in.radii.y, in.radii.z), p.x >= 0.0);
    let r = select(r_pair.x, r_pair.y, p.y >= 0.0);
    let q = abs(p) - in.half_size + vec2<f32>(r, r);
    let dist = min(max(q.x, q.y), 0.0) + length(max(q, vec2<f32>(0.0, 0.0))) - r;
    let cov = clamp(0.5 - dist, 0.0, 1.0);
    let alpha = cov * in.opacity;
    if (alpha <= 0.001) {
        discard;
    }
    let uv = clamp(in.px * cparams.inv_and_size.xy, vec2<f32>(0.0), vec2<f32>(1.0));
    let rgb = textureSample(blur_tex, blur_sampler, uv).rgb;
    let out_rgb = max(
        vec3<f32>(
            dot(in.cm_r.xyz, rgb) + in.cm_r.w,
            dot(in.cm_g.xyz, rgb) + in.cm_g.w,
            dot(in.cm_b.xyz, rgb) + in.cm_b.w,
        ),
        vec3<f32>(0.0),
    );
    return vec4<f32>(out_rgb, alpha);
}
"#;

fn choose_half_format(target_format: wgpu::TextureFormat) -> wgpu::TextureFormat {
    if target_format.is_srgb() {
        wgpu::TextureFormat::Rgba8UnormSrgb
    } else if matches!(target_format, wgpu::TextureFormat::Rgba16Float) {
        wgpu::TextureFormat::Rgba16Float
    } else {
        wgpu::TextureFormat::Rgba8Unorm
    }
}

fn compute_gaussian_taps(sigma_half: f32) -> ([f32; 4], [f32; 4], [f32; 4], [f32; 4]) {
    let sigma = sigma_half.clamp(0.4, 32.0);
    // Cover +/-3*sigma smoothly across 12 discrete half-res taps paired into 6 linear fetches.
    let stride = (sigma / 4.0).max(1.0);
    let inv_2s2 = 0.5 / (sigma * sigma);
    let mut raw = [0.0_f32; 13];
    raw[0] = 1.0;
    let mut sum = 1.0_f32;
    for i in 1..=12 {
        let d = (i as f32) * stride;
        let w = (-d * d * inv_2s2).exp();
        raw[i] = w;
        sum += 2.0 * w;
    }
    for w in &mut raw {
        *w /= sum;
    }
    let mut pair_w = [0.0_f32; 6];
    let mut pair_o = [0.0_f32; 6];
    for k in 0..6 {
        let i0 = 2 * k + 1;
        let i1 = 2 * k + 2;
        let w = raw[i0] + raw[i1];
        pair_w[k] = w;
        pair_o[k] = if w > 1e-6 {
            (((i0 as f32) * raw[i0] + (i1 as f32) * raw[i1]) / w) * stride
        } else {
            (i0 as f32) * stride
        };
    }
    (
        [0.0, pair_o[0], pair_o[1], pair_o[2]],
        [pair_o[3], pair_o[4], pair_o[5], 0.0],
        [raw[0], pair_w[0], pair_w[1], pair_w[2]],
        [pair_w[3], pair_w[4], pair_w[5], 0.0],
    )
}

fn clamp_scissor(x0: f32, y0: f32, x1: f32, y1: f32, w: u32, h: u32) -> [u32; 4] {
    let sx0 = (x0.floor().max(0.0) as u32).min(w.saturating_sub(1));
    let sy0 = (y0.floor().max(0.0) as u32).min(h.saturating_sub(1));
    let sx1 = (x1.ceil().max(1.0) as u32).min(w).max(sx0 + 1);
    let sy1 = (y1.ceil().max(1.0) as u32).min(h).max(sy0 + 1);
    [sx0, sy0, sx1 - sx0, sy1 - sy0]
}

struct BlurResources {
    sampler: wgpu::Sampler,
    blur_shader: wgpu::ShaderModule,
    composite_shader: wgpu::ShaderModule,
    blur_bgl: wgpu::BindGroupLayout,
    composite_bgl: wgpu::BindGroupLayout,
    blur_pipeline_layout: wgpu::PipelineLayout,
    composite_pipeline_layout: wgpu::PipelineLayout,
    blur_pipelines: HashMap<wgpu::TextureFormat, wgpu::RenderPipeline>,
    composite_pipelines: HashMap<wgpu::TextureFormat, wgpu::RenderPipeline>,
    blur_uniform_buf: wgpu::Buffer,
    blur_uniform_cap: usize,
    composite_uniform_buf: wgpu::Buffer,
    instance_buf: wgpu::Buffer,
    instance_cap: usize,
}

/// Persistent GPU pass state for decoupled CSS `backdrop-filter: blur(...)` regions.
#[derive(Default)]
pub struct UiBackdropBlurPass {
    res: Option<BlurResources>,
    half_a: Option<(wgpu::Texture, wgpu::TextureView, wgpu::BindGroup)>,
    half_b: Option<(wgpu::Texture, wgpu::TextureView, wgpu::BindGroup)>,
    half_size: (u32, u32),
    half_format: Option<wgpu::TextureFormat>,
    full_copy: Option<(wgpu::Texture, wgpu::TextureView, wgpu::BindGroup)>,
    full_copy_size: (u32, u32),
    full_copy_format: Option<wgpu::TextureFormat>,
    cached_rects: Vec<UiBackdropBlurRect>,
    cached_target_size: (u32, u32),
    cached_ui_size: (u32, u32),
    buckets: Vec<SigmaBucket>,
    scratch_uniform_bytes: Vec<u8>,
    scratch_instance_bytes: Vec<u8>,
}

impl UiBackdropBlurPass {
    pub fn clear_and_destroy(&mut self) {
        if let Some((t, _, _)) = self.half_a.take() {
            t.destroy();
        }
        if let Some((t, _, _)) = self.half_b.take() {
            t.destroy();
        }
        if let Some((t, _, _)) = self.full_copy.take() {
            t.destroy();
        }
        if let Some(res) = self.res.take() {
            res.blur_uniform_buf.destroy();
            res.composite_uniform_buf.destroy();
            res.instance_buf.destroy();
        }
        self.half_size = (0, 0);
        self.half_format = None;
        self.full_copy_size = (0, 0);
        self.full_copy_format = None;
        self.cached_rects.clear();
        self.cached_target_size = (0, 0);
        self.cached_ui_size = (0, 0);
        self.buckets.clear();
    }

    fn ensure_resources<'a>(
        res_slot: &'a mut Option<BlurResources>,
        device: &wgpu::Device,
    ) -> &'a mut BlurResources {
        if res_slot.is_none() {
            let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("kernel.ui-backdrop-blur.sampler"),
                address_mode_u: wgpu::AddressMode::ClampToEdge,
                address_mode_v: wgpu::AddressMode::ClampToEdge,
                address_mode_w: wgpu::AddressMode::ClampToEdge,
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                mipmap_filter: wgpu::MipmapFilterMode::Nearest,
                ..Default::default()
            });
            let blur_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("kernel.ui-backdrop-blur.blur-wgsl"),
                source: wgpu::ShaderSource::Wgsl(WGSL_BACKDROP_BLUR.into()),
            });
            let composite_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("kernel.ui-backdrop-blur.composite-wgsl"),
                source: wgpu::ShaderSource::Wgsl(WGSL_BACKDROP_COMPOSITE.into()),
            });
            let blur_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("kernel.ui-backdrop-blur.blur-bgl"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Uniform,
                            has_dynamic_offset: true,
                            min_binding_size: std::num::NonZeroU64::new(BLUR_UNIFORM_BYTES),
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            view_dimension: wgpu::TextureViewDimension::D2,
                            multisampled: false,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 2,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        count: None,
                    },
                ],
            });
            let composite_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("kernel.ui-backdrop-blur.composite-bgl"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                        ty: wgpu::BindingType::Buffer {
                            ty: wgpu::BufferBindingType::Uniform,
                            has_dynamic_offset: false,
                            min_binding_size: std::num::NonZeroU64::new(COMPOSITE_UNIFORM_BYTES),
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            view_dimension: wgpu::TextureViewDimension::D2,
                            multisampled: false,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 2,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        count: None,
                    },
                ],
            });
            let blur_pipeline_layout =
                device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                    label: Some("kernel.ui-backdrop-blur.blur-pl"),
                    bind_group_layouts: &[Some(&blur_bgl)],
                    immediate_size: 0,
                });
            let composite_pipeline_layout =
                device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                    label: Some("kernel.ui-backdrop-blur.composite-pl"),
                    bind_group_layouts: &[Some(&composite_bgl)],
                    immediate_size: 0,
                });
            let init_uniform_cap = UNIFORM_STRIDE * 4;
            let blur_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.ui-backdrop-blur.blur-uniforms"),
                size: init_uniform_cap as u64,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            let mut init_cp = Vec::with_capacity(COMPOSITE_UNIFORM_BYTES as usize);
            write_f32s(&mut init_cp, &[1.0, 1.0, 1.0, 1.0]);
            let composite_uniform_buf =
                device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                    label: Some("kernel.ui-backdrop-blur.composite-uniform"),
                    contents: &init_cp,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                });
            let init_inst_cap = 16usize;
            let instance_buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.ui-backdrop-blur.instances"),
                size: (init_inst_cap * INSTANCE_STRIDE_BYTES) as u64,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            *res_slot = Some(BlurResources {
                sampler,
                blur_shader,
                composite_shader,
                blur_bgl,
                composite_bgl,
                blur_pipeline_layout,
                composite_pipeline_layout,
                blur_pipelines: HashMap::new(),
                composite_pipelines: HashMap::new(),
                blur_uniform_buf,
                blur_uniform_cap: init_uniform_cap,
                composite_uniform_buf,
                instance_buf,
                instance_cap: init_inst_cap,
            });
        }
        res_slot.as_mut().unwrap()
    }

    fn create_blur_bg(
        device: &wgpu::Device,
        res: &BlurResources,
        tex_view: &wgpu::TextureView,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.ui-backdrop-blur.blur-bg"),
            layout: &res.blur_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &res.blur_uniform_buf,
                        offset: 0,
                        size: std::num::NonZeroU64::new(BLUR_UNIFORM_BYTES),
                    }),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(tex_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&res.sampler),
                },
            ],
        })
    }

    fn create_composite_bg(
        device: &wgpu::Device,
        res: &BlurResources,
        tex_view: &wgpu::TextureView,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.ui-backdrop-blur.composite-bg"),
            layout: &res.composite_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: res.composite_uniform_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(tex_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&res.sampler),
                },
            ],
        })
    }

    /// Encodes live separable Gaussian blur + rounded-rect SDF composite onto `target_tex`.
    /// Returns `true` if passes were encoded into `encoder`.
    #[allow(clippy::too_many_arguments)]
    pub fn encode(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        encoder: &mut wgpu::CommandEncoder,
        target_tex: &wgpu::Texture,
        ui_width: u32,
        ui_height: u32,
        rects: &[UiBackdropBlurRect],
    ) -> bool {
        if rects.is_empty()
            || target_tex.sample_count() != 1
            || !target_tex.usage().contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
        {
            return false;
        }
        let target_w = target_tex.width().max(1);
        let target_h = target_tex.height().max(1);
        let target_fmt = target_tex.format();
        let direct_sample = target_tex.usage().contains(wgpu::TextureUsages::TEXTURE_BINDING);
        if !direct_sample && !target_tex.usage().contains(wgpu::TextureUsages::COPY_SRC) {
            return false;
        }

        let half_w = (target_w / 2).max(1);
        let half_h = (target_h / 2).max(1);
        let half_fmt = choose_half_format(target_fmt);

        let res = Self::ensure_resources(&mut self.res, device);

        // Ensure cached pipelines for half_fmt (blur) and target_fmt (composite).
        res.blur_pipelines.entry(half_fmt).or_insert_with(|| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("kernel.ui-backdrop-blur.blur-pso"),
                layout: Some(&res.blur_pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &res.blur_shader,
                    entry_point: Some("vs_fullscreen"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &res.blur_shader,
                    entry_point: Some("fs_blur"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: half_fmt,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
        });
        res.composite_pipelines.entry(target_fmt).or_insert_with(|| {
            let stride = INSTANCE_STRIDE_BYTES as u64;
            let attrs = [
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 0, shader_location: 0 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 16, shader_location: 1 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 32, shader_location: 2 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 48, shader_location: 3 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 64, shader_location: 4 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 80, shader_location: 5 },
                wgpu::VertexAttribute { format: wgpu::VertexFormat::Float32x4, offset: 96, shader_location: 6 },
            ];
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("kernel.ui-backdrop-blur.composite-pso"),
                layout: Some(&res.composite_pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &res.composite_shader,
                    entry_point: Some("vs_quad"),
                    compilation_options: Default::default(),
                    buffers: &[Some(wgpu::VertexBufferLayout {
                        array_stride: stride,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &attrs,
                    })],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &res.composite_shader,
                    entry_point: Some("fs_quad"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: target_fmt,
                        blend: Some(wgpu::BlendState {
                            color: wgpu::BlendComponent {
                                src_factor: wgpu::BlendFactor::SrcAlpha,
                                dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                                operation: wgpu::BlendOperation::Add,
                            },
                            alpha: wgpu::BlendComponent {
                                src_factor: wgpu::BlendFactor::Zero,
                                dst_factor: wgpu::BlendFactor::One,
                                operation: wgpu::BlendOperation::Add,
                            },
                        }),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
        });

        let mut uniform_buf_recreated = false;
        let data_dirty = self.cached_target_size != (target_w, target_h)
            || self.cached_ui_size != (ui_width, ui_height)
            || self.cached_rects != rects;

        if data_dirty {
            let sx = (target_w as f32) / (ui_width.max(1) as f32);
            let sy = (target_h as f32) / (ui_height.max(1) as f32);
            let s_avg = 0.5 * (sx + sy);

            self.scratch_instance_bytes.clear();
            self.scratch_uniform_bytes.clear();
            self.buckets.clear();

            // Group contiguous same-sigma rects so typical uniform-blur HUDs run a single H+V blur.
            let mut idx = 0usize;
            while idx < rects.len() {
                let q0 = (rects[idx].std_deviation * s_avg * 2.0).round() as u32;
                let start = idx;
                let mut ux0 = f32::INFINITY;
                let mut uy0 = f32::INFINITY;
                let mut ux1 = f32::NEG_INFINITY;
                let mut uy1 = f32::NEG_INFINITY;
                let mut sigma_max = 0.0_f32;
                while idx < rects.len() {
                    let q = (rects[idx].std_deviation * s_avg * 2.0).round() as u32;
                    if q != q0 {
                        break;
                    }
                    let r = &rects[idx];
                    let x0 = r.x0 * sx;
                    let y0 = r.y0 * sy;
                    let x1 = r.x1 * sx;
                    let y1 = r.y1 * sy;
                    let cx0 = r.clip_x0 * sx;
                    let cy0 = r.clip_y0 * sy;
                    let cx1 = r.clip_x1 * sx;
                    let cy1 = r.clip_y1 * sy;
                    ux0 = ux0.min(cx0);
                    uy0 = uy0.min(cy0);
                    ux1 = ux1.max(cx1);
                    uy1 = uy1.max(cy1);
                    sigma_max = sigma_max.max(r.std_deviation * s_avg);
                    write_f32s(&mut self.scratch_instance_bytes, &[x0, y0, x1, y1]);
                    write_f32s(&mut self.scratch_instance_bytes, &[cx0, cy0, cx1, cy1]);
                    write_f32s(
                        &mut self.scratch_instance_bytes,
                        &[
                            r.radii[0] * s_avg,
                            r.radii[1] * s_avg,
                            r.radii[2] * s_avg,
                            r.radii[3] * s_avg,
                        ],
                    );
                    write_f32s(&mut self.scratch_instance_bytes, &[r.opacity, 0.0, 0.0, 0.0]);
                    write_f32s(&mut self.scratch_instance_bytes, &r.color_matrix_rows[0]);
                    write_f32s(&mut self.scratch_instance_bytes, &r.color_matrix_rows[1]);
                    write_f32s(&mut self.scratch_instance_bytes, &r.color_matrix_rows[2]);
                    idx += 1;
                }
                let sigma_half = (sigma_max * 0.5).clamp(0.4, 32.0);
                let (offsets0, offsets1, weights0, weights1) = compute_gaussian_taps(sigma_half);
                let h_offset = self.scratch_uniform_bytes.len() as u32;
                // Pass 1 samples full-res source (target_w x target_h) into half_a (half_w x half_h).
                // Step by 2 full-res texels (= 1 half-res texel) per half-res Gaussian offset.
                push_blur_params(
                    &mut self.scratch_uniform_bytes,
                    [
                        2.0 / (target_w as f32),
                        0.0,
                        0.5 / (target_w as f32),
                        0.5 / (target_h as f32),
                    ],
                    [
                        1.0 - 0.5 / (target_w as f32),
                        1.0 - 0.5 / (target_h as f32),
                        0.0,
                        0.0,
                    ],
                    offsets0,
                    offsets1,
                    weights0,
                    weights1,
                );

                let v_offset = self.scratch_uniform_bytes.len() as u32;
                // Pass 2 samples half_a (half_w x half_h) into half_b (half_w x half_h).
                push_blur_params(
                    &mut self.scratch_uniform_bytes,
                    [
                        0.0,
                        1.0 / (half_h as f32),
                        0.5 / (half_w as f32),
                        0.5 / (half_h as f32),
                    ],
                    [
                        1.0 - 0.5 / (half_w as f32),
                        1.0 - 0.5 / (half_h as f32),
                        0.0,
                        0.0,
                    ],
                    offsets0,
                    offsets1,
                    weights0,
                    weights1,
                );

                // Tight half-res scissor boxes: H-pass pads vertically by 3*sigma_half for V-pass taps.
                let half_ux0 = ux0 * 0.5;
                let half_uy0 = uy0 * 0.5;
                let half_ux1 = ux1 * 0.5;
                let half_uy1 = uy1 * 0.5;
                let pad_y = (sigma_half * 3.0).ceil() + 2.0;
                let h_scissor = clamp_scissor(
                    half_ux0 - 2.0,
                    half_uy0 - pad_y,
                    half_ux1 + 2.0,
                    half_uy1 + pad_y,
                    half_w,
                    half_h,
                );
                let v_scissor = clamp_scissor(
                    half_ux0 - 2.0,
                    half_uy0 - 2.0,
                    half_ux1 + 2.0,
                    half_uy1 + 2.0,
                    half_w,
                    half_h,
                );
                self.buckets.push(SigmaBucket {
                    start_instance: start as u32,
                    end_instance: idx as u32,
                    h_uniform_offset: h_offset,
                    v_uniform_offset: v_offset,
                    h_scissor,
                    v_scissor,
                });
            }

            if self.scratch_uniform_bytes.len() > res.blur_uniform_cap {
                let new_cap = self.scratch_uniform_bytes.len().next_power_of_two();
                res.blur_uniform_buf.destroy();
                res.blur_uniform_buf = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.ui-backdrop-blur.blur-uniforms"),
                    size: new_cap as u64,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                res.blur_uniform_cap = new_cap;
                uniform_buf_recreated = true;
            }
            if !self.scratch_uniform_bytes.is_empty() {
                queue.write_buffer(&res.blur_uniform_buf, 0, &self.scratch_uniform_bytes);
            }

            let instance_count = self.scratch_instance_bytes.len() / INSTANCE_STRIDE_BYTES;
            if instance_count > res.instance_cap {
                let new_cap = instance_count.next_power_of_two();
                res.instance_buf.destroy();
                res.instance_buf = device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.ui-backdrop-blur.instances"),
                    size: (new_cap * INSTANCE_STRIDE_BYTES) as u64,
                    usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                });
                res.instance_cap = new_cap;
            }
            if !self.scratch_instance_bytes.is_empty() {
                queue.write_buffer(&res.instance_buf, 0, &self.scratch_instance_bytes);
            }

            if self.cached_target_size != (target_w, target_h) {
                let mut cp_bytes = Vec::with_capacity(COMPOSITE_UNIFORM_BYTES as usize);
                write_f32s(
                    &mut cp_bytes,
                    &[
                        1.0 / (target_w as f32),
                        1.0 / (target_h as f32),
                        target_w as f32,
                        target_h as f32,
                    ],
                );
                queue.write_buffer(&res.composite_uniform_buf, 0, &cp_bytes);
            }

            self.cached_rects.clear();
            self.cached_rects.extend_from_slice(rects);
            self.cached_target_size = (target_w, target_h);
            self.cached_ui_size = (ui_width, ui_height);
        }

        // Ensure persistent half-res ping-pong textures.
        if self.half_a.is_none()
            || self.half_size != (half_w, half_h)
            || self.half_format != Some(half_fmt)
        {
            if let Some((old, _, _)) = self.half_a.take() {
                old.destroy();
            }
            if let Some((old, _, _)) = self.half_b.take() {
                old.destroy();
            }
            let make_half = |label: &'static str| {
                let tex = device.create_texture(&wgpu::TextureDescriptor {
                    label: Some(label),
                    size: wgpu::Extent3d {
                        width: half_w,
                        height: half_h,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: half_fmt,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                        | wgpu::TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                });
                let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                (tex, view)
            };
            let (ta, va) = make_half("kernel.ui-backdrop-blur.half-a");
            let (tb, vb) = make_half("kernel.ui-backdrop-blur.half-b");
            let bga = Self::create_blur_bg(device, res, &va);
            let bgb = Self::create_composite_bg(device, res, &vb);
            self.half_a = Some((ta, va, bga));
            self.half_b = Some((tb, vb, bgb));
            self.half_size = (half_w, half_h);
            self.half_format = Some(half_fmt);
        } else if uniform_buf_recreated {
            if let Some((_, ref va, ref mut bga)) = self.half_a {
                *bga = Self::create_blur_bg(device, res, va);
            }
            if let Some((_, ref vf, ref mut bgf)) = self.full_copy {
                *bgf = Self::create_blur_bg(device, res, vf);
            }
        }

        // Ensure full-res copy only when target lacks TEXTURE_BINDING (e.g. swapchain surface).
        if !direct_sample {
            if self.full_copy.is_none()
                || self.full_copy_size != (target_w, target_h)
                || self.full_copy_format != Some(target_fmt)
            {
                if let Some((old, _, _)) = self.full_copy.take() {
                    old.destroy();
                }
                let tex = device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("kernel.ui-backdrop-blur.full-copy"),
                    size: wgpu::Extent3d {
                        width: target_w,
                        height: target_h,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: target_fmt,
                    usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING,
                    view_formats: &[],
                });
                let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                let bg = Self::create_blur_bg(device, res, &view);
                self.full_copy = Some((tex, view, bg));
                self.full_copy_size = (target_w, target_h);
                self.full_copy_format = Some(target_fmt);
            }
        }

        let target_view = target_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let direct_src_bg = if direct_sample {
            Some(Self::create_blur_bg(device, res, &target_view))
        } else {
            None
        };

        let blur_pso = &res.blur_pipelines[&half_fmt];
        let composite_pso = &res.composite_pipelines[&target_fmt];
        let (_, ref half_a_view, ref half_a_bg) = *self.half_a.as_ref().unwrap();
        let (_, ref half_b_view, ref half_b_bg) = *self.half_b.as_ref().unwrap();

        if let Some((ref copy_tex, _, _)) = self.full_copy {
            if !direct_sample {
                encoder.copy_texture_to_texture(
                    target_tex.as_image_copy(),
                    copy_tex.as_image_copy(),
                    target_tex.size(),
                );
            }
        }
        let pass1_src_bg = match (&direct_src_bg, &self.full_copy) {
            (Some(bg), _) => bg,
            (None, Some((_, _, bg))) => bg,
            _ => return false,
        };

        for bucket in &self.buckets {
            // Pass 1: Horizontal separable Gaussian blur (source -> half_a).
            {
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.ui-backdrop-blur.h"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: half_a_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    ..Default::default()
                });
                rp.set_pipeline(blur_pso);
                rp.set_scissor_rect(
                    bucket.h_scissor[0],
                    bucket.h_scissor[1],
                    bucket.h_scissor[2],
                    bucket.h_scissor[3],
                );
                rp.set_bind_group(0, pass1_src_bg, &[bucket.h_uniform_offset]);
                rp.draw(0..3, 0..1);
            }

            // Pass 2: Vertical separable Gaussian blur (half_a -> half_b).
            {
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.ui-backdrop-blur.v"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: half_b_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    ..Default::default()
                });
                rp.set_pipeline(blur_pso);
                rp.set_scissor_rect(
                    bucket.v_scissor[0],
                    bucket.v_scissor[1],
                    bucket.v_scissor[2],
                    bucket.v_scissor[3],
                );
                rp.set_bind_group(0, half_a_bg, &[bucket.v_uniform_offset]);
                rp.draw(0..3, 0..1);
            }

            // Pass 3: Instanced rounded-rect SDF composite (half_b -> target_tex).
            {
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.ui-backdrop-blur.composite"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &target_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Load,
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    ..Default::default()
                });
                rp.set_pipeline(composite_pso);
                rp.set_bind_group(0, half_b_bg, &[]);
                rp.set_vertex_buffer(0, res.instance_buf.slice(..));
                rp.draw(0..6, bucket.start_instance..bucket.end_instance);
            }
        }

        true
    }
}
