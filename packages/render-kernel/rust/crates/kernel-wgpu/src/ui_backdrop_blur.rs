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

/// Tight downsampled scissor pair for one spatially clustered blur region within a [`SigmaBucket`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlurClusterScissor {
    pub h_scissor: [u32; 4],
    pub v_scissor: [u32; 4],
}

/// Diagnostic metrics for the most recently encoded [`UiBackdropBlurPass`] configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct UiBackdropBlurStats {
    pub bucket_count: u32,
    pub cluster_count: u32,
    pub render_pass_count: u32,
    pub h_scissor_area_px: u64,
    pub v_scissor_area_px: u64,
    pub half_target_area_px: u64,
    pub copy_region_area_px: u64,
    pub full_target_area_px: u64,
}

#[derive(Clone)]
struct SigmaBucket {
    start_instance: u32,
    end_instance: u32,
    h_uniform_offset: u32,
    v_uniform_offset: u32,
    clusters: Vec<BlurClusterScissor>,
    copy_regions: Vec<([u32; 2], [u32; 2])>,
}

/// Ratio cap (`1.5x`) for 2D agglomerative clustering: two clusters merge iff the area of their
/// padded union bounding box does not exceed `1.5 * (area_a + area_b)`.
const SPATIAL_CLUSTER_MERGE_AREA_RATIO: f32 = 1.5;

#[derive(Clone, Copy)]
struct ClusterBox2D {
    /// Unpadded visible bounds (in target or downsampled space).
    ux0: f32,
    uy0: f32,
    ux1: f32,
    uy1: f32,
    /// Kernel-inflated bounds clamped to target/downsampled dimensions, used for proximity & area test.
    px0: f32,
    py0: f32,
    px1: f32,
    py1: f32,
}

impl ClusterBox2D {
    #[inline]
    fn padded_area(&self) -> f32 {
        (self.px1 - self.px0).max(0.0) * (self.py1 - self.py0).max(0.0)
    }

    #[inline]
    fn merge_with(&self, other: &Self) -> Self {
        Self {
            ux0: self.ux0.min(other.ux0),
            uy0: self.uy0.min(other.uy0),
            ux1: self.ux1.max(other.ux1),
            uy1: self.uy1.max(other.uy1),
            px0: self.px0.min(other.px0),
            py0: self.py0.min(other.py0),
            px1: self.px1.max(other.px1),
            py1: self.py1.max(other.py1),
        }
    }
}

fn cluster_2d_boxes(mut items: Vec<ClusterBox2D>, clustering_enabled: bool) -> Vec<ClusterBox2D> {
    if items.len() <= 1 {
        return items;
    }
    if !clustering_enabled {
        let mut acc = items[0];
        for item in &items[1..] {
            acc = acc.merge_with(item);
        }
        items.clear();
        items.push(acc);
        return items;
    }

    while items.len() > 1 {
        let mut best_pair: Option<(usize, usize, f32)> = None;
        for i in 0..items.len() {
            let area_i = items[i].padded_area();
            for j in (i + 1)..items.len() {
                let sum_area = (area_i + items[j].padded_area()).max(1e-3);
                let merged = items[i].merge_with(&items[j]);
                let union_area = merged.padded_area();
                if union_area <= SPATIAL_CLUSTER_MERGE_AREA_RATIO * sum_area {
                    let ratio = union_area / sum_area;
                    if best_pair.is_none_or(|(_, _, best_r)| ratio < best_r) {
                        best_pair = Some((i, j, ratio));
                    }
                }
            }
        }
        if let Some((i, j, _)) = best_pair {
            items[i] = items[i].merge_with(&items[j]);
            items.swap_remove(j);
        } else {
            break;
        }
    }

    items.sort_by(|a, b| a.uy0.total_cmp(&b.uy0).then_with(|| a.ux0.total_cmp(&b.ux0)));
    items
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

/// Per-frame prepared handle returned by [`UiBackdropBlurPass::prepare_stages`] for encoding
/// one or more Z-interleaved blur stages into a single `wgpu::CommandEncoder` without mid-frame
/// queue flushes or buffer overwrites.
pub struct PreparedBackdropBlur {
    direct_src_bg: Option<wgpu::BindGroup>,
    target_fmt: wgpu::TextureFormat,
    half_fmt: wgpu::TextureFormat,
    direct_sample: bool,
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
    cached_stage_ranges: Vec<(usize, usize)>,
    cached_target_size: (u32, u32),
    cached_ui_size: (u32, u32),
    cached_copy_region: Option<([u32; 2], [u32; 2])>,
    cached_copy_regions: Vec<([u32; 2], [u32; 2])>,
    spatial_clustering_override: Option<bool>,
    buckets: Vec<SigmaBucket>,
    stage_bucket_ranges: Vec<std::ops::Range<usize>>,
    scratch_uniform_bytes: Vec<u8>,
    scratch_instance_bytes: Vec<u8>,
    unclustered_full_oracle: bool,
    rebuild_count: u64,
}

impl UiBackdropBlurPass {
    /// Toggles Golden Reference unclustered full-viewport blur mode (disables single-bucket
    /// coalescing, tight downsampled scissors, cached bucket reuse, and partial backdrop copy).
    #[inline]
    pub fn set_unclustered_full_oracle(&mut self, enabled: bool) {
        if self.unclustered_full_oracle != enabled {
            self.unclustered_full_oracle = enabled;
            self.cached_rects.clear();
            self.cached_stage_ranges.clear();
            self.cached_copy_region = None;
        }
    }

    /// Returns total downsampled texel area `sum(h_w*h_h + v_w*v_h)` across active blur clusters.
    pub fn last_scissor_pixel_area(&self) -> u64 {
        let stats = self.last_stats();
        stats.h_scissor_area_px + stats.v_scissor_area_px
    }

    /// Estimates GPU VRAM allocated for half-res ping-pong targets, full copy texture, and buffers.
    pub fn estimated_vram_bytes(&self) -> u64 {
        let mut bytes = 0u64;
        if self.half_a.is_some() {
            bytes += u64::from(self.half_size.0) * u64::from(self.half_size.1) * 4;
        }
        if self.half_b.is_some() {
            bytes += u64::from(self.half_size.0) * u64::from(self.half_size.1) * 4;
        }
        if self.full_copy.is_some() {
            bytes += u64::from(self.full_copy_size.0) * u64::from(self.full_copy_size.1) * 4;
        }
        if let Some(ref res) = self.res {
            bytes += res.blur_uniform_cap as u64;
            bytes += COMPOSITE_UNIFORM_BYTES;
            bytes += (res.instance_cap * INSTANCE_STRIDE_BYTES) as u64;
        }
        bytes
    }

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
        self.cached_stage_ranges.clear();
        self.cached_copy_region = None;
        self.cached_copy_regions.clear();
        self.cached_target_size = (0, 0);
        self.cached_ui_size = (0, 0);
        self.buckets.clear();
        self.stage_bucket_ranges.clear();
    }

    #[cfg(test)]
    pub fn rebuild_count(&self) -> u64 {
        self.rebuild_count
    }

    fn stages_match_cache(
        cached_rects: &[UiBackdropBlurRect],
        cached_stage_ranges: &[(usize, usize)],
        stages: &[&[UiBackdropBlurRect]],
    ) -> bool {
        if cached_stage_ranges.len() != stages.len() {
            return false;
        }
        for (stage, &(start, end)) in stages.iter().zip(cached_stage_ranges.iter()) {
            if cached_rects.get(start..end) != Some(*stage) {
                return false;
            }
        }
        true
    }

    /// Enables or disables 2D spatial scissor clustering (defaults to `true`; `false` forces single
    /// union scissor per sigma bucket for Golden Differential Oracle validation).
    pub fn set_spatial_clustering_enabled(&mut self, enabled: bool) {
        if self.spatial_clustering_enabled() != enabled {
            self.spatial_clustering_override = Some(enabled);
            self.cached_target_size = (0, 0);
        } else {
            self.spatial_clustering_override = Some(enabled);
        }
    }

    /// Returns whether 2D spatial scissor clustering is active.
    #[inline]
    pub fn spatial_clustering_enabled(&self) -> bool {
        self.spatial_clustering_override.unwrap_or(true)
    }

    /// Returns the overall bounding full-resolution copy region `([x, y], [w, h])` for `!direct_sample` targets.
    #[inline]
    pub fn cached_copy_region(&self) -> Option<([u32; 2], [u32; 2])> {
        self.cached_copy_region
    }

    /// Returns the clustered full-resolution copy sub-regions for `!direct_sample` targets.
    #[inline]
    pub fn cached_copy_regions(&self) -> &[([u32; 2], [u32; 2])] {
        &self.cached_copy_regions
    }

    /// Returns diagnostic pass/cluster/area metrics for the most recently encoded blur layout.
    pub fn last_stats(&self) -> UiBackdropBlurStats {
        let bucket_count = self.buckets.len() as u32;
        let mut cluster_count = 0u32;
        let mut h_scissor_area_px = 0u64;
        let mut v_scissor_area_px = 0u64;
        for b in &self.buckets {
            cluster_count += b.clusters.len() as u32;
            for c in &b.clusters {
                h_scissor_area_px += u64::from(c.h_scissor[2]) * u64::from(c.h_scissor[3]);
                v_scissor_area_px += u64::from(c.v_scissor[2]) * u64::from(c.v_scissor[3]);
            }
        }
        let copy_region_area_px: u64 = self
            .cached_copy_regions
            .iter()
            .map(|&(_, [cw, ch])| u64::from(cw) * u64::from(ch))
            .sum();
        UiBackdropBlurStats {
            bucket_count,
            cluster_count,
            render_pass_count: bucket_count * 3,
            h_scissor_area_px,
            v_scissor_area_px,
            half_target_area_px: u64::from(self.half_size.0) * u64::from(self.half_size.1),
            copy_region_area_px,
            full_target_area_px: u64::from(self.cached_target_size.0)
                * u64::from(self.cached_target_size.1),
        }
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
        deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        deferred_textures: Option<&mut Vec<wgpu::Texture>>,
        target_tex: &wgpu::Texture,
        ui_width: u32,
        ui_height: u32,
        rects: &[UiBackdropBlurRect],
    ) -> bool {
        if rects.is_empty() {
            return false;
        }
        let target_view = target_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let Some(prepared) = self.prepare_stages(
            device,
            queue,
            deferred_buffers,
            deferred_textures,
            target_tex,
            &target_view,
            ui_width,
            ui_height,
            &[rects],
        ) else {
            return false;
        };
        self.encode_prepared_stage(encoder, target_tex, &target_view, &prepared, 0)
    }

    /// Prepares GPU buffers, uniform offsets, spatial clusters, and ping-pong textures once per
    /// frame for one or more Z-interleaved blur stages so every stage can later be encoded into
    /// the SAME `wgpu::CommandEncoder` via [`Self::encode_prepared_stage`] without mid-frame
    /// `queue.submit()` flushes or per-stage cache thrashing.
    #[allow(clippy::too_many_arguments)]
    pub fn prepare_stages(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        mut deferred_textures: Option<&mut Vec<wgpu::Texture>>,
        target_tex: &wgpu::Texture,
        target_view: &wgpu::TextureView,
        ui_width: u32,
        ui_height: u32,
        stages: &[&[UiBackdropBlurRect]],
    ) -> Option<PreparedBackdropBlur> {
        if stages.iter().all(|s| s.is_empty())
            || target_tex.sample_count() != 1
            || !target_tex.usage().contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
        {
            return None;
        }
        let target_w = target_tex.width().max(1);
        let target_h = target_tex.height().max(1);
        let target_fmt = target_tex.format();
        let direct_sample = target_tex.usage().contains(wgpu::TextureUsages::TEXTURE_BINDING);
        if !direct_sample && !target_tex.usage().contains(wgpu::TextureUsages::COPY_SRC) {
            return None;
        }

        const BLUR_DOWNSAMPLE: u32 = if cfg!(any(target_os = "android", target_os = "ios")) {
            4
        } else {
            2
        };
        let ds = BLUR_DOWNSAMPLE as f32;
        let half_w = (target_w / BLUR_DOWNSAMPLE).max(1);
        let half_h = (target_h / BLUR_DOWNSAMPLE).max(1);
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
        let data_dirty = self.unclustered_full_oracle
            || self.cached_target_size != (target_w, target_h)
            || self.cached_ui_size != (ui_width, ui_height)
            || !Self::stages_match_cache(&self.cached_rects, &self.cached_stage_ranges, stages);

        if data_dirty {
            let sx = (target_w as f32) / (ui_width.max(1) as f32);
            let sy = (target_h as f32) / (ui_height.max(1) as f32);
            let s_avg = 0.5 * (sx + sy);

            self.scratch_instance_bytes.clear();
            self.scratch_uniform_bytes.clear();
            self.buckets.clear();
            self.stage_bucket_ranges.clear();
            self.cached_copy_regions.clear();
            self.cached_copy_region = None;
            self.cached_rects.clear();
            self.cached_stage_ranges.clear();

            let coalesce_single_bucket = !self.unclustered_full_oracle
                && cfg!(any(target_os = "android", target_os = "ios"));
            let clustering_enabled = !self.unclustered_full_oracle
                && self.spatial_clustering_override.unwrap_or(true);
            let target_wf = target_w as f32;
            let target_hf = target_h as f32;
            let half_wf = half_w as f32;
            let half_hf = half_h as f32;
            let scale_hx = half_wf / target_wf;
            let scale_hy = half_hf / target_hf;
            let fx_scale = target_wf / half_wf;
            let fy_scale = target_hf / half_hf;
            let mut raw_copy_boxes: Vec<ClusterBox2D> = Vec::new();
            let mut visible_vis_rects: Vec<[f32; 4]> = Vec::new();

            for &rects in stages {
                let rect_start = self.cached_rects.len();
                self.cached_rects.extend_from_slice(rects);
                self.cached_stage_ranges
                    .push((rect_start, self.cached_rects.len()));
                let bucket_start = self.buckets.len();

                // Group contiguous same-sigma rects within this Z-stage (or coalesce into a single
                // pass on mobile TBDR GPUs to avoid repeated full-screen swapchain LoadOp::Load
                // read-modify-writes).
                let mut idx = 0usize;
                while idx < rects.len() {
                    let q0 = (rects[idx].std_deviation * s_avg * 2.0).round() as u32;
                    let start_instance =
                        (self.scratch_instance_bytes.len() / INSTANCE_STRIDE_BYTES) as u32;
                    let mut sigma_max = 0.0_f32;
                    visible_vis_rects.clear();
                    while idx < rects.len() {
                        if !coalesce_single_bucket {
                            let q = (rects[idx].std_deviation * s_avg * 2.0).round() as u32;
                            if q != q0 {
                                break;
                            }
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
                        let vis_x0 = (x0 - 1.5).max(cx0).clamp(0.0, target_wf);
                        let vis_y0 = (y0 - 1.5).max(cy0).clamp(0.0, target_hf);
                        let vis_x1 = (x1 + 1.5).min(cx1).clamp(0.0, target_wf);
                        let vis_y1 = (y1 + 1.5).min(cy1).clamp(0.0, target_hf);
                        if vis_x1 > vis_x0 && vis_y1 > vis_y0 {
                            visible_vis_rects.push([vis_x0, vis_y0, vis_x1, vis_y1]);
                        }
                        let sigma_px = r.std_deviation * s_avg;
                        sigma_max = sigma_max.max(sigma_px);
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
                    let end_instance =
                        (self.scratch_instance_bytes.len() / INSTANCE_STRIDE_BYTES) as u32;
                    if visible_vis_rects.is_empty() {
                        continue;
                    }

                    let sigma_half = (sigma_max / ds).clamp(0.4, 32.0);
                    let (offsets0, offsets1, weights0, weights1) = compute_gaussian_taps(sigma_half);
                    let h_offset = self.scratch_uniform_bytes.len() as u32;
                    // Pass 1 samples full-res source (target_w x target_h) into downsampled half_a.
                    // Step by `ds` full-res texels (= 1 downsampled texel) per Gaussian offset.
                    push_blur_params(
                        &mut self.scratch_uniform_bytes,
                        [
                            ds / target_wf,
                            0.0,
                            0.5 / target_wf,
                            0.5 / target_hf,
                        ],
                        [
                            1.0 - 0.5 / target_wf,
                            1.0 - 0.5 / target_hf,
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
                            1.0 / half_hf,
                            0.5 / half_wf,
                            0.5 / half_hf,
                        ],
                        [
                            1.0 - 0.5 / half_wf,
                            1.0 - 0.5 / half_hf,
                            0.0,
                            0.0,
                        ],
                        offsets0,
                        offsets1,
                        weights0,
                        weights1,
                    );

                    let (clusters, copy_regions) = if self.unclustered_full_oracle {
                        (
                            vec![BlurClusterScissor {
                                h_scissor: [0, 0, half_w, half_h],
                                v_scissor: [0, 0, half_w, half_h],
                            }],
                            vec![([0, 0], [target_w, target_h])],
                        )
                    } else {
                        // Cover both ~3*sigma_half and the outermost 12-tap linear fetch offset `offsets1[2]`
                        // (which reaches up to 12 downsampled texels when `sigma_half < 4` due to `stride >= 1`).
                        let tap_radius_half = offsets1[2].max(sigma_half * 3.0).ceil() + 2.0;
                        let seed_boxes: Vec<ClusterBox2D> = visible_vis_rects
                            .iter()
                            .map(|&[vx0, vy0, vx1, vy1]| {
                                let hx0 = vx0 * scale_hx;
                                let hy0 = vy0 * scale_hy;
                                let hx1 = vx1 * scale_hx;
                                let hy1 = vy1 * scale_hy;
                                let px0 = (hx0 - tap_radius_half).clamp(0.0, half_wf);
                                let py0 = (hy0 - tap_radius_half).clamp(0.0, half_hf);
                                let px1 = (hx1 + tap_radius_half).clamp(0.0, half_wf).max(px0 + 1.0);
                                let py1 = (hy1 + tap_radius_half).clamp(0.0, half_hf).max(py0 + 1.0);
                                ClusterBox2D {
                                    ux0: hx0,
                                    uy0: hy0,
                                    ux1: hx1,
                                    uy1: hy1,
                                    px0,
                                    py0,
                                    px1,
                                    py1,
                                }
                            })
                            .collect();
                        let merged_clusters = cluster_2d_boxes(seed_boxes, clustering_enabled);
                        let copy_pad_x = tap_radius_half * fx_scale + 2.0;
                        let copy_pad_y = fy_scale + 2.0;
                        let mut bucket_raw_copies: Vec<ClusterBox2D> =
                            Vec::with_capacity(merged_clusters.len());
                        let mut clusters = Vec::with_capacity(merged_clusters.len());
                        for c in &merged_clusters {
                            let v_scissor = clamp_scissor(
                                c.ux0 - 2.0,
                                c.uy0 - 2.0,
                                c.ux1 + 2.0,
                                c.uy1 + 2.0,
                                half_w,
                                half_h,
                            );
                            let vx0 = v_scissor[0] as f32;
                            let vy0 = v_scissor[1] as f32;
                            let vx1 = (v_scissor[0] + v_scissor[2]) as f32;
                            let vy1 = (v_scissor[1] + v_scissor[3]) as f32;
                            let h_scissor = clamp_scissor(
                                vx0,
                                vy0 - tap_radius_half,
                                vx1,
                                vy1 + tap_radius_half,
                                half_w,
                                half_h,
                            );
                            clusters.push(BlurClusterScissor {
                                h_scissor,
                                v_scissor,
                            });

                            let cfx0 = ((h_scissor[0] as f32) * fx_scale - copy_pad_x).clamp(0.0, target_wf);
                            let cfy0 = ((h_scissor[1] as f32) * fy_scale - copy_pad_y).clamp(0.0, target_hf);
                            let cfx1 = (((h_scissor[0] + h_scissor[2]) as f32) * fx_scale + copy_pad_x)
                                .clamp(0.0, target_wf)
                                .max(cfx0 + 1.0);
                            let cfy1 = (((h_scissor[1] + h_scissor[3]) as f32) * fy_scale + copy_pad_y)
                                .clamp(0.0, target_hf)
                                .max(cfy0 + 1.0);
                            let copy_box = ClusterBox2D {
                                ux0: cfx0,
                                uy0: cfy0,
                                ux1: cfx1,
                                uy1: cfy1,
                                px0: cfx0,
                                py0: cfy0,
                                px1: cfx1,
                                py1: cfy1,
                            };
                            bucket_raw_copies.push(copy_box);
                            raw_copy_boxes.push(copy_box);
                        }

                        let merged_bucket_copies = cluster_2d_boxes(bucket_raw_copies, clustering_enabled);
                        let mut copy_regions = Vec::with_capacity(merged_bucket_copies.len());
                        for cb in &merged_bucket_copies {
                            let [cx, cy, cw, ch] =
                                clamp_scissor(cb.ux0, cb.uy0, cb.ux1, cb.uy1, target_w, target_h);
                            if cw > 0 && ch > 0 {
                                copy_regions.push(([cx, cy], [cw, ch]));
                            }
                        }
                        (clusters, copy_regions)
                    };
                    self.buckets.push(SigmaBucket {
                        start_instance,
                        end_instance,
                        h_uniform_offset: h_offset,
                        v_uniform_offset: v_offset,
                        clusters,
                        copy_regions,
                    });
                }
                self.stage_bucket_ranges.push(bucket_start..self.buckets.len());
            }

            if self.unclustered_full_oracle {
                self.cached_copy_regions.push(([0, 0], [target_w, target_h]));
                self.cached_copy_region = None;
            } else if !raw_copy_boxes.is_empty() {
                let merged_copies = cluster_2d_boxes(raw_copy_boxes, clustering_enabled);
                let mut bx0 = u32::MAX;
                let mut by0 = u32::MAX;
                let mut bx1 = 0u32;
                let mut by1 = 0u32;
                for cb in &merged_copies {
                    let [cx, cy, cw, ch] =
                        clamp_scissor(cb.ux0, cb.uy0, cb.ux1, cb.uy1, target_w, target_h);
                    if cw > 0 && ch > 0 {
                        bx0 = bx0.min(cx);
                        by0 = by0.min(cy);
                        bx1 = bx1.max(cx + cw);
                        by1 = by1.max(cy + ch);
                        self.cached_copy_regions.push(([cx, cy], [cw, ch]));
                    }
                }
                if bx1 > bx0 && by1 > by0 {
                    self.cached_copy_region = Some(([bx0, by0], [bx1 - bx0, by1 - by0]));
                }
            }

            if self.scratch_uniform_bytes.len() > res.blur_uniform_cap {
                let new_cap = self.scratch_uniform_bytes.len().next_power_of_two();
                let old = std::mem::replace(
                    &mut res.blur_uniform_buf,
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("kernel.ui-backdrop-blur.blur-uniforms"),
                        size: new_cap as u64,
                        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                );
                if let Some(list) = deferred_buffers.as_deref_mut() {
                    list.push(old);
                } else {
                    old.destroy();
                }
                res.blur_uniform_cap = new_cap;
                uniform_buf_recreated = true;
            }
            if !self.scratch_uniform_bytes.is_empty() {
                queue.write_buffer(&res.blur_uniform_buf, 0, &self.scratch_uniform_bytes);
            }

            let instance_count = self.scratch_instance_bytes.len() / INSTANCE_STRIDE_BYTES;
            if instance_count > res.instance_cap {
                let new_cap = instance_count.next_power_of_two();
                let old = std::mem::replace(
                    &mut res.instance_buf,
                    device.create_buffer(&wgpu::BufferDescriptor {
                        label: Some("kernel.ui-backdrop-blur.instances"),
                        size: (new_cap * INSTANCE_STRIDE_BYTES) as u64,
                        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                );
                if let Some(list) = deferred_buffers.as_deref_mut() {
                    list.push(old);
                } else {
                    old.destroy();
                }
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

            self.cached_target_size = (target_w, target_h);
            self.cached_ui_size = (ui_width, ui_height);
            self.rebuild_count = self.rebuild_count.saturating_add(1);
        }

        // Ensure persistent half-res ping-pong textures.
        if self.half_a.is_none()
            || self.half_size != (half_w, half_h)
            || self.half_format != Some(half_fmt)
        {
            if let Some((old, _, _)) = self.half_a.take() {
                if let Some(list) = deferred_textures.as_deref_mut() {
                    list.push(old);
                } else {
                    old.destroy();
                }
            }
            if let Some((old, _, _)) = self.half_b.take() {
                if let Some(list) = deferred_textures.as_deref_mut() {
                    list.push(old);
                } else {
                    old.destroy();
                }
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
        }

        // Ensure full-res copy only when target lacks TEXTURE_BINDING (e.g. swapchain surface).
        if !direct_sample {
            if self.full_copy.is_none()
                || self.full_copy_size != (target_w, target_h)
                || self.full_copy_format != Some(target_fmt)
            {
                if let Some((old, _, _)) = self.full_copy.take() {
                    if let Some(list) = deferred_textures.as_deref_mut() {
                        list.push(old);
                    } else {
                        old.destroy();
                    }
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
                    usage: if cfg!(test) {
                        wgpu::TextureUsages::COPY_DST
                            | wgpu::TextureUsages::TEXTURE_BINDING
                            | wgpu::TextureUsages::COPY_SRC
                    } else {
                        wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING
                    },
                    view_formats: &[],
                });
                let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                let bg = Self::create_blur_bg(device, res, &view);
                self.full_copy = Some((tex, view, bg));
                self.full_copy_size = (target_w, target_h);
                self.full_copy_format = Some(target_fmt);
            } else if uniform_buf_recreated {
                if let Some((_, ref vf, ref mut bgf)) = self.full_copy {
                    *bgf = Self::create_blur_bg(device, res, vf);
                }
            }
        }

        if self.buckets.is_empty() {
            return None;
        }

        let direct_src_bg = if direct_sample {
            Some(Self::create_blur_bg(device, res, target_view))
        } else {
            None
        };

        Some(PreparedBackdropBlur {
            direct_src_bg,
            target_fmt,
            half_fmt,
            direct_sample,
        })
    }

    /// Encodes a single prepared Z-stage (`stage_idx`) into `encoder` using the disjoint uniform
    /// and instance ranges staged by [`Self::prepare_stages`]. Multiple stages may be interleaved
    /// with arbitrary compositor quad passes in the same `wgpu::CommandEncoder` without flushing.
    pub fn encode_prepared_stage(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        target_tex: &wgpu::Texture,
        target_view: &wgpu::TextureView,
        prepared: &PreparedBackdropBlur,
        stage_idx: usize,
    ) -> bool {
        let Some(range) = self.stage_bucket_ranges.get(stage_idx) else {
            return false;
        };
        let stage_buckets = &self.buckets[range.clone()];
        if stage_buckets.is_empty() {
            return false;
        }
        let Some(ref res) = self.res else {
            return false;
        };
        let (Some(blur_pso), Some(composite_pso)) = (
            res.blur_pipelines.get(&prepared.half_fmt),
            res.composite_pipelines.get(&prepared.target_fmt),
        ) else {
            return false;
        };
        let (Some((_, ref half_a_view, ref half_a_bg)), Some((_, ref half_b_view, ref half_b_bg))) =
            (&self.half_a, &self.half_b)
        else {
            return false;
        };
        let pass1_src_bg = match (&prepared.direct_src_bg, &self.full_copy) {
            (Some(bg), _) => bg,
            (None, Some((_, _, bg))) => bg,
            _ => return false,
        };

        let mut encoded_any = false;
        for bucket in stage_buckets {
            if bucket.clusters.is_empty() {
                continue;
            }
            encoded_any = true;
            if !prepared.direct_sample {
                if let Some((ref copy_tex, _, _)) = self.full_copy {
                    if !bucket.copy_regions.is_empty() {
                        for &([ox, oy], [cw, ch]) in &bucket.copy_regions {
                            let mut src_copy = target_tex.as_image_copy();
                            src_copy.origin = wgpu::Origin3d { x: ox, y: oy, z: 0 };
                            let mut dst_copy = copy_tex.as_image_copy();
                            dst_copy.origin = wgpu::Origin3d { x: ox, y: oy, z: 0 };
                            encoder.copy_texture_to_texture(
                                src_copy,
                                dst_copy,
                                wgpu::Extent3d {
                                    width: cw,
                                    height: ch,
                                    depth_or_array_layers: 1,
                                },
                            );
                        }
                    } else if let Some(([ox, oy], [cw, ch])) = self.cached_copy_region {
                        let mut src_copy = target_tex.as_image_copy();
                        src_copy.origin = wgpu::Origin3d { x: ox, y: oy, z: 0 };
                        let mut dst_copy = copy_tex.as_image_copy();
                        dst_copy.origin = wgpu::Origin3d { x: ox, y: oy, z: 0 };
                        encoder.copy_texture_to_texture(
                            src_copy,
                            dst_copy,
                            wgpu::Extent3d {
                                width: cw,
                                height: ch,
                                depth_or_array_layers: 1,
                            },
                        );
                    } else {
                        encoder.copy_texture_to_texture(
                            target_tex.as_image_copy(),
                            copy_tex.as_image_copy(),
                            target_tex.size(),
                        );
                    }
                }
            }
            // Pass 1: Horizontal separable Gaussian blur (source -> half_a) — single RenderPass,
            // multi-scissor draw loop across 2D spatial clusters (zero extra RenderPass switches).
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
                rp.set_bind_group(0, pass1_src_bg, &[bucket.h_uniform_offset]);
                for cluster in &bucket.clusters {
                    rp.set_scissor_rect(
                        cluster.h_scissor[0],
                        cluster.h_scissor[1],
                        cluster.h_scissor[2],
                        cluster.h_scissor[3],
                    );
                    rp.draw(0..3, 0..1);
                }
            }

            // Pass 2: Vertical separable Gaussian blur (half_a -> half_b) — single RenderPass,
            // multi-scissor draw loop across 2D spatial clusters (zero extra RenderPass switches).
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
                rp.set_bind_group(0, half_a_bg, &[bucket.v_uniform_offset]);
                for cluster in &bucket.clusters {
                    rp.set_scissor_rect(
                        cluster.v_scissor[0],
                        cluster.v_scissor[1],
                        cluster.v_scissor[2],
                        cluster.v_scissor[3],
                    );
                    rp.draw(0..3, 0..1);
                }
            }

            // Pass 3: Instanced rounded-rect SDF composite (half_b -> target_tex).
            {
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.ui-backdrop-blur.composite"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: target_view,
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

        encoded_any
    }
}

#[cfg(all(test, feature = "vello-gpu", not(target_arch = "wasm32")))]
mod spatial_cluster_tests {
    use super::*;
    use crate::executor::WgpuKernelExecutor;

    const ID_COLOR_MATRIX: [[f32; 4]; 3] = [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
    ];

    fn make_rect(x0: f32, y0: f32, w: f32, h: f32, sigma: f32, radius: f32) -> UiBackdropBlurRect {
        UiBackdropBlurRect {
            x0,
            y0,
            x1: x0 + w,
            y1: y0 + h,
            clip_x0: x0,
            clip_y0: y0,
            clip_x1: x0 + w,
            clip_y1: y0 + h,
            radii: [radius; 4],
            std_deviation: sigma,
            opacity: 1.0,
            color_matrix_rows: ID_COLOR_MATRIX,
        }
    }

    fn create_patterned_target(
        exec: &WgpuKernelExecutor,
        w: u32,
        h: u32,
        direct_sample: bool,
        init_px: &[u8],
    ) -> wgpu::Texture {
        let mut usage = wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_SRC
            | wgpu::TextureUsages::COPY_DST;
        if direct_sample {
            usage |= wgpu::TextureUsages::TEXTURE_BINDING;
        }
        let tex = exec.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("test.blur.target"),
            size: wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage,
            view_formats: &[],
        });
        exec.queue.write_texture(
            tex.as_image_copy(),
            init_px,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(w * 4),
                rows_per_image: Some(h),
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        tex
    }

    fn readback_tex(exec: &WgpuKernelExecutor, tex: &wgpu::Texture, w: u32, h: u32) -> Vec<u8> {
        let bpr = (w * 4).div_ceil(256) * 256;
        let buf = exec.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.blur.rb"),
            size: u64::from(bpr * h),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = exec.device.create_command_encoder(&Default::default());
        enc.copy_texture_to_buffer(
            tex.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buf,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(bpr),
                    rows_per_image: Some(h),
                },
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        exec.queue.submit(std::iter::once(enc.finish()));
        let slice = buf.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        let _ = exec.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv().unwrap().unwrap();
        let data = slice.get_mapped_range().unwrap();
        let mut out = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            let s = (y * bpr) as usize;
            out.extend_from_slice(&data[s..s + (w * 4) as usize]);
        }
        drop(data);
        buf.unmap();
        buf.destroy();
        out
    }

    fn make_high_freq_pattern(w: u32, h: u32) -> Vec<u8> {
        let mut px = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let off = ((y * w + x) * 4) as usize;
                let checker = (((x / 11) + (y / 11)) & 1) as u8;
                let r = if checker == 0 {
                    240
                } else {
                    ((x * 7) & 0xFF) as u8
                };
                let g = ((y * 13 + x * 3) & 0xFF) as u8;
                let b = if checker == 1 {
                    235
                } else {
                    ((y * 9) & 0xFF) as u8
                };
                px[off..off + 4].copy_from_slice(&[r, g, b, 255]);
            }
        }
        px
    }

    fn max_rgba_diff(a: &[u8], b: &[u8]) -> u8 {
        assert_eq!(a.len(), b.len());
        a.iter()
            .zip(b.iter())
            .map(|(&x, &y)| x.abs_diff(y))
            .max()
            .unwrap_or(0)
    }

    fn hud_14_corner_cards(w: f32, h: f32) -> Vec<UiBackdropBlurRect> {
        vec![
            // Top-left HUD cluster (4 cards)
            make_rect(20.0, 20.0, 140.0, 40.0, 10.0, 8.0),
            make_rect(170.0, 20.0, 110.0, 40.0, 10.0, 8.0),
            make_rect(20.0, 70.0, 120.0, 36.0, 10.0, 8.0),
            make_rect(150.0, 70.0, 130.0, 36.0, 10.0, 8.0),
            // Top-right HUD cluster (3 cards)
            make_rect(w - 300.0, 20.0, 130.0, 40.0, 10.0, 8.0),
            make_rect(w - 160.0, 20.0, 140.0, 40.0, 10.0, 8.0),
            make_rect(w - 240.0, 70.0, 220.0, 36.0, 10.0, 8.0),
            // Bottom-left HUD cluster (4 cards)
            make_rect(20.0, h - 120.0, 150.0, 44.0, 10.0, 8.0),
            make_rect(180.0, h - 120.0, 120.0, 44.0, 10.0, 8.0),
            make_rect(20.0, h - 66.0, 130.0, 46.0, 10.0, 8.0),
            make_rect(160.0, h - 66.0, 140.0, 46.0, 10.0, 8.0),
            // Bottom-right HUD cluster (3 cards)
            make_rect(w - 310.0, h - 120.0, 140.0, 44.0, 10.0, 8.0),
            make_rect(w - 160.0, h - 120.0, 140.0, 44.0, 10.0, 8.0),
            make_rect(w - 260.0, h - 66.0, 240.0, 46.0, 10.0, 8.0),
        ]
    }

    #[test]
    fn backdrop_blur_14_corner_cards_clusters_under_25_percent_zero_extra_passes_and_fixes_copy_region() {
        let Ok(exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let w = 2560u32;
        let h = 1440u32;
        let rects = hud_14_corner_cards(w as f32, h as f32);
        let init_px = make_high_freq_pattern(w, h);

        // Test `!direct_sample` (swapchain-like target lacking TEXTURE_BINDING) so BOTH the
        // PR #5869 `cached_copy_region = None` bug fix AND 2D spatial scissor clustering are exercised!
        let cand_tex = create_patterned_target(&exec, w, h, false, &init_px);
        let mut cand_pass = UiBackdropBlurPass::default();
        let mut enc1 = exec.device.create_command_encoder(&Default::default());
        assert!(cand_pass.encode(&exec.device, &exec.queue, &mut enc1, None, None, &cand_tex, w, h, &rects));
        exec.queue.submit(std::iter::once(enc1.finish()));

        // Regression assertion for PR #5869 bug: `cached_copy_region` must NEVER be wiped to `None`.
        assert!(
            cand_pass.cached_copy_region().is_some(),
            "cached_copy_region must be retained after dirty rebuild (PR #5869 regression)"
        );
        assert_eq!(
            cand_pass.cached_copy_regions().len(),
            4,
            "14 corner HUD cards must produce 4 tight swapchain copy regions"
        );

        let cand_stats = cand_pass.last_stats();
        assert_eq!(cand_stats.bucket_count, 1);
        assert_eq!(
            cand_stats.render_pass_count, 3,
            "2D spatial clustering must run inside the single H+V+Composite passes (zero extra RenderPasses)"
        );
        assert_eq!(cand_stats.cluster_count, 4);

        let blur_coverage = ((cand_stats.h_scissor_area_px + cand_stats.v_scissor_area_px) as f64)
            / (2.0 * (cand_stats.half_target_area_px as f64));
        let copy_coverage =
            (cand_stats.copy_region_area_px as f64) / (cand_stats.full_target_area_px as f64);
        assert!(
            blur_coverage < 0.25,
            "14 corner HUD cards blur area ratio must be < 25% of half-res target (got {:.2}%, stats={cand_stats:?})",
            blur_coverage * 100.0
        );
        assert!(
            copy_coverage < 0.25,
            "14 corner HUD cards clustered copy area must be < 25% of full-res swapchain (got {:.2}%)",
            copy_coverage * 100.0
        );

        // Compare pixel-for-pixel against unclustered full-screen union Blur Golden Reference!
        let ref_tex = create_patterned_target(&exec, w, h, true, &init_px);
        let mut ref_pass = UiBackdropBlurPass::default();
        ref_pass.set_spatial_clustering_enabled(false);
        let mut enc2 = exec.device.create_command_encoder(&Default::default());
        assert!(ref_pass.encode(&exec.device, &exec.queue, &mut enc2, None, None, &ref_tex, w, h, &rects));
        exec.queue.submit(std::iter::once(enc2.finish()));
        let ref_stats = ref_pass.last_stats();
        let ref_coverage = ((ref_stats.h_scissor_area_px + ref_stats.v_scissor_area_px) as f64)
            / (2.0 * (ref_stats.half_target_area_px as f64));
        assert!(ref_coverage > 0.95);

        let cand_px = readback_tex(&exec, &cand_tex, w, h);
        let ref_px = readback_tex(&exec, &ref_tex, w, h);
        let diff = max_rgba_diff(&cand_px, &ref_px);
        assert!(
            diff <= 1,
            "14-corner clustered blur must match unclustered full-screen reference within <=1 LSB (got max_diff={diff})"
        );
    }

    #[test]
    fn backdrop_blur_sub_3sigma_critical_halo_fusion_has_zero_seam_vs_fullscreen_reference() {
        let Ok(exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let w = 512u32;
        let h = 384u32;
        let init_px = make_high_freq_pattern(w, h);
        let sigma = 12.0_f32; // 3 * sigma = 36px

        // Sweep critical inter-card spacings < 3*sigma (6px, 18px, 30px, 35px) and right above 3*sigma (42px),
        // both horizontally and vertically, verifying halo fusion with zero seam vs unclustered full-screen blur.
        for gap in [6.0_f32, 18.0, 30.0, 35.0, 42.0] {
            let rects = vec![
                // Horizontal pair separated by `gap`
                make_rect(48.0, 48.0, 110.0, 64.0, sigma, 12.0),
                make_rect(48.0 + 110.0 + gap, 48.0, 110.0, 64.0, sigma, 12.0),
                // Vertical pair separated by `gap`
                make_rect(80.0, 150.0, 140.0, 56.0, sigma, 10.0),
                make_rect(80.0, 150.0 + 56.0 + gap, 140.0, 56.0, sigma, 10.0),
            ];

            let cand_tex = create_patterned_target(&exec, w, h, true, &init_px);
            let mut cand_pass = UiBackdropBlurPass::default();
            let mut enc1 = exec.device.create_command_encoder(&Default::default());
            assert!(cand_pass.encode(&exec.device, &exec.queue, &mut enc1, None, None, &cand_tex, w, h, &rects));
            exec.queue.submit(std::iter::once(enc1.finish()));

            if gap < 3.0 * sigma {
                // Cards < 3*sigma apart have overlapping kernel-inflated footprints and MUST fuse!
                assert!(
                    cand_pass.last_stats().cluster_count <= 2,
                    "cards with gap={gap} (< 3*sigma=36) must fuse into shared clusters, got {}",
                    cand_pass.last_stats().cluster_count
                );
            }

            let ref_tex = create_patterned_target(&exec, w, h, true, &init_px);
            let mut ref_pass = UiBackdropBlurPass::default();
            ref_pass.set_spatial_clustering_enabled(false);
            let mut enc2 = exec.device.create_command_encoder(&Default::default());
            assert!(ref_pass.encode(&exec.device, &exec.queue, &mut enc2, None, None, &ref_tex, w, h, &rects));
            exec.queue.submit(std::iter::once(enc2.finish()));

            let cand_px = readback_tex(&exec, &cand_tex, w, h);
            let ref_px = readback_tex(&exec, &ref_tex, w, h);
            let diff = max_rgba_diff(&cand_px, &ref_px);
            assert!(
                diff <= 1,
                "critical sub-3*sigma spacing gap={gap} produced seam diff={diff} > 1 vs unclustered reference"
            );
        }
    }

    #[test]
    fn backdrop_blur_screen_edge_clamp_no_black_border_multi_sigma_and_resize() {
        let Ok(exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };

        // 1. Edge clamp test: cards overhanging all 4 screen edges on a pure white 255 backdrop
        // MUST clamp cleanly without sampling out-of-scissor transparent black `(0,0,0,0)` texels!
        let w1 = 320u32;
        let h1 = 240u32;
        let white_px = vec![255u8; (w1 * h1 * 4) as usize];
        let edge_rects = vec![
            make_rect(-16.0, -12.0, 96.0, 64.0, 14.0, 6.0),
            make_rect((w1 as f32) - 72.0, -10.0, 92.0, 60.0, 14.0, 6.0),
            make_rect(-10.0, (h1 as f32) - 54.0, 88.0, 72.0, 14.0, 6.0),
            make_rect((w1 as f32) - 80.0, (h1 as f32) - 50.0, 96.0, 68.0, 14.0, 6.0),
        ];
        let mut pass = UiBackdropBlurPass::default();
        let white_tex = create_patterned_target(&exec, w1, h1, false, &white_px);
        let mut enc = exec.device.create_command_encoder(&Default::default());
        assert!(pass.encode(&exec.device, &exec.queue, &mut enc, None, None, &white_tex, w1, h1, &edge_rects));
        exec.queue.submit(std::iter::once(enc.finish()));
        let edge_out = readback_tex(&exec, &white_tex, w1, h1);
        let min_channel = edge_out.iter().copied().min().unwrap_or(0);
        assert!(
            min_channel >= 254,
            "edge-clamped backdrop blur over pure white target must have zero black border darkening (min_channel={min_channel})"
        );

        // 2. Multi-sigma interleaved Z-order + resize on SAME `UiBackdropBlurPass` instance
        // (including small sigma=3.5 where `stride=1.0` reaches 12 half-res texels, large sigma=18.0,
        // and odd viewport resize 513x289).
        for &(rw, rh) in &[(640u32, 360u32), (513u32, 289u32)] {
            let pat = make_high_freq_pattern(rw, rh);
            let multi_rects = vec![
                // Bucket 0 (sigma = 3.5): two disjoint corner pills
                make_rect(12.0, 12.0, 90.0, 36.0, 3.5, 8.0),
                make_rect((rw as f32) - 108.0, (rh as f32) - 52.0, 96.0, 40.0, 3.5, 8.0),
                // Bucket 1 (sigma = 18.0): center modal + top-right badge
                make_rect((rw as f32) * 0.35, (rh as f32) * 0.3, 140.0, 96.0, 18.0, 14.0),
                make_rect((rw as f32) - 110.0, 14.0, 94.0, 38.0, 18.0, 8.0),
                // Bucket 2 (sigma = 3.5 again, non-contiguous!): bottom-left pill + overlapping modal badge
                make_rect(14.0, (rh as f32) - 54.0, 100.0, 40.0, 3.5, 8.0),
                make_rect((rw as f32) * 0.38, (rh as f32) * 0.35, 80.0, 36.0, 3.5, 6.0),
            ];

            let cand_tex = create_patterned_target(&exec, rw, rh, false, &pat);
            let mut enc_c = exec.device.create_command_encoder(&Default::default());
            assert!(pass.encode(&exec.device, &exec.queue, &mut enc_c, None, None, &cand_tex, rw, rh, &multi_rects));
            exec.queue.submit(std::iter::once(enc_c.finish()));

            let mut ref_pass = UiBackdropBlurPass::default();
            ref_pass.set_spatial_clustering_enabled(false);
            let ref_tex = create_patterned_target(&exec, rw, rh, true, &pat);
            let mut enc_r = exec.device.create_command_encoder(&Default::default());
            assert!(ref_pass.encode(&exec.device, &exec.queue, &mut enc_r, None, None, &ref_tex, rw, rh, &multi_rects));
            exec.queue.submit(std::iter::once(enc_r.finish()));

            let cand_px = readback_tex(&exec, &cand_tex, rw, rh);
            let ref_px = readback_tex(&exec, &ref_tex, rw, rh);
            let diff = max_rgba_diff(&cand_px, &ref_px);
            assert!(
                diff <= 1,
                "multi-sigma + resize ({rw}x{rh}) clustered blur must match unclustered reference within <=1 LSB (got diff={diff})"
            );
        }
    }

    #[test]
    fn multi_stage_interleaved_backdrop_blur_single_encoder_matches_separate_submits_and_caches_steady_state() {
        let Ok(exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let w = 512u32;
        let h = 384u32;
        let init_px = make_high_freq_pattern(w, h);

        // Create a bright solid-green intermediate patch texture copied onto `target_tex` between
        // Stage 0 and Stage 1 (simulating an interleaved `ScheduledStage::Quads` UI draw).
        let patch_w = 120u32;
        let patch_h = 80u32;
        let patch_x = 180u32;
        let patch_y = 140u32;
        let mut green_px = Vec::with_capacity((patch_w * patch_h * 4) as usize);
        for _ in 0..(patch_w * patch_h) {
            green_px.extend_from_slice(&[10, 250, 20, 255]);
        }
        let patch_tex = create_patterned_target(&exec, patch_w, patch_h, false, &green_px);

        // Multi-stage modal overlay topology:
        // Stage 0 has 2 different-sigma rects (bottom HUD pill + wide modal backdrop overlay),
        // Stage 1 has an overlapping inner frosted card sampling the intermediate draw.
        let stage0 = vec![
            make_rect(24.0, 280.0, 120.0, 48.0, 6.0, 8.0),
            make_rect(0.0, 0.0, w as f32, h as f32, 14.0, 0.0),
        ];
        let stage1 = vec![make_rect(140.0, 110.0, 200.0, 140.0, 10.0, 12.0)];

        for direct_sample in [false, true] {
            // 1. Single-encoder multi-stage path (0 mid-frame `queue.submit`!).
            let cand_tex = create_patterned_target(&exec, w, h, direct_sample, &init_px);
            let cand_view = cand_tex.create_view(&wgpu::TextureViewDescriptor::default());
            let mut cand_pass = UiBackdropBlurPass::default();
            let mut enc = exec.device.create_command_encoder(&Default::default());
            let prepared = cand_pass
                .prepare_stages(
                    &exec.device,
                    &exec.queue,
                    None,
                    None,
                    &cand_tex,
                    &cand_view,
                    w,
                    h,
                    &[&stage0, &stage1],
                )
                .expect("prepare_stages must succeed");
            assert!(cand_pass.encode_prepared_stage(&mut enc, &cand_tex, &cand_view, &prepared, 0));
            // Interleaved draw between Stage 0 and Stage 1 inside the SAME encoder.
            let mut dst_copy = cand_tex.as_image_copy();
            dst_copy.origin = wgpu::Origin3d {
                x: patch_x,
                y: patch_y,
                z: 0,
            };
            enc.copy_texture_to_texture(
                patch_tex.as_image_copy(),
                dst_copy,
                wgpu::Extent3d {
                    width: patch_w,
                    height: patch_h,
                    depth_or_array_layers: 1,
                },
            );
            assert!(cand_pass.encode_prepared_stage(&mut enc, &cand_tex, &cand_view, &prepared, 1));
            exec.queue.submit(std::iter::once(enc.finish()));
            assert_eq!(cand_pass.rebuild_count(), 1);

            // 2. Reference two-separate-submit path.
            let ref_tex = create_patterned_target(&exec, w, h, direct_sample, &init_px);
            let mut ref_pass = UiBackdropBlurPass::default();
            let mut enc0 = exec.device.create_command_encoder(&Default::default());
            assert!(ref_pass.encode(&exec.device, &exec.queue, &mut enc0, None, None, &ref_tex, w, h, &stage0));
            let mut ref_dst = ref_tex.as_image_copy();
            ref_dst.origin = wgpu::Origin3d {
                x: patch_x,
                y: patch_y,
                z: 0,
            };
            enc0.copy_texture_to_texture(
                patch_tex.as_image_copy(),
                ref_dst,
                wgpu::Extent3d {
                    width: patch_w,
                    height: patch_h,
                    depth_or_array_layers: 1,
                },
            );
            exec.queue.submit(std::iter::once(enc0.finish()));
            let mut enc1 = exec.device.create_command_encoder(&Default::default());
            assert!(ref_pass.encode(&exec.device, &exec.queue, &mut enc1, None, None, &ref_tex, w, h, &stage1));
            exec.queue.submit(std::iter::once(enc1.finish()));

            let cand_px = readback_tex(&exec, &cand_tex, w, h);
            let ref_px = readback_tex(&exec, &ref_tex, w, h);
            let diff = max_rgba_diff(&cand_px, &ref_px);
            assert_eq!(
                diff, 0,
                "single-encoder multi-stage blur (direct_sample={direct_sample}) must match two-submit reference bit-for-bit (got diff={diff})"
            );

            // Verify Stage 1 actually sampled the intermediate bright-green patch at its center!
            let center_off = (((patch_y + patch_h / 2) * w + (patch_x + patch_w / 2)) * 4) as usize;
            assert!(
                cand_px[center_off + 1] > 200 && cand_px[center_off] < 60,
                "stage 1 must blur the freshly written green patch, got rgba={:?}",
                &cand_px[center_off..center_off + 4]
            );

            // 3. Steady-state frame 2 with identical multi-stage rects MUST hit cache (0 rebuilds!).
            let mut enc2 = exec.device.create_command_encoder(&Default::default());
            let prepared2 = cand_pass
                .prepare_stages(
                    &exec.device,
                    &exec.queue,
                    None,
                    None,
                    &cand_tex,
                    &cand_view,
                    w,
                    h,
                    &[&stage0, &stage1],
                )
                .expect("steady-state prepare_stages must succeed");
            assert!(cand_pass.encode_prepared_stage(&mut enc2, &cand_tex, &cand_view, &prepared2, 0));
            assert!(cand_pass.encode_prepared_stage(&mut enc2, &cand_tex, &cand_view, &prepared2, 1));
            exec.queue.submit(std::iter::once(enc2.finish()));
            assert_eq!(
                cand_pass.rebuild_count(),
                1,
                "steady-state multi-stage frame must not thrash blur bucket/buffer cache"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn try_create_test_device() -> Option<(wgpu::Device, wgpu::Queue)> {
        let instance = wgpu::Instance::default();
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::LowPower,
            compatible_surface: None,
            force_fallback_adapter: false,
            ..Default::default()
        }))
        .ok()?;
        pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default())).ok()
    }

    fn read_texel_rgba8(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        tex: &wgpu::Texture,
        x: u32,
        y: u32,
    ) -> [u8; 4] {
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("test.blur.readback"),
            size: 256,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.blur.readback.enc"),
        });
        let mut src = tex.as_image_copy();
        src.origin = wgpu::Origin3d { x, y, z: 0 };
        enc.copy_texture_to_buffer(
            src,
            wgpu::TexelCopyBufferInfo {
                buffer: &buf,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(256),
                    rows_per_image: Some(1),
                },
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        queue.submit([enc.finish()]);
        let slice = buf.slice(0..4);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv().unwrap().unwrap();
        let mapped = slice.get_mapped_range().unwrap();
        let out = [mapped[0], mapped[1], mapped[2], mapped[3]];
        drop(mapped);
        buf.unmap();
        out
    }

    #[test]
    fn cached_copy_region_preserves_localized_subrect_copy_and_updates_on_move() {
        let Some((device, queue)) = try_create_test_device() else {
            return;
        };
        let w = 256u32;
        let h = 256u32;
        // Omit TEXTURE_BINDING so `direct_sample == false` and `full_copy` localized copy is used.
        let target_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("test.blur.target"),
            size: wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });

        let fill_rgba = |rgba: [u8; 4]| {
            let mut pixels = Vec::with_capacity((w * h * 4) as usize);
            for _ in 0..(w * h) {
                pixels.extend_from_slice(&rgba);
            }
            queue.write_texture(
                target_tex.as_image_copy(),
                &pixels,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(w * 4),
                    rows_per_image: Some(h),
                },
                wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
            );
        };

        fill_rgba([220, 40, 20, 255]);

        let rect_top_left = UiBackdropBlurRect {
            x0: 16.0,
            y0: 16.0,
            x1: 64.0,
            y1: 64.0,
            radii: [4.0; 4],
            clip_x0: 16.0,
            clip_y0: 16.0,
            clip_x1: 64.0,
            clip_y1: 64.0,
            std_deviation: 4.0,
            opacity: 1.0,
            color_matrix_rows: [
                [1.0, 0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 1.0, 0.0],
            ],
        };

        let mut pass = UiBackdropBlurPass::default();
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.blur.frame1"),
        });
        assert!(pass.encode(&device, &queue, &mut enc, None, None, &target_tex, w, h, &[rect_top_left.clone()]));
        queue.submit([enc.finish()]);

        let ([ox, oy], [cw, ch]) = pass
            .cached_copy_region
            .expect("cached_copy_region must remain populated after data_dirty update");
        assert_eq!([ox, oy], [0, 0]);
        assert!(
            cw < w / 2 && ch < h / 2,
            "expected tight localized copy extent, got {cw}x{ch}"
        );

        let (ref copy_tex, _, _) = *pass.full_copy.as_ref().expect("full_copy allocated");
        // Inside the localized copy box, `full_copy` received the target scene pixels.
        assert_eq!(read_texel_rgba8(&device, &queue, copy_tex, 32, 32), [220, 40, 20, 255]);
        // Far outside `cached_copy_region`, `full_copy` must remain uncopied (zero-initialized).
        assert_eq!(read_texel_rgba8(&device, &queue, copy_tex, 240, 240), [0, 0, 0, 0]);

        // Steady-state frame (`data_dirty == false`) must reuse `cached_copy_region` and pick up new scene pixels.
        fill_rgba([20, 200, 60, 255]);
        let mut enc2 = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.blur.frame2"),
        });
        assert!(pass.encode(&device, &queue, &mut enc2, None, None, &target_tex, w, h, &[rect_top_left]));
        queue.submit([enc2.finish()]);
        let (ref copy_tex2, _, _) = *pass.full_copy.as_ref().unwrap();
        assert_eq!(read_texel_rgba8(&device, &queue, copy_tex2, 32, 32), [20, 200, 60, 255]);
        assert_eq!(read_texel_rgba8(&device, &queue, copy_tex2, 240, 240), [0, 0, 0, 0]);

        // Moving the blur card updates `cached_copy_region` to the new localized bounds.
        let rect_bottom_right = UiBackdropBlurRect {
            x0: 176.0,
            y0: 176.0,
            x1: 224.0,
            y1: 224.0,
            radii: [4.0; 4],
            clip_x0: 176.0,
            clip_y0: 176.0,
            clip_x1: 224.0,
            clip_y1: 224.0,
            std_deviation: 4.0,
            opacity: 1.0,
            color_matrix_rows: [
                [1.0, 0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 1.0, 0.0],
            ],
        };
        let mut enc3 = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("test.blur.frame3"),
        });
        assert!(pass.encode(&device, &queue, &mut enc3, None, None, &target_tex, w, h, &[rect_bottom_right]));
        queue.submit([enc3.finish()]);
        let ([ox3, oy3], [cw3, ch3]) = pass.cached_copy_region.expect("updated copy region");
        assert!(ox3 > 128 && oy3 > 128, "origin did not move: ({ox3}, {oy3})");
        assert!(cw3 < w / 2 && ch3 < h / 2);

        pass.clear_and_destroy();
        assert_eq!(pass.cached_copy_region, None);
    }
}
