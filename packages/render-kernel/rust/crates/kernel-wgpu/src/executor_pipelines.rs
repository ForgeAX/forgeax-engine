//! Pipeline compilation and PSO slot management for `WgpuKernelExecutor`.

use super::executor_types::*;
use super::WgpuKernelExecutor;
use crate::types::{
    parse_compare_function, parse_texture_format, parse_vertex_format, stencil_state,
    NativeMeshVertexStreamDesc, NativeVertexBufferLayout,
};
use forgeax_render_kernel_core::planner::TEMP_TEXTURE_TAG_BIT;
use forgeax_render_kernel_core::pso::{
    PsoKey, PsoStatus, PsoTable, LAYOUT_FAMILY_DEFERRED_LIGHTING,
    LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE, LAYOUT_FAMILY_DEPTH_POSITION_ONLY,
    LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW, LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT,
    LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_DEPTH_PREPASS, PASS_TAG_FORWARD_OPAQUE,
    PASS_TAG_FORWARD_TRANSPARENT, PASS_TAG_SHADOW_DEPTH, RENDER_STATE_ADDITIVE_BLEND,
    RENDER_STATE_ALPHA_BLEND, RENDER_STATE_ALPHA_TO_COVERAGE, RENDER_STATE_DEPTH_WRITE,
    RENDER_STATE_FRONT_FACE_CW, RENDER_STATE_MULTIPLICATIVE_BLEND,
    RENDER_STATE_PLANNER_METADATA_MASK, RENDER_STATE_PREMULTIPLIED_BLEND, RENDER_STATE_PASS_VARIANT,
    PSO_PASS_VARIANT_MASK, PSO_PASS_VARIANT_SHIFT,
};
use forgeax_render_kernel_core::scene::RetainedRenderScene;

#[inline]
pub(super) fn format_supports_blending(
    format: wgpu::TextureFormat,
    features: wgpu::Features,
) -> bool {
    format
        .guaranteed_format_features(features)
        .flags
        .contains(wgpu::TextureFormatFeatureFlags::BLENDABLE)
}

/// High-bit tag stored in `NativeShader.max_vertex_stream_count` to select an explicit bitmask of
/// mesh split vertex stream indices (bits 0..30) instead of a contiguous prefix count.
/// Example: `SPLIT_STREAM_MASK_TAG_BIT | 0b101` binds mesh streams 0 and 2 while skipping stream 1.
struct PreparedRenderPso {
    shader_id: u32,
    pass_variant: u32,
    is_4bgl: bool,
    is_depth_only: bool,
    has_custom_mat_layout: bool,
    custom_layout_idx: Option<usize>,
    color_formats: Vec<wgpu::TextureFormat>,
    depth_format: Option<wgpu::TextureFormat>,
    pub(super) pso_label: String,
    pub(super) layout: Option<wgpu::PipelineLayout>,
    pub(super) vertex_module: wgpu::ShaderModule,
    pub(super) vertex_entry: String,
    pub(super) fragment_module: wgpu::ShaderModule,
    pub(super) fragment_entry: Option<String>,
    pub(super) color_targets: Vec<Option<wgpu::ColorTargetState>>,
    pub(super) owned_attrs: Vec<Vec<wgpu::VertexAttribute>>,
    pub(super) vb_specs: Vec<Option<(u64, wgpu::VertexStepMode)>>,
    pub(super) primitive: wgpu::PrimitiveState,
    pub(super) depth_stencil: Option<wgpu::DepthStencilState>,
    pub(super) multisample: wgpu::MultisampleState,
}

impl PreparedRenderPso {
    fn compile(
        &self,
        device: &wgpu::Device,
        pso_cache: Option<&wgpu::PipelineCache>,
    ) -> wgpu::RenderPipeline {
        let vb_layouts: Vec<Option<wgpu::VertexBufferLayout<'_>>> = self
            .vb_specs
            .iter()
            .enumerate()
            .map(|(idx, spec)| {
                spec.map(|(array_stride, step_mode)| wgpu::VertexBufferLayout {
                    array_stride,
                    step_mode,
                    attributes: &self.owned_attrs[idx],
                })
            })
            .collect();
        let pass_constant = [("fx_pass_variant", f64::from(self.pass_variant))];
        let constants = if self.pass_variant == 0 { &[][..] } else { &pass_constant[..] };
        super::apple_autoreleasepool(|| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(&self.pso_label),
                layout: self.layout.as_ref(),
                vertex: wgpu::VertexState {
                    module: &self.vertex_module,
                    entry_point: Some(&self.vertex_entry),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &vb_layouts,
                },
                fragment: if self.is_depth_only {
                    self.fragment_entry
                        .as_deref()
                        .map(|ep| wgpu::FragmentState {
                            module: &self.fragment_module,
                            entry_point: Some(ep),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            targets: &[],
                        })
                } else {
                    Some(wgpu::FragmentState {
                        module: &self.fragment_module,
                        entry_point: Some(self.fragment_entry.as_deref().unwrap_or("fs_main")),
                        compilation_options: wgpu::PipelineCompilationOptions {
                            constants,
                            ..Default::default()
                        },
                        targets: &self.color_targets,
                    })
                },
                primitive: self.primitive,
                depth_stencil: self.depth_stencil.clone(),
                multisample: self.multisample,
                multiview_mask: None,
                cache: pso_cache,
            })
        })
    }
}

type FullscreenPsoFormat = (u32, Vec<wgpu::TextureFormat>, Option<wgpu::TextureFormat>);

struct PreparedFullscreenPso {
    shader_key: u32,
    target_samples: u32,
    fmt_key: Option<FullscreenPsoFormat>,
    label: String,
    module: wgpu::ShaderModule,
    fragment_module: wgpu::ShaderModule,
    layout: Option<wgpu::PipelineLayout>,
    vertex_entry: String,
    fragment_entry: String,
    color_targets: Vec<Option<wgpu::ColorTargetState>>,
    depth_stencil: Option<wgpu::DepthStencilState>,
    multisample: wgpu::MultisampleState,
}

impl PreparedFullscreenPso {
    fn compile(
        &self,
        device: &wgpu::Device,
        pso_cache: Option<&wgpu::PipelineCache>,
    ) -> wgpu::RenderPipeline {
        super::apple_autoreleasepool(|| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(&self.label),
                layout: self.layout.as_ref(),
                vertex: wgpu::VertexState {
                    module: &self.module,
                    entry_point: Some(&self.vertex_entry),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                fragment: Some(wgpu::FragmentState {
                    module: &self.fragment_module,
                    entry_point: Some(&self.fragment_entry),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &self.color_targets,
                }),
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: self.depth_stencil.clone(),
                multisample: self.multisample,
                multiview_mask: None,
                cache: pso_cache,
            })
        })
    }
}

struct PreparedComputePso {
    shader_key: u32,
    label: String,
    module: wgpu::ShaderModule,
    layout: Option<wgpu::PipelineLayout>,
    compute_entry: String,
}

impl PreparedComputePso {
    fn compile(
        &self,
        device: &wgpu::Device,
        pso_cache: Option<&wgpu::PipelineCache>,
    ) -> wgpu::ComputePipeline {
        super::apple_autoreleasepool(|| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(&self.label),
                layout: self.layout.as_ref(),
                module: &self.module,
                entry_point: Some(&self.compute_entry),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                cache: pso_cache,
            })
        })
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) enum AuxiliaryPrewarmRequest {
    Fullscreen {
        shader_id: u32,
        samples: u32,
        color_formats: Vec<wgpu::TextureFormat>,
        depth_format: Option<wgpu::TextureFormat>,
    },
    Compute(u32),
}

enum PreparedAuxiliaryPso {
    Fullscreen(PreparedFullscreenPso),
    Compute(PreparedComputePso),
}

enum CompiledAuxiliaryPso {
    Fullscreen(wgpu::RenderPipeline),
    Compute(wgpu::ComputePipeline),
}

type RenderPsoCacheKey = (
    [u32; 4],
    u32,
    Vec<wgpu::TextureFormat>,
    Option<wgpu::TextureFormat>,
);

#[derive(Clone)]
pub(super) struct RenderPrewarmRequest {
    pub(super) words: [u32; 4],
    pub(super) slot: u32,
    pub(super) samples: u32,
    pub(super) color_formats: Vec<wgpu::TextureFormat>,
    pub(super) depth_format: Option<wgpu::TextureFormat>,
}

impl RenderPrewarmRequest {
    fn ensure(self, executor: &mut WgpuKernelExecutor) {
        let [w0, w1, w2, w3] = self.words;
        executor.ensure_render_pipeline(
            w0,
            w1,
            w2,
            w3,
            self.slot,
            self.samples,
            &self.color_formats,
            self.depth_format,
        );
    }
}

struct PreparedRenderInstall {
    slot_id: u32,
    key: RenderPsoCacheKey,
    use_fmt_override: bool,
    pipeline: PreparedRenderPso,
}

#[cfg(not(target_arch = "wasm32"))]
fn parallel_compile_batch<T: Sync, P: Send>(
    jobs: &[T],
    compile: impl Fn(&T) -> P + Sync,
) -> Vec<P> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let workers = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(8)
        .min(jobs.len());
    if workers <= 1 {
        return jobs.iter().map(compile).collect();
    }
    let next = AtomicUsize::new(0);
    let mut output: Vec<_> = std::iter::repeat_with(|| None).take(jobs.len()).collect();
    std::thread::scope(|scope| {
        let threads: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| {
                    let mut completed = Vec::new();
                    loop {
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        let Some(job) = jobs.get(index) else {
                            break;
                        };
                        completed.push((index, compile(job)));
                    }
                    completed
                })
            })
            .collect();
        for thread in threads {
            for (index, pipeline) in thread.join().expect("pipeline worker panicked") {
                output[index] = Some(pipeline);
            }
        }
    });
    output
        .into_iter()
        .map(|pipeline| pipeline.expect("missing pipeline result"))
        .collect()
}

#[cfg(target_arch = "wasm32")]
fn parallel_compile_batch<T, P>(jobs: &[T], compile: impl Fn(&T) -> P) -> Vec<P> {
    jobs.iter().map(compile).collect()
}

pub const SPLIT_STREAM_MASK_TAG_BIT: u32 = 0x8000_0000;
pub(crate) const MAX_SPLIT_VERTEX_STREAMS: usize = 16;

/// Encodes `vertex_stream_mask` (taking precedence when present) or `max_vertex_stream_count`
/// into the compact `Option<u32>` selector stored on `NativeShader.max_vertex_stream_count`.
#[inline]
pub fn encode_vertex_stream_mask_selector(
    vertex_stream_mask: Option<u32>,
    max_vertex_stream_count: Option<u32>,
) -> Option<u32> {
    vertex_stream_mask
        .map(|mask| SPLIT_STREAM_MASK_TAG_BIT | (mask & 0x7FFF_FFFF))
        .or(max_vertex_stream_count)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct SplitStreamBinding {
    pub(crate) gpu_slot: u32,
    pub(crate) stream_index: usize,
}

#[inline]
pub(crate) fn decode_render_state_front_face(
    render_state_bits: u32,
    shader_front_face: Option<&str>,
) -> wgpu::FrontFace {
    if let Some(ff) = shader_front_face {
        parse_front_face(Some(ff))
    } else if (render_state_bits & RENDER_STATE_FRONT_FACE_CW) != 0 {
        wgpu::FrontFace::Cw
    } else {
        wgpu::FrontFace::Ccw
    }
}

/// Resolves which stream indices from a split mesh a shader consumes, supporting both contiguous
/// prefix counts (`None` / `Some(count)`) and explicit bitmasks (`Some(SPLIT_STREAM_MASK_TAG_BIT | mask)`).
#[inline]
pub(crate) fn select_split_stream_indices(
    stream_len: usize,
    selector: Option<u32>,
) -> ([usize; MAX_SPLIT_VERTEX_STREAMS], usize) {
    let mut out = [0usize; MAX_SPLIT_VERTEX_STREAMS];
    let mut count = 0usize;
    let capped_len = stream_len.min(MAX_SPLIT_VERTEX_STREAMS);
    match selector {
        None => {
            for idx in 0..capped_len {
                out[count] = idx;
                count += 1;
            }
        }
        Some(raw) if (raw & SPLIT_STREAM_MASK_TAG_BIT) != 0 => {
            let mask = raw & !SPLIT_STREAM_MASK_TAG_BIT;
            for idx in 0..capped_len {
                if (mask & (1u32 << idx)) != 0 {
                    out[count] = idx;
                    count += 1;
                }
            }
        }
        Some(max_count) => {
            let n = (max_count as usize).min(capped_len);
            for idx in 0..n {
                out[count] = idx;
                count += 1;
            }
        }
    }
    (out, count)
}

/// Computes the GPU vertex buffer slot assignment for a split-stream mesh while preserving every
/// `step_mode == "instance"` slot declared on the shader at its exact slot index.
///
/// Returns `None` when the shader declares no per-vertex buffer slots (e.g., procedural
/// `@builtin(vertex_index)` or instance-only shaders) or selects zero streams.
#[inline]
pub(crate) fn compute_split_stream_bindings(
    shader_vb_layouts: &[NativeVertexBufferLayout],
    stream_len: usize,
    selector: Option<u32>,
) -> Option<([SplitStreamBinding; MAX_SPLIT_VERTEX_STREAMS], usize)> {
    let has_vertex_slot = shader_vb_layouts
        .iter()
        .any(|vb| vb.step_mode.as_deref() != Some("instance"));
    if !has_vertex_slot {
        return None;
    }
    let (selected, selected_count) = select_split_stream_indices(stream_len, selector);
    if selected_count == 0 {
        return None;
    }
    let mut bindings = [SplitStreamBinding {
        gpu_slot: 0,
        stream_index: 0,
    }; MAX_SPLIT_VERTEX_STREAMS];
    let mut next_slot = 0usize;
    for i in 0..selected_count {
        while shader_vb_layouts
            .get(next_slot)
            .is_some_and(|vb| vb.step_mode.as_deref() == Some("instance"))
        {
            next_slot += 1;
        }
        bindings[i] = SplitStreamBinding {
            gpu_slot: next_slot as u32,
            stream_index: selected[i],
        };
        next_slot += 1;
    }
    Some((bindings, selected_count))
}

#[cfg(test)]
/// Builds the full `vertex_buffer_layouts` override for a split-stream PSO, placing selected
/// per-vertex streams into non-instance slots while keeping every shader `step_mode == "instance"`
/// layout at its original slot index. Empty intermediate slots are left as stride-0/0-attr
/// sentinels so `compile_render_pipeline_entry` emits `None` in `wgpu::VertexState::buffers`.
pub(crate) fn build_split_stream_vb_layouts(
    shader_vb_layouts: &[NativeVertexBufferLayout],
    streams: &[NativeMeshVertexStreamDesc],
    selector: Option<u32>,
) -> Option<(
    Vec<NativeVertexBufferLayout>,
    [SplitStreamBinding; MAX_SPLIT_VERTEX_STREAMS],
    usize,
)> {
    let (bindings, binding_count) =
        compute_split_stream_bindings(shader_vb_layouts, streams.len(), selector)?;
    let out = selected_vertex_buffer_layouts(shader_vb_layouts, streams, &bindings[..binding_count]);
    Some((out, bindings, binding_count))
}

fn selected_vertex_buffer_layouts(
    shader_vb_layouts: &[NativeVertexBufferLayout],
    streams: &[NativeMeshVertexStreamDesc],
    bindings: &[SplitStreamBinding],
) -> Vec<NativeVertexBufferLayout> {
    let max_instance_slot = shader_vb_layouts
        .iter()
        .enumerate()
        .filter(|(_, vb)| vb.step_mode.as_deref() == Some("instance"))
        .map(|(idx, _)| idx + 1)
        .max()
        .unwrap_or(0);
    let max_vertex_slot = bindings
        .iter()
        .map(|b| (b.gpu_slot as usize) + 1)
        .max()
        .unwrap_or(0);
    let total_slots = max_instance_slot.max(max_vertex_slot);
    let mut out: Vec<NativeVertexBufferLayout> = (0..total_slots)
        .map(|_| NativeVertexBufferLayout {
            array_stride: 0,
            step_mode: None,
            attributes: Vec::new(),
        })
        .collect();
    for (idx, vb) in shader_vb_layouts.iter().enumerate() {
        if vb.step_mode.as_deref() == Some("instance") {
            out[idx] = vb.clone();
        }
    }
    for b in bindings {
        let st = &streams[b.stream_index];
        out[b.gpu_slot as usize] = NativeVertexBufferLayout {
            array_stride: st.array_stride,
            step_mode: Some("vertex".to_owned()),
            attributes: st.attributes.clone(),
        };
    }
    out
}

pub(crate) fn split_selected_stream_layout_key(
    streams: &[NativeMeshVertexStreamDesc],
    bindings: &[SplitStreamBinding],
) -> Vec<SelectedVertexStream> {
    bindings
        .iter()
        .map(|binding| {
            let stream = &streams[binding.stream_index];
            SelectedVertexStream {
                slot: binding.gpu_slot,
                stride: stream.array_stride,
                attributes: stream.attributes.clone(),
            }
        })
        .collect()
}

pub(crate) fn matches_split_layout(
    layout: &[SelectedVertexStream],
    streams: &[NativeMeshVertexStreamDesc],
    bindings: &[SplitStreamBinding],
) -> bool {
    layout.len() == bindings.len()
        && layout.iter().zip(bindings).all(|(key, binding)| {
            let stream = &streams[binding.stream_index];
            key.slot == binding.gpu_slot
                && key.stride == stream.array_stride
                && key.attributes == stream.attributes
        })
}

// Use the same borrowed lookup during draw recording and pipeline preparation.
// Only a cache miss needs an owned layout and shader vertex-buffer overrides.
fn cached_split_pipeline<'a>(
    shader: &'a NativeShader,
    pass: SplitPassKey,
    colors: &[wgpu::TextureFormat],
    streams: &[NativeMeshVertexStreamDesc],
    bindings: &[SplitStreamBinding],
) -> Option<&'a PsoEntry> {
    let bucket = shader.split_pso_variants.get(&pass)?;
    let hit = bucket.iter().find(|variant| {
        variant.colors == colors && matches_split_layout(&variant.layout, streams, bindings)
    })?;
    Some(&hit.entry)
}

#[inline]
pub(crate) fn decode_render_state_depth_compare(
    render_state_bits: u32,
    _pass_tag: u8,
) -> wgpu::CompareFunction {
    if render_state_bits == 0 {
        // Both forward scene depth and Reverse-Z shadow passes default to GreaterEqual.
        wgpu::CompareFunction::GreaterEqual
    } else {
        let cmp = ((render_state_bits >> 1) & 0x3) | (((render_state_bits >> 7) & 0x1) << 2);
        match cmp {
            0 => wgpu::CompareFunction::LessEqual,
            1 => wgpu::CompareFunction::GreaterEqual,
            2 => wgpu::CompareFunction::Less,
            3 => wgpu::CompareFunction::Always,
            4 => wgpu::CompareFunction::Equal,
            5 => wgpu::CompareFunction::Greater,
            _ => wgpu::CompareFunction::LessEqual,
        }
    }
}

#[inline]
pub(crate) fn decode_render_state_blend(render_state_bits: u32) -> Option<wgpu::BlendState> {
    if (render_state_bits & RENDER_STATE_MULTIPLICATIVE_BLEND) != 0 {
        Some(wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::Zero,
                dst_factor: wgpu::BlendFactor::Src,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::Zero,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
        })
    } else if (render_state_bits & RENDER_STATE_PREMULTIPLIED_BLEND) != 0 {
        Some(wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                operation: wgpu::BlendOperation::Add,
            },
        })
    } else if (render_state_bits & RENDER_STATE_ADDITIVE_BLEND) != 0 {
        parse_blend_mode(Some("additive"))
    } else if (render_state_bits & RENDER_STATE_ALPHA_BLEND) != 0 {
        Some(wgpu::BlendState::ALPHA_BLENDING)
    } else {
        None
    }
}

#[inline]
pub(crate) fn texture_format_has_alpha(format: wgpu::TextureFormat) -> bool {
    matches!(
        format,
        wgpu::TextureFormat::Rgba8Unorm
            | wgpu::TextureFormat::Rgba8UnormSrgb
            | wgpu::TextureFormat::Rgba8Snorm
            | wgpu::TextureFormat::Bgra8Unorm
            | wgpu::TextureFormat::Bgra8UnormSrgb
            | wgpu::TextureFormat::Rgb10a2Unorm
            | wgpu::TextureFormat::Rgba16Float
            | wgpu::TextureFormat::Rgba32Float
    )
}

#[inline]
pub(crate) fn decode_render_state_alpha_to_coverage(
    render_state_bits: u32,
    shader_alpha_to_coverage: Option<bool>,
    sample_count: u32,
) -> bool {
    sample_count > 1
        && (shader_alpha_to_coverage == Some(true)
            || (render_state_bits & RENDER_STATE_ALPHA_TO_COVERAGE) != 0)
}

impl WgpuKernelExecutor {
    #[inline(always)]
    pub(super) fn get_pso_slot(&self, slot_id: u32, sample_count: u32) -> Option<&PsoEntry> {
        let idx = slot_id as usize;
        if sample_count > 1 {
            if idx < MAX_DENSE_SLOT {
                self.pso_by_slot_msaa
                    .get(idx)
                    .and_then(|entry| entry.as_ref())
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

    #[allow(clippy::too_many_arguments)]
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
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> Option<&PsoEntry> {
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let matches_entry = |entry: &PsoEntry| -> bool {
            let color_ok = entry.color_formats.is_empty()
                || pass_color_formats.is_empty()
                || entry.color_formats.as_slice() == pass_color_formats;
            let depth_ok = entry.depth_format.is_none()
                || pass_depth_format.is_none()
                || entry.depth_format == pass_depth_format;
            color_ok && depth_ok
        };
        if let Some(entry) = self.get_pso_slot(slot_id, target_samples) {
            if matches_entry(entry) {
                entry.touch(self.executed_frame_count);
                return Some(entry);
            }
        }
        if !pass_color_formats.is_empty() || pass_depth_format.is_some() {
            let fmt_key = (
                [w0, w1, w2, w3],
                target_samples,
                pass_color_formats.to_vec(),
                pass_depth_format,
            );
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
        self.frame_batch.binding_retirements = Default::default();
        self.frame_bg_cache.clear();
        self.frame_bg_index.clear();
    }

    /// Invalidates `frame_bg_cache` only if any cached frame bind group actually references
    /// `mat_id` via `BINDING_KIND_MATERIAL_SLOT`, avoiding full compute/Lumen bind-group cache
    /// flushes when unrelated materials are created, replaced, or destroyed.
    #[inline]
    pub(super) fn invalidate_frame_bg_cache_for_material(&mut self, mat_id: u32) {
        let references_material = self.frame_bg_index.keys().any(|k| {
            k.entries
                .iter()
                .any(|e| e.kind == BINDING_KIND_MATERIAL_SLOT && e.handle == mat_id)
        });
        if references_material {
            self.invalidate_frame_bg_cache();
        }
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
                custom_mat_layout_idx: None,
                color_formats: Vec::new(),
                depth_format: None,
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

    pub(super) fn resolve_pso_layout_kind(
        &self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
    ) -> PsoLayoutKind {
        if self.scene_4bgl.is_none() {
            return PsoLayoutKind::Custom;
        }
        let shader_program_id = PsoKey::shader_program_id([w0, w1, w2, w3]);
        let layout_family_id = ((w3 >> 16) & 0xFFFF) as u16;
        let shader_family_id = self
            .shaders
            .get(&Self::shader_map_key(shader_program_id))
            .map(|s| s.desc.layout_family_id)
            .unwrap_or(0);
        Self::classify_layout_kind(layout_family_id, shader_family_id)
    }

    fn classify_layout_kind(layout_family_id: u16, shader_family_id: u32) -> PsoLayoutKind {
        let is_fam = |f: u16| layout_family_id == f || shader_family_id == f as u32;
        if is_fam(LAYOUT_FAMILY_DEFERRED_LIGHTING) {
            PsoLayoutKind::DeferredLighting
        } else if is_fam(LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT) {
            PsoLayoutKind::ForwardShadowProject
        } else if is_fam(LAYOUT_FAMILY_DEPTH_POSITION_ONLY) {
            PsoLayoutKind::DepthPositionOnly
        } else if is_fam(LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE) {
            PsoLayoutKind::DeferredVisibleSurface
        } else if is_fam(LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW) {
            PsoLayoutKind::ForwardScreenShadow
        } else if is_fam(LAYOUT_FAMILY_SCENE_4BGL) {
            PsoLayoutKind::Scene4Bgl
        } else {
            PsoLayoutKind::Custom
        }
    }

    pub fn prewarm_depth_only_shader(&mut self, shader_id: u32) {
        let shader_key = Self::shader_map_key(shader_id);
        let Some(layout_family_id) = self
            .shaders
            .get(&shader_key)
            .map(|s| s.desc.layout_family_id as u16)
        else {
            return;
        };
        let key = PsoKey::pack(
            shader_id,
            0,
            0,
            PASS_TAG_SHADOW_DEPTH,
            layout_family_id,
            0,
            0,
        );
        let w = key.to_u32x4();
        self.ensure_render_pipeline(w[0], w[1], w[2], w[3], 0, 1, &[], None);
    }

    /// Compiles and caches the split-stream render pipeline variant for `mesh_id` if the mesh
    /// carries split vertex streams and the shader consumes at least one vertex stream.
    ///
    /// Returns `true` when the draw belongs to the split-stream path (either already cached or
    /// compiled/attempted), so the caller does not compile an unused interleaved PSO. Returns
    /// `false` when the mesh has no split streams or the shader consumes zero vertex streams
    /// (`max_vertex_stream_count == Some(0)`), signalling the caller to use `ensure_render_pipeline`.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn ensure_split_stream_render_pipeline_for_mesh(
        &mut self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        slot_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
        mesh_id: u32,
    ) -> bool {
        let key = [w0, w1, w2, w3];
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let shader_id = Self::shader_map_key(PsoKey::shader_program_id(key));
        let pass = (key, target_samples, pass_depth_format);
        let split_layout_id = self
            .meshes
            .get(&mesh_id)
            .map(|m| m.split_layout_id)
            .unwrap_or(0);
        if split_layout_id == 0 {
            return false;
        }
        // O(1) compact split_layout_id cache hit: avoids vertex_streams lookup and deep layout comparison.
        if let Some(shader) = self.shaders.get(&shader_id) {
            if let Some(bucket) = shader.split_pso_variants.get(&pass) {
                if bucket.iter().any(|variant| {
                    variant.colors == pass_color_formats
                        && variant.layout_ids.contains(&split_layout_id)
                }) {
                    return true;
                }
            }
        }
        let (layout, bindings, binding_count, vb_override) = {
            let Some(streams) = self.meshes.vertex_streams.get(&mesh_id) else {
                return false;
            };
            let Some(shader) = self.shaders.get_mut(&shader_id) else {
                return false;
            };
            let Some((bindings, count)) = compute_split_stream_bindings(
                &shader.desc.vertex_buffer_layouts,
                streams.len(),
                shader.max_vertex_stream_count,
            ) else {
                return false;
            };
            let selected = &bindings[..count];
            if let Some(bucket) = shader.split_pso_variants.get_mut(&pass) {
                if let Some(variant) = bucket.iter_mut().find(|variant| {
                    variant.colors == pass_color_formats
                        && matches_split_layout(&variant.layout, streams, selected)
                }) {
                    if !variant.layout_ids.contains(&split_layout_id) {
                        variant.layout_ids.push(split_layout_id);
                    }
                    return true;
                }
            }
            let vb_override =
                selected_vertex_buffer_layouts(&shader.desc.vertex_buffer_layouts, streams, selected);
            (
                split_selected_stream_layout_key(streams, selected),
                bindings,
                count,
                vb_override,
            )
        };
        if let Some(entry) = self.compile_render_pipeline_entry(
            w0,
            w1,
            w2,
            w3,
            slot_id,
            target_samples,
            pass_color_formats,
            pass_depth_format,
            Some(&vb_override),
        ) {
            if let Some(s) = self.shaders.get_mut(&shader_id) {
                s.split_pso_variants
                    .entry(pass)
                    .or_default()
                    .push(SplitPipeline {
                        colors: pass_color_formats.to_vec(),
                        layout,
                        layout_ids: vec![split_layout_id],
                        bindings,
                        binding_count,
                        entry,
                    });
            }
        }
        true
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn resolve_any_split_stream_pso_for_pass(
        &self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> Option<&PsoEntry> {
        let key = [w0, w1, w2, w3];
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let shader_id = Self::shader_map_key(PsoKey::shader_program_id(key));
        let shader = self.shaders.get(&shader_id)?;
        shader
            .split_pso_variants
            .get(&(key, target_samples, pass_depth_format))?
            .iter()
            .find(|variant| variant.colors == pass_color_formats)
            .map(|variant| &variant.entry)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn resolve_split_stream_pso_by_layout(
        &self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
        split_layout_id: u32,
        fallback_mesh_id: Option<u32>,
        fallback_streams: Option<&[NativeMeshVertexStreamDesc]>,
    ) -> Option<(
        &PsoEntry,
        [SplitStreamBinding; MAX_SPLIT_VERTEX_STREAMS],
        usize,
    )> {
        let key = [w0, w1, w2, w3];
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let shader_id = Self::shader_map_key(PsoKey::shader_program_id(key));
        let shader = self.shaders.get(&shader_id)?;
        let pass = (key, target_samples, pass_depth_format);
        if split_layout_id != 0 {
            if let Some(bucket) = shader.split_pso_variants.get(&pass) {
                if let Some(variant) = bucket.iter().find(|variant| {
                    variant.colors == pass_color_formats
                        && variant.layout_ids.contains(&split_layout_id)
                }) {
                    variant.entry.touch(self.executed_frame_count);
                    return Some((&variant.entry, variant.bindings, variant.binding_count));
                }
            }
        }
        let streams = fallback_streams.or_else(|| {
            fallback_mesh_id
                .and_then(|mid| self.meshes.vertex_streams.get(&mid).map(Vec::as_slice))
        })?;
        let (bindings, binding_count) = compute_split_stream_bindings(
            &shader.desc.vertex_buffer_layouts,
            streams.len(),
            shader.max_vertex_stream_count,
        )?;
        let entry = cached_split_pipeline(
            shader,
            pass,
            pass_color_formats,
            streams,
            &bindings[..binding_count],
        )?;
        entry.touch(self.executed_frame_count);
        Some((entry, bindings, binding_count))
    }

    #[allow(clippy::too_many_arguments)]
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn resolve_split_stream_pso(
        &self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
        streams: &[NativeMeshVertexStreamDesc],
    ) -> Option<(
        &PsoEntry,
        [SplitStreamBinding; MAX_SPLIT_VERTEX_STREAMS],
        usize,
    )> {
        self.resolve_split_stream_pso_by_layout(
            w0,
            w1,
            w2,
            w3,
            pass_sample_count,
            pass_color_formats,
            pass_depth_format,
            0,
            None,
            Some(streams),
        )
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
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) {
        if let Some(job) = self.prepare_render_prewarm(
            [w0, w1, w2, w3],
            slot_id,
            pass_sample_count,
            pass_color_formats,
            pass_depth_format,
        ) {
            let pipeline = job.pipeline.compile(&self.device, self.render_pso_cache());
            self.install_render_prewarm(job, pipeline);
        }
    }

    fn prepare_render_prewarm(
        &mut self,
        key: [u32; 4],
        slot_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> Option<PreparedRenderInstall> {
        let [w0, w1, w2, w3] = key;
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        if slot_id != 0 {
            if let Some(entry) = self.get_pso_slot(slot_id, target_samples) {
                let color_ok = entry.color_formats.is_empty()
                    || pass_color_formats.is_empty()
                    || entry.color_formats.as_slice() == pass_color_formats;
                let depth_ok = entry.depth_format.is_none()
                    || pass_depth_format.is_none()
                    || entry.depth_format == pass_depth_format;
                if color_ok && depth_ok {
                    return None;
                }
            }
        }
        let pass_tag = (w0 & 0xFF) as u8;
        let shader_id = Self::shader_map_key(PsoKey::shader_program_id(key));
        let default_color_fmt = self.swapchain_format();

        let use_fmt_override = {
            let Some(shader) = self.shaders.get(&shader_id) else {
                return None;
            };
            let is_depth_only = is_depth_only_render_pipeline(pass_tag, &shader.desc);
            let shader_default_formats =
                shader_default_color_formats(&shader.desc, default_color_fmt);
            let need_color_override = !is_depth_only
                && can_override_render_color_formats(&shader.desc, pass_color_formats)
                && pass_color_formats != shader_default_formats.as_slice();
            let shader_default_depth = shader
                .desc
                .depth_stencil
                .as_ref()
                .map(|ds| parse_texture_format(&ds.format))
                .or_else(|| {
                    shader
                        .desc
                        .depth_format
                        .as_deref()
                        .map(parse_texture_format)
                });
            let need_depth_override = pass_depth_format.is_some()
                && shader_default_depth.is_some()
                && pass_depth_format != shader_default_depth;
            need_color_override || need_depth_override
        };

        if use_fmt_override {
            let fmt_key = (
                key,
                target_samples,
                pass_color_formats.to_vec(),
                pass_depth_format,
            );
            if self.pso_by_key_fmt.contains_key(&fmt_key) {
                return None;
            }
        } else {
            if slot_id != 0 && self.get_pso_slot(slot_id, target_samples).is_some() {
                return None;
            }
            let existing_entry = if target_samples > 1 {
                self.pso_by_key_msaa.get(&key)
            } else {
                self.pso_by_key.get(&key)
            };
            if let Some(existing) = existing_entry {
                if slot_id != 0 {
                    let cloned = existing.clone();
                    self.set_pso_slot(slot_id, target_samples, cloned);
                }
                return None;
            }
        }

        let pipeline = self.prepare_render_pipeline_entry(
            w0,
            w1,
            w2,
            w3,
            slot_id,
            target_samples,
            pass_color_formats,
            pass_depth_format,
            None,
        )?;
        let cache_key = if use_fmt_override {
            (
                key,
                target_samples,
                pass_color_formats.to_vec(),
                pass_depth_format,
            )
        } else {
            (key, target_samples, Vec::new(), None)
        };
        Some(PreparedRenderInstall {
            slot_id,
            key: cache_key,
            use_fmt_override,
            pipeline,
        })
    }

    fn install_render_prewarm(
        &mut self,
        job: PreparedRenderInstall,
        pipeline: wgpu::RenderPipeline,
    ) {
        let slot_id = job.slot_id;
        let key = job.key.0;
        let target_samples = job.key.1;
        let entry = self.finish_render_pipeline(job.pipeline, pipeline);
        if job.use_fmt_override {
            self.pso_by_key_fmt.insert(job.key, entry);
        } else {
            if target_samples > 1 {
                self.pso_by_key_msaa.insert(key, entry.clone());
            } else {
                self.pso_by_key.insert(key, entry.clone());
            }
            if slot_id != 0 {
                self.set_pso_slot(slot_id, target_samples, entry);
            }
        }
    }

    fn render_pso_cache(&self) -> Option<&wgpu::PipelineCache> {
        #[cfg(not(target_arch = "wasm32"))]
        return self.pipeline_cache.as_ref().map(|cache| cache.cache());
        #[cfg(target_arch = "wasm32")]
        return None;
    }

    pub(super) fn can_parallel_prewarm(&self, eager_reclaim: bool) -> bool {
        !eager_reclaim && self.backend_name.eq_ignore_ascii_case("dx12")
    }

    pub(super) fn prewarm_render_batch(&mut self, requests: Vec<RenderPrewarmRequest>) -> u32 {
        if requests.is_empty() {
            return 0;
        }
        let before = self.compiled_psos_this_frame;
        let mut jobs = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut aliases = Vec::new();
        for request in requests {
            if let Some(job) = self.prepare_render_prewarm(
                request.words,
                request.slot,
                request.samples,
                &request.color_formats,
                request.depth_format,
            ) {
                if seen.insert(job.key.clone()) {
                    jobs.push(job);
                } else if !job.use_fmt_override {
                    aliases.push(request);
                }
            }
        }
        let device = &self.device;
        let cache = self.render_pso_cache();
        let outputs = parallel_compile_batch(&jobs, |job| job.pipeline.compile(device, cache));
        for (job, pipeline) in jobs.into_iter().zip(outputs) {
            self.install_render_prewarm(job, pipeline);
        }
        for request in aliases {
            request.ensure(self);
        }
        self.compiled_psos_this_frame.saturating_sub(before)
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_render_pipeline_entry(
        &mut self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        slot_id: u32,
        target_samples: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
        vb_override: Option<&[NativeVertexBufferLayout]>,
    ) -> Option<PsoEntry> {
        let job = self.prepare_render_pipeline_entry(
            w0,
            w1,
            w2,
            w3,
            slot_id,
            target_samples,
            pass_color_formats,
            pass_depth_format,
            vb_override,
        )?;
        let pipeline = job.compile(&self.device, self.render_pso_cache());
        Some(self.finish_render_pipeline(job, pipeline))
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_render_pipeline_entry(
        &mut self,
        w0: u32,
        w1: u32,
        w2: u32,
        w3: u32,
        slot_id: u32,
        target_samples: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
        vb_override: Option<&[NativeVertexBufferLayout]>,
    ) -> Option<PreparedRenderPso> {
        let key = [w0, w1, w2, w3];
        let pass_tag = (w0 & 0xFF) as u8;
        // The key word holds the whole handle; the shader map is keyed by `shader_map_key`.
        let shader_id = Self::shader_map_key(PsoKey::shader_program_id(key));
        let layout_family_id = ((w3 >> 16) & 0xFFFF) as u16;
        let bits = PsoKey::render_state_bits(key);
        let pass_variant = (bits & PSO_PASS_VARIANT_MASK) >> PSO_PASS_VARIANT_SHIFT;
        let render_state_bits = bits & !PSO_PASS_VARIANT_MASK;

        let default_color_fmt = self.swapchain_format();

        let (
            layout_kind,
            is_depth_only,
            need_color_override,
            shader_default_formats,
            custom_layout_opt,
        ) = {
            let shader = self.shaders.get(&shader_id)?;
            let layout_kind =
                Self::classify_layout_kind(layout_family_id, shader.desc.layout_family_id);
            let is_depth_only = is_depth_only_render_pipeline(pass_tag, &shader.desc);
            let shader_default_formats =
                shader_default_color_formats(&shader.desc, default_color_fmt);
            let need_color_override = !is_depth_only
                && can_override_render_color_formats(&shader.desc, pass_color_formats)
                && pass_color_formats != shader_default_formats.as_slice();
            let custom_layout_opt = if matches!(
                layout_kind,
                PsoLayoutKind::Scene4Bgl
                    | PsoLayoutKind::ForwardScreenShadow
                    | PsoLayoutKind::DeferredVisibleSurface
            ) {
                shader.desc.custom_material_layout.clone()
            } else {
                None
            };
            (
                layout_kind,
                is_depth_only,
                need_color_override,
                shader_default_formats,
                custom_layout_opt,
            )
        };

        let is_4bgl = layout_kind.uses_4bgl_material_slot();
        let mut custom_layout_idx: Option<usize> = None;
        let mut extra_pl_idx: Option<usize> = None;
        if layout_kind != PsoLayoutKind::Custom {
            let s4 = self.scene_4bgl.as_mut()?;
            match layout_kind {
                PsoLayoutKind::DeferredLighting => {
                    s4.ensure_deferred_lighting_layout(&self.device);
                }
                PsoLayoutKind::DepthPositionOnly => {
                    s4.ensure_depth_pos_only_layout(&self.device);
                }
                PsoLayoutKind::ForwardShadowProject => {
                    s4.ensure_forward_shadow_project_layout(&self.device);
                }
                PsoLayoutKind::ForwardScreenShadow => {
                    if let Some(entries) = custom_layout_opt.as_deref() {
                        custom_layout_idx = Some(
                            s4.get_or_create_custom_material_layout_index(&self.device, entries),
                        );
                    }
                    extra_pl_idx = Some(s4.get_or_create_forward_screen_shadow_layout_index(
                        &self.device,
                        custom_layout_opt.as_deref(),
                    ));
                }
                PsoLayoutKind::DeferredVisibleSurface => {
                    if let Some(entries) = custom_layout_opt.as_deref() {
                        custom_layout_idx = Some(
                            s4.get_or_create_custom_material_layout_index(&self.device, entries),
                        );
                    }
                    extra_pl_idx = Some(s4.get_or_create_visible_surface_layout_index(
                        &self.device,
                        custom_layout_opt.as_deref(),
                    ));
                }
                PsoLayoutKind::Scene4Bgl => {
                    if let Some(entries) = custom_layout_opt.as_deref() {
                        custom_layout_idx = Some(
                            s4.get_or_create_custom_material_layout_index(&self.device, entries),
                        );
                    }
                }
                PsoLayoutKind::Custom => {}
            }
        }
        let has_custom_mat_layout = custom_layout_opt.is_some();

        if !self.ensure_shader_module(shader_id) {
            return None;
        }
        let shader = self.shaders.get(&shader_id)?;
        let blend_state = shader
            .desc
            .blend_state
            .as_ref()
            .map(parse_custom_blend_state)
            .or_else(|| parse_blend_mode(shader.desc.blend_mode.as_deref()))
            .or_else(|| decode_render_state_blend(render_state_bits));
        let topology = parse_primitive_topology(shader.desc.primitive_topology.as_deref());
        let device_features = self.device_features;
        let color_targets: Vec<Option<wgpu::ColorTargetState>> = if is_depth_only {
            Vec::new()
        } else if !shader.desc.color_targets.is_empty() {
            shader
                .desc
                .color_targets
                .iter()
                .enumerate()
                .map(|(index, ct)| {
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
                    let format = if need_color_override {
                        pass_color_formats[index]
                    } else {
                        parse_texture_format(&ct.format)
                    };
                    let blend = if !write_mask.is_empty()
                        && format_supports_blending(format, device_features)
                    {
                        ct_blend
                    } else {
                        None
                    };
                    Some(wgpu::ColorTargetState {
                        format,
                        blend,
                        write_mask,
                    })
                })
                .collect()
        } else {
            let effective_formats: &[wgpu::TextureFormat] = if need_color_override {
                pass_color_formats
            } else {
                &shader_default_formats
            };
            let has_frag_location1 = shader_default_formats.len() > 1
                || shader
                    .desc
                    .code
                    .find("@fragment")
                    .map(|idx| shader.desc.code[idx..].contains("@location(1)"))
                    .unwrap_or(false);
            effective_formats
                .iter()
                .enumerate()
                .map(|(index, &format)| {
                    let write_mask = if index > 0 && !has_frag_location1 {
                        wgpu::ColorWrites::empty()
                    } else {
                        wgpu::ColorWrites::ALL
                    };
                    let blend = if !write_mask.is_empty()
                        && format_supports_blending(format, device_features)
                    {
                        blend_state
                    } else {
                        None
                    };
                    Some(wgpu::ColorTargetState {
                        format,
                        blend,
                        write_mask,
                    })
                })
                .collect()
        };

        let effective_vb_layouts: &[NativeVertexBufferLayout] =
            vb_override.unwrap_or(&shader.desc.vertex_buffer_layouts);
        let device_limits = self.device.limits();
        let total_vertex_attributes: usize = effective_vb_layouts
            .iter()
            .map(|vb| vb.attributes.len())
            .sum();
        if effective_vb_layouts.len() as u32 > device_limits.max_vertex_buffers
            || total_vertex_attributes as u32 > device_limits.max_vertex_attributes
            || effective_vb_layouts
                .iter()
                .any(|vb| vb.array_stride > device_limits.max_vertex_buffer_array_stride as u64)
        {
            return None;
        }
        let owned_attrs: Vec<Vec<wgpu::VertexAttribute>> = effective_vb_layouts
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
        let vb_specs = effective_vb_layouts
            .iter()
            .map(|vb| {
                if vb.array_stride == 0 && vb.attributes.is_empty() {
                    None
                } else {
                    Some((
                        vb.array_stride,
                        if vb.step_mode.as_deref() == Some("instance") {
                            wgpu::VertexStepMode::Instance
                        } else {
                            wgpu::VertexStepMode::Vertex
                        },
                    ))
                }
            })
            .collect();

        let depth_write =
            render_state_bits == 0 || (render_state_bits & RENDER_STATE_DEPTH_WRITE) != 0;
        let depth_compare = decode_render_state_depth_compare(render_state_bits, pass_tag);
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
        let front_face =
            decode_render_state_front_face(render_state_bits, shader.desc.front_face.as_deref());
        let depth_stencil = if let Some(ref ds) = shader.desc.depth_stencil {
            Some(wgpu::DepthStencilState {
                format: pass_depth_format.unwrap_or_else(|| parse_texture_format(&ds.format)),
                depth_write_enabled: Some(ds.depth_write_enabled.unwrap_or(depth_write)),
                depth_compare: Some(
                    ds.depth_compare
                        .as_deref()
                        .and_then(|c| parse_compare_function(Some(c)))
                        .unwrap_or(depth_compare),
                ),
                stencil: stencil_state(ds),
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
                    format: pass_depth_format.unwrap_or_else(|| parse_texture_format(df)),
                    depth_write_enabled: Some(depth_write),
                    depth_compare: Some(depth_compare),
                    stencil: wgpu::StencilState::default(),
                    // No implicit bias on depth-only pipelines: shadow bias is per light, in the shader.
                    bias: wgpu::DepthBiasState::default(),
                })
        };
        let compiled_depth_format = depth_stencil.as_ref().map(|d| d.format);

        let pso_label = shader
            .desc
            .label
            .as_deref()
            .map(|l| format!("{l}.pso.{slot_id}"))
            .unwrap_or_else(|| format!("kernel.pso.{slot_id}"));

        let declared_layout = if layout_kind == PsoLayoutKind::Custom {
            declared_pipeline_layout(
                &self.device,
                &shader.desc,
                "kernel.declared-layout",
                wgpu::ShaderStages::VERTEX_FRAGMENT,
            )
        } else {
            None
        };
        let layout = match layout_kind {
            PsoLayoutKind::Custom => declared_layout.as_ref(),
            PsoLayoutKind::DeferredLighting => {
                let s4 = self.scene_4bgl.as_ref()?;
                Some(s4.deferred_lighting_pipeline_layout()?)
            }
            PsoLayoutKind::DepthPositionOnly => {
                let s4 = self.scene_4bgl.as_ref()?;
                Some(s4.depth_pos_only_pipeline_layout()?)
            }
            PsoLayoutKind::ForwardShadowProject => {
                let s4 = self.scene_4bgl.as_ref()?;
                Some(s4.forward_shadow_project_pipeline_layout()?)
            }
            PsoLayoutKind::ForwardScreenShadow => {
                let s4 = self.scene_4bgl.as_ref()?;
                Some(s4.forward_screen_shadow_pipeline_layout(extra_pl_idx?))
            }
            PsoLayoutKind::DeferredVisibleSurface => {
                let s4 = self.scene_4bgl.as_ref()?;
                Some(s4.visible_surface_pipeline_layout(extra_pl_idx?))
            }
            PsoLayoutKind::Scene4Bgl => {
                let s4 = self.scene_4bgl.as_ref()?;
                if let Some(idx) = custom_layout_idx {
                    Some(s4.custom_pipeline_layout(idx))
                } else {
                    Some(&s4.pipeline_layout)
                }
            }
        };

        let msaa_count = if target_samples > 1 {
            target_samples
        } else {
            shader.desc.sample_count.max(1)
        };

        let vertex_module = shader.module.as_ref()?.clone();
        let fragment_module = shader
            .fragment_module
            .as_ref()
            .unwrap_or(&vertex_module)
            .clone();
        let alpha_to_coverage = !is_depth_only
            && color_targets
                .first()
                .and_then(|t| t.as_ref())
                .is_some_and(|t| texture_format_has_alpha(t.format))
            && decode_render_state_alpha_to_coverage(
                render_state_bits,
                shader.desc.alpha_to_coverage,
                msaa_count,
            );
        Some(PreparedRenderPso {
            shader_id,
            pass_variant,
            is_4bgl,
            is_depth_only,
            has_custom_mat_layout,
            custom_layout_idx,
            color_formats: if is_depth_only {
                Vec::new()
            } else if need_color_override {
                pass_color_formats.to_vec()
            } else {
                shader_default_formats
            },
            depth_format: compiled_depth_format,
            pso_label,
            layout: layout.cloned(),
            vertex_module,
            vertex_entry: shader
                .desc
                .vertex_entry_point
                .as_deref()
                .unwrap_or("vs_main")
                .to_owned(),
            fragment_module,
            fragment_entry: shader.desc.fragment_entry_point.clone(),
            color_targets,
            owned_attrs,
            vb_specs,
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
                alpha_to_coverage_enabled: alpha_to_coverage,
            },
        })
    }

    fn finish_render_pipeline(
        &mut self,
        job: PreparedRenderPso,
        pipeline: wgpu::RenderPipeline,
    ) -> PsoEntry {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.note_pipeline_compiled();
        }
        self.compiled_psos_this_frame = self.compiled_psos_this_frame.saturating_add(1);
        if let Some(s) = self.shaders.get_mut(&job.shader_id) {
            s.has_compiled_pso = true;
        }
        PsoEntry {
            pipeline,
            is_4bgl: job.is_4bgl,
            has_custom_mat_layout: job.has_custom_mat_layout,
            custom_mat_layout_idx: job.custom_layout_idx,
            color_formats: job.color_formats,
            depth_format: job.depth_format,
            last_used_frame: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(
                self.executed_frame_count,
            )),
        }
    }

    pub(super) fn has_compiled_render_pipeline(
        &self,
        key: [u32; 4],
        slot_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> bool {
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let matches_entry = |entry: &PsoEntry| -> bool {
            let color_ok = entry.color_formats.is_empty()
                || pass_color_formats.is_empty()
                || entry.color_formats.as_slice() == pass_color_formats;
            let depth_ok = entry.depth_format.is_none()
                || pass_depth_format.is_none()
                || entry.depth_format == pass_depth_format;
            color_ok && depth_ok
        };
        if let Some(entry) = self.get_pso_slot(slot_id, target_samples) {
            if matches_entry(entry) {
                return true;
            }
        }
        let by_key = if target_samples > 1 {
            self.pso_by_key_msaa.get(&key)
        } else {
            self.pso_by_key.get(&key)
        };
        if let Some(entry) = by_key {
            if matches_entry(entry) {
                return true;
            }
        }
        if !pass_color_formats.is_empty() || pass_depth_format.is_some() {
            let fmt_key = (
                key,
                target_samples,
                pass_color_formats.to_vec(),
                pass_depth_format,
            );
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
        let bindings = (0..obj_count).filter_map(|row| {
            (scene.obj_flags[row] & forgeax_render_kernel_core::scene::OBJ_FLAG_RT_ONLY == 0)
                .then(|| (scene.mesh_ids[row], scene.material_ids[row], scene.queues[row]))
        });
        let compiled = self.prewarm_surface_bindings(scene, pso_table, bindings, eager_reclaim);
        self.last_prewarmed_resource_gen = self.pso_prewarm_resource_gen;
        self.last_prewarmed_object_count = obj_count;
        compiled
    }

    /// Warm only the requested forward bindings. Resolving generational handles here
    /// lets a pending request expire without retaining either asset or a scene row.
    pub fn prewarm_surface_bindings(
        &mut self,
        scene: &RetainedRenderScene,
        pso_table: &mut PsoTable,
        bindings: impl Iterator<Item = (u32, u32, u16)>,
        eager_reclaim: bool,
    ) -> u32 {
        if self.observed_opaque_pass.is_none() && self.observed_transparent_pass.is_none() {
            return 0;
        }
        let opaque_sig = self.observed_opaque_pass.clone();
        let transp_sig = self.observed_transparent_pass.clone();
        let mut seen = std::collections::HashSet::new();
        // Collect uncompiled PSOs and group by `shader_key` so each shader compiles all its
        // variants contiguously and (when `eager_reclaim` is active on mobile) releases its
        // `wgpu::ShaderModule` (Naga IR + Metal MTLLibrary) immediately after its group finishes.
        let mut pending: Vec<(u32, [u32; 4], u32, bool, Option<u32>)> = Vec::new();

        for (mesh_id, mat_id, queue) in bindings {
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
            let is_transparent = queue > 2500 && queue <= 5000;
            // This speculative scan has no view. The recorded command batch already
            // prewarms the actual key, including the pass constant when requested.
            if !is_transparent && mat.render_state_bits & RENDER_STATE_PASS_VARIANT != 0 {
                continue;
            }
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
            let Some((pass_att_id, sample_count, color_formats, depth_format)) = sig_opt else {
                continue;
            };
            let key = PsoKey::pack(
                mat.shader_program_id,
                mesh.vertex_layout_id,
                *pass_att_id,
                pass_tag,
                mat.layout_family_id,
                mat.render_state_bits & !RENDER_STATE_PLANNER_METADATA_MASK,
                mat.variant_flags,
            );
            let w = key.to_u32x4();
            let split_info = if !self
                .meshes
                .external_vb
                .contains_key(&mesh_id)
            {
                self.meshes
                    .vertex_streams
                    .get(&mesh_id)
                    .and_then(|streams| {
                        let (bindings, binding_count) = compute_split_stream_bindings(
                            &shader.desc.vertex_buffer_layouts,
                            streams.len(),
                            shader.max_vertex_stream_count,
                        )?;
                        Some((
                            mesh_id,
                            split_selected_stream_layout_key(streams, &bindings[..binding_count]),
                        ))
                    })
            } else {
                None
            };
            if !seen.insert((w, split_info.as_ref().map(|(_, sk)| sk.clone()))) {
                continue;
            }
            let pso = pso_table.get_or_admit(key, PsoStatus::Ready);
            if let Some((split_mesh_id, stream_key)) = split_info {
                let target_samples = if *sample_count > 1 { 4 } else { 1 };
                let pass = (w, target_samples, *depth_format);
                let compiled = shader.split_pso_variants.get(&pass).is_some_and(|variants| {
                    variants.iter().any(|variant| {
                        variant.colors.as_slice() == color_formats.as_slice()
                            && variant.layout == stream_key
                    })
                });
                if !compiled {
                    pending.push((
                        shader_key,
                        w,
                        pso.slot_id,
                        is_transparent,
                        Some(split_mesh_id),
                    ));
                }
            } else if !self.has_compiled_render_pipeline(
                w,
                pso.slot_id,
                *sample_count,
                color_formats,
                *depth_format,
            ) {
                pending.push((shader_key, w, pso.slot_id, is_transparent, None));
            }
        }
        pending.sort_unstable_by_key(|&(shader_key, _, slot_id, _, _)| (shader_key, slot_id));

        let mut compiled = 0u32;
        let parallel = self.can_parallel_prewarm(eager_reclaim);
        let mut jobs = Vec::new();
        for idx in 0..pending.len() {
            let (shader_key, w, slot_id, is_transparent, split_mesh_id_opt) = pending[idx];
            let sig_opt = if is_transparent {
                transp_sig.as_ref().or(opaque_sig.as_ref())
            } else {
                opaque_sig.as_ref().or(transp_sig.as_ref())
            };
            let Some((_, sample_count, color_formats, depth_format)) = sig_opt else {
                continue;
            };
            if let Some(split_mesh_id) = split_mesh_id_opt {
                let _ = self.ensure_split_stream_render_pipeline_for_mesh(
                    w[0],
                    w[1],
                    w[2],
                    w[3],
                    slot_id,
                    *sample_count,
                    color_formats,
                    *depth_format,
                    split_mesh_id,
                );
            } else if parallel {
                jobs.push(RenderPrewarmRequest {
                    words: w,
                    slot: slot_id,
                    samples: *sample_count,
                    color_formats: color_formats.clone(),
                    depth_format: *depth_format,
                });
                continue;
            } else {
                self.ensure_render_pipeline(
                    w[0],
                    w[1],
                    w[2],
                    w[3],
                    slot_id,
                    *sample_count,
                    color_formats,
                    *depth_format,
                );
            }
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
        compiled = compiled.saturating_add(self.prewarm_render_batch(jobs));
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

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn ensure_fullscreen_pipeline(&mut self, shader_id: u32, pass_sample_count: u32) {
        self.ensure_fullscreen_pipeline_for_pass(shader_id, pass_sample_count, &[], None);
    }

    fn fullscreen_fmt_override_key(
        shader: &NativeShader,
        default_color_fmt: wgpu::TextureFormat,
        target_samples: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> (
        bool,
        bool,
        Option<(u32, Vec<wgpu::TextureFormat>, Option<wgpu::TextureFormat>)>,
    ) {
        let shader_color_formats = shader_default_color_formats(&shader.desc, default_color_fmt);
        let shader_depth_fmt = shader
            .desc
            .depth_stencil
            .as_ref()
            .map(|ds| parse_texture_format(&ds.format))
            .or_else(|| {
                shader
                    .desc
                    .depth_format
                    .as_deref()
                    .map(parse_texture_format)
            });
        let need_color_override = !pass_color_formats.is_empty()
            && !shader.desc.no_color_targets
            && pass_color_formats != shader_color_formats.as_slice();
        let need_depth_override = pass_depth_format.is_some()
            && shader_depth_fmt.is_some()
            && pass_depth_format != shader_depth_fmt;
        let fmt_key = if need_color_override || need_depth_override {
            Some((
                target_samples,
                pass_color_formats.to_vec(),
                pass_depth_format,
            ))
        } else {
            None
        };
        (need_color_override, need_depth_override, fmt_key)
    }

    pub(super) fn resolve_fullscreen_pipeline(
        &self,
        shader_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> Option<&wgpu::RenderPipeline> {
        let key = Self::shader_map_key(shader_id);
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let shader = self.shaders.get(&key)?;
        let default_color_fmt = self.swapchain_format();
        let (_, _, fmt_key) = Self::fullscreen_fmt_override_key(
            shader,
            default_color_fmt,
            target_samples,
            pass_color_formats,
            pass_depth_format,
        );
        if let Some(fk) = fmt_key {
            if let Some(pso) = shader.fullscreen_pipelines_fmt.get(&fk) {
                return Some(pso);
            }
        }
        if target_samples > 1 {
            shader.fullscreen_pipeline_msaa.as_ref()
        } else {
            shader.fullscreen_pipeline.as_ref()
        }
    }

    pub(super) fn ensure_fullscreen_pipeline_for_pass(
        &mut self,
        shader_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) {
        if let Some(job) = self.prepare_fullscreen_prewarm(
            shader_id,
            pass_sample_count,
            pass_color_formats,
            pass_depth_format,
        ) {
            let pipeline = job.compile(&self.device, self.render_pso_cache());
            self.install_fullscreen_prewarm(job, pipeline);
        }
    }

    fn prepare_fullscreen_prewarm(
        &mut self,
        shader_id: u32,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) -> Option<PreparedFullscreenPso> {
        let key = Self::shader_map_key(shader_id);
        let target_samples = if pass_sample_count > 1 { 4 } else { 1 };
        let default_color_fmt = self.swapchain_format();
        let (need_color_override, need_depth_override, fmt_key) = {
            let Some(shader) = self.shaders.get(&key) else {
                return None;
            };
            let (nco, ndo, fk) = Self::fullscreen_fmt_override_key(
                shader,
                default_color_fmt,
                target_samples,
                pass_color_formats,
                pass_depth_format,
            );
            let already = if let Some(ref k) = fk {
                shader.fullscreen_pipelines_fmt.contains_key(k)
            } else if target_samples > 1 {
                shader.fullscreen_pipeline_msaa.is_some()
            } else {
                shader.fullscreen_pipeline.is_some()
            };
            if already {
                return None;
            }
            (nco, ndo, fk)
        };
        if !self.ensure_shader_module(key) {
            return None;
        }
        let Some(shader) = self.shaders.get(&key) else {
            return None;
        };
        let fs_blend = shader
            .desc
            .blend_state
            .as_ref()
            .map(parse_custom_blend_state)
            .or_else(|| parse_blend_mode(shader.desc.blend_mode.as_deref()));
        let device_features = self.device_features;
        let color_targets: Vec<Option<wgpu::ColorTargetState>> = if shader.desc.no_color_targets {
            Vec::new()
        } else if !shader.desc.color_targets.is_empty() {
            shader
                .desc
                .color_targets
                .iter()
                .enumerate()
                .map(|(i, ct)| {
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
                    let format = if need_color_override {
                        pass_color_formats
                            .get(i)
                            .copied()
                            .unwrap_or_else(|| parse_texture_format(&ct.format))
                    } else {
                        parse_texture_format(&ct.format)
                    };
                    let blend = if !write_mask.is_empty()
                        && format_supports_blending(format, device_features)
                    {
                        ct_blend
                    } else {
                        None
                    };
                    Some(wgpu::ColorTargetState {
                        format,
                        blend,
                        write_mask,
                    })
                })
                .collect()
        } else if need_color_override {
            pass_color_formats
                .iter()
                .map(|&format| {
                    let blend = if format_supports_blending(format, device_features) {
                        fs_blend
                    } else {
                        None
                    };
                    Some(wgpu::ColorTargetState {
                        format,
                        blend,
                        write_mask: wgpu::ColorWrites::ALL,
                    })
                })
                .collect()
        } else if shader.desc.color_formats.is_empty() {
            let blend = if format_supports_blending(default_color_fmt, device_features) {
                fs_blend
            } else {
                None
            };
            vec![Some(wgpu::ColorTargetState {
                format: default_color_fmt,
                blend,
                write_mask: wgpu::ColorWrites::ALL,
            })]
        } else {
            shader
                .desc
                .color_formats
                .iter()
                .map(|fmt| {
                    let format = parse_texture_format(fmt);
                    let blend = if format_supports_blending(format, device_features) {
                        fs_blend
                    } else {
                        None
                    };
                    Some(wgpu::ColorTargetState {
                        format,
                        blend,
                        write_mask: wgpu::ColorWrites::ALL,
                    })
                })
                .collect()
        };
        let depth_stencil = if let Some(ref ds) = shader.desc.depth_stencil {
            Some(wgpu::DepthStencilState {
                format: if need_depth_override {
                    pass_depth_format.unwrap_or_else(|| parse_texture_format(&ds.format))
                } else {
                    parse_texture_format(&ds.format)
                },
                depth_write_enabled: Some(ds.depth_write_enabled.unwrap_or(false)),
                depth_compare: Some(
                    ds.depth_compare
                        .as_deref()
                        .and_then(|c| parse_compare_function(Some(c)))
                        .unwrap_or(wgpu::CompareFunction::Always),
                ),
                stencil: stencil_state(ds),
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
                    format: if need_depth_override {
                        pass_depth_format.unwrap_or_else(|| parse_texture_format(df))
                    } else {
                        parse_texture_format(df)
                    },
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
        let module = shader.module.as_ref()?.clone();
        let fragment_module = shader
            .fragment_module
            .as_ref()
            .unwrap_or(&module)
            .clone();
        let layout = declared_pipeline_layout(
            &self.device,
            &shader.desc,
            &label,
            wgpu::ShaderStages::VERTEX_FRAGMENT,
        );
        Some(PreparedFullscreenPso {
            shader_key: key,
            target_samples,
            fmt_key,
            label,
            module,
            fragment_module,
            layout,
            vertex_entry: shader
                .desc
                .vertex_entry_point
                .as_deref()
                .unwrap_or("vs_main")
                .to_owned(),
            fragment_entry: shader
                .desc
                .fragment_entry_point
                .as_deref()
                .unwrap_or("fs_main")
                .to_owned(),
            color_targets,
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
        })
    }

    fn install_fullscreen_prewarm(
        &mut self,
        job: PreparedFullscreenPso,
        pipeline: wgpu::RenderPipeline,
    ) {
        let PreparedFullscreenPso {
            shader_key: key,
            target_samples,
            fmt_key,
            ..
        } = job;
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.note_pipeline_compiled();
        }
        self.compiled_psos_this_frame = self.compiled_psos_this_frame.saturating_add(1);
        if let Some(s) = self.shaders.get_mut(&key) {
            s.has_compiled_pso = true;
            if let Some(fk) = fmt_key {
                s.fullscreen_pipelines_fmt.insert(fk, pipeline);
            } else if target_samples > 1 {
                s.fullscreen_pipeline_msaa = Some(pipeline);
            } else {
                s.fullscreen_pipeline = Some(pipeline);
            }
        }
    }

    pub(super) fn ensure_compute_pipeline(&mut self, shader_id: u32) {
        if let Some(job) = self.prepare_compute_prewarm(shader_id) {
            let pipeline = job.compile(&self.device, self.render_pso_cache());
            self.install_compute_prewarm(job, pipeline);
        }
    }

    fn prepare_compute_prewarm(&mut self, shader_id: u32) -> Option<PreparedComputePso> {
        let key = Self::shader_map_key(shader_id);
        let needs = self
            .shaders
            .get(&key)
            .map(|s| s.compute_pipeline.is_none())
            .unwrap_or(false);
        if !needs {
            return None;
        }
        if !self.ensure_shader_module(key) {
            return None;
        }
        let Some(shader) = self.shaders.get(&key) else {
            return None;
        };
        let module = shader.module.as_ref()?.clone();
        let label = shader
            .desc
            .label
            .as_deref()
            .map(|label| format!("{label}.compute"))
            .unwrap_or_else(|| format!("kernel.cs.{shader_id}"));
        let layout = declared_pipeline_layout(
            &self.device,
            &shader.desc,
            &label,
            wgpu::ShaderStages::COMPUTE,
        );
        Some(PreparedComputePso {
            shader_key: key,
            label,
            module,
            layout,
            compute_entry: shader
                .desc
                .compute_entry_point
                .as_deref()
                .unwrap_or("cs_main")
                .to_owned(),
        })
    }

    fn install_compute_prewarm(
        &mut self,
        job: PreparedComputePso,
        pipeline: wgpu::ComputePipeline,
    ) {
        let key = job.shader_key;
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.note_pipeline_compiled();
        }
        self.compiled_psos_this_frame = self.compiled_psos_this_frame.saturating_add(1);
        if let Some(s) = self.shaders.get_mut(&key) {
            s.has_compiled_pso = true;
            s.compute_pipeline = Some(pipeline);
        }
    }

    pub(super) fn prewarm_auxiliary_batch(&mut self, requests: Vec<AuxiliaryPrewarmRequest>) {
        if requests.is_empty() {
            return;
        }
        let mut seen_fullscreen = std::collections::HashSet::new();
        let mut jobs = Vec::new();
        for request in requests {
            match request {
                AuxiliaryPrewarmRequest::Fullscreen {
                    shader_id,
                    samples,
                    color_formats,
                    depth_format,
                } => {
                    if let Some(job) = self.prepare_fullscreen_prewarm(
                        shader_id,
                        samples,
                        &color_formats,
                        depth_format,
                    ) {
                        if seen_fullscreen.insert((
                            job.shader_key,
                            job.target_samples,
                            job.fmt_key.clone(),
                        )) {
                            jobs.push(PreparedAuxiliaryPso::Fullscreen(job));
                        }
                    }
                }
                AuxiliaryPrewarmRequest::Compute(shader_id) => {
                    if let Some(job) = self.prepare_compute_prewarm(shader_id) {
                        jobs.push(PreparedAuxiliaryPso::Compute(job));
                    }
                }
            }
        }
        let device = &self.device;
        let cache = self.render_pso_cache();
        let output = parallel_compile_batch(&jobs, |job| match job {
            PreparedAuxiliaryPso::Fullscreen(job) => {
                CompiledAuxiliaryPso::Fullscreen(job.compile(device, cache))
            }
            PreparedAuxiliaryPso::Compute(job) => {
                CompiledAuxiliaryPso::Compute(job.compile(device, cache))
            }
        });
        for (job, compiled) in jobs.into_iter().zip(output) {
            match (job, compiled) {
                (
                    PreparedAuxiliaryPso::Fullscreen(job),
                    CompiledAuxiliaryPso::Fullscreen(pipeline),
                ) => {
                    self.install_fullscreen_prewarm(job, pipeline);
                }
                (PreparedAuxiliaryPso::Compute(job), CompiledAuxiliaryPso::Compute(pipeline)) => {
                    self.install_compute_prewarm(job, pipeline);
                }
                _ => unreachable!("pipeline job and result kind differ"),
            }
        }
    }

    pub(super) fn upload_frame_uniforms_ring(&mut self, uniform_data: &[u8]) {
        if uniform_data.is_empty() {
            return;
        }
        let needed = crate::staging_ring::align4_len(uniform_data.len()) as u64;
        if self.frame_uniform_buffer.is_none() || self.frame_uniform_capacity < needed {
            if let Some(old) = self.frame_uniform_buffer.take() {
                self.defer_or_destroy_buffer(old);
            }
            let cap = needed.next_power_of_two().max(4096);
            let mut usage = wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST;
            if self.device.limits().max_storage_buffers_per_shader_stage > 0 {
                usage |= wgpu::BufferUsages::STORAGE;
            }
            self.frame_uniform_buffer = Some(crate::executor::create_traceable_buffer(
                &self.device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.frame-uniform-ring"),
                    size: cap,
                    usage,
                    mapped_at_creation: false,
                },
            ));
            self.frame_uniform_capacity = cap;
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.invalidate_forward_shadow_project_view_bgs();
            }
        }
        if let Some(ref buf) = self.frame_uniform_buffer {
            self.frame_uploads.push(buf, 0, uniform_data);
        }
    }

    pub(super) fn ensure_mipgen_pipeline(&mut self, kind: MipgenKind, format: wgpu::TextureFormat) {
        if self.mipgen_pipelines.contains_key(&(kind, format)) {
            return;
        }
        let shaders = self
            .mipgen_shader
            .get_or_insert_with(MipgenShaders::default);
        let module_slot = match kind {
            MipgenKind::D2 => &mut shaders.d2,
            MipgenKind::Cube => &mut shaders.cube,
            MipgenKind::Volume => &mut shaders.volume,
        };
        if module_slot.is_none() {
            let (label, code) = match kind {
                MipgenKind::D2 => ("kernel.mipgen.shader", MIPGEN_WGSL),
                MipgenKind::Cube => ("kernel.mipgen.cube.shader", CUBE_MIPGEN_WGSL),
                MipgenKind::Volume => ("kernel.mipgen.3d.shader", VOLUME_MIPGEN_WGSL),
            };
            *module_slot = Some(
                self.device
                    .create_shader_module(wgpu::ShaderModuleDescriptor {
                        label: Some(label),
                        source: wgpu::ShaderSource::Wgsl(code.into()),
                    }),
            );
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
        let module = match kind {
            MipgenKind::D2 => self.mipgen_shader.as_ref().and_then(|s| s.d2.as_ref()),
            MipgenKind::Cube => self.mipgen_shader.as_ref().and_then(|s| s.cube.as_ref()),
            MipgenKind::Volume => self.mipgen_shader.as_ref().and_then(|s| s.volume.as_ref()),
        };
        let Some(module) = module else {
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
        self.mipgen_pipelines.insert((kind, format), pso);
    }
}

fn compute_view_dimension(name: Option<&str>) -> wgpu::TextureViewDimension {
    match name {
        Some("1d") => wgpu::TextureViewDimension::D1,
        Some("2d-array") => wgpu::TextureViewDimension::D2Array,
        Some("cube") => wgpu::TextureViewDimension::Cube,
        Some("cube-array") => wgpu::TextureViewDimension::CubeArray,
        Some("3d") => wgpu::TextureViewDimension::D3,
        _ => wgpu::TextureViewDimension::D2,
    }
}

/// The pipeline layout a program declares. A declared layout keeps bindings an entry point
/// does not statically use, so a binding set built from the declaration always matches.
fn declared_pipeline_layout(
    device: &wgpu::Device,
    desc: &crate::types::NativeShaderProgramDesc,
    label: &str,
    stages: wgpu::ShaderStages,
) -> Option<wgpu::PipelineLayout> {
    let groups = desc.bind_group_layouts.as_deref()?;
    let layouts: Vec<wgpu::BindGroupLayout> = groups
        .iter()
        .map(|entries| {
            let bgl_entries: Vec<wgpu::BindGroupLayoutEntry> = entries
                .iter()
                .map(|entry| declared_layout_entry(entry, stages))
                .collect();
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some(label),
                entries: &bgl_entries,
            })
        })
        .collect();
    let refs: Vec<Option<&wgpu::BindGroupLayout>> = layouts.iter().map(Some).collect();
    Some(
        device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some(label),
            bind_group_layouts: &refs,
            immediate_size: 0,
        }),
    )
}

/// Maps one declared layout entry to wgpu, with WebGPU's defaults for absent members.
fn declared_layout_entry(
    entry: &crate::types::NativeBindGroupLayoutEntry,
    stages: wgpu::ShaderStages,
) -> wgpu::BindGroupLayoutEntry {
    let ty = if let Some(buffer) = &entry.buffer {
        wgpu::BindingType::Buffer {
            ty: match buffer.ty.as_deref() {
                Some("storage") => wgpu::BufferBindingType::Storage { read_only: false },
                Some("read-only-storage") => wgpu::BufferBindingType::Storage { read_only: true },
                _ => wgpu::BufferBindingType::Uniform,
            },
            has_dynamic_offset: buffer.has_dynamic_offset,
            min_binding_size: buffer.min_binding_size.and_then(std::num::NonZeroU64::new),
        }
    } else if let Some(sampler) = &entry.sampler {
        wgpu::BindingType::Sampler(match sampler.ty.as_deref() {
            Some("non-filtering") => wgpu::SamplerBindingType::NonFiltering,
            Some("comparison") => wgpu::SamplerBindingType::Comparison,
            _ => wgpu::SamplerBindingType::Filtering,
        })
    } else if let Some(storage) = &entry.storage_texture {
        wgpu::BindingType::StorageTexture {
            access: match storage.access.as_deref() {
                Some("read-only") => wgpu::StorageTextureAccess::ReadOnly,
                Some("read-write") => wgpu::StorageTextureAccess::ReadWrite,
                Some("atomic") => wgpu::StorageTextureAccess::Atomic,
                _ => wgpu::StorageTextureAccess::WriteOnly,
            },
            format: crate::types::parse_texture_format(&storage.format),
            view_dimension: compute_view_dimension(storage.view_dimension.as_deref()),
        }
    } else {
        let texture = entry.texture.clone().unwrap_or_default();
        wgpu::BindingType::Texture {
            sample_type: match texture.sample_type.as_deref() {
                Some("unfilterable-float") => wgpu::TextureSampleType::Float { filterable: false },
                Some("depth") => wgpu::TextureSampleType::Depth,
                Some("sint") => wgpu::TextureSampleType::Sint,
                Some("uint") => wgpu::TextureSampleType::Uint,
                _ => wgpu::TextureSampleType::Float { filterable: true },
            },
            view_dimension: compute_view_dimension(texture.view_dimension.as_deref()),
            multisampled: texture.multisampled.unwrap_or(false),
        }
    };
    wgpu::BindGroupLayoutEntry {
        binding: entry.binding,
        visibility: entry
            .visibility
            .map(wgpu::ShaderStages::from_bits_truncate)
            .unwrap_or(stages),
        ty,
        count: None,
    }
}

fn is_depth_only_render_pipeline(
    pass_tag: u8,
    desc: &crate::types::NativeShaderProgramDesc,
) -> bool {
    pass_tag == PASS_TAG_SHADOW_DEPTH
        || pass_tag == PASS_TAG_DEPTH_PREPASS
        || desc.no_color_targets
        || (desc.fragment_entry_point.is_none()
            && desc.color_formats.is_empty()
            && desc.color_targets.is_empty()
            && (desc.depth_format.is_some() || desc.depth_stencil.is_some()))
}

fn shader_default_color_formats(
    desc: &crate::types::NativeShaderProgramDesc,
    default_color_fmt: wgpu::TextureFormat,
) -> Vec<wgpu::TextureFormat> {
    if !desc.color_targets.is_empty() {
        desc.color_targets
            .iter()
            .map(|ct| parse_texture_format(&ct.format))
            .collect()
    } else if desc.no_color_targets {
        Vec::new()
    } else if desc.color_formats.is_empty() {
        vec![default_color_fmt]
    } else {
        desc.color_formats
            .iter()
            .map(|fmt| parse_texture_format(fmt))
            .collect()
    }
}

fn can_override_render_color_formats(
    desc: &crate::types::NativeShaderProgramDesc,
    pass_color_formats: &[wgpu::TextureFormat],
) -> bool {
    // A single color-disabled target carries a write mask for stencil/depth draws.
    // Its attachment format still must match the pass, including direct LDR output.
    !pass_color_formats.is_empty()
        && (desc.color_targets.is_empty()
            || (pass_color_formats.len() == 1
                && matches!(desc.color_targets.as_slice(), [target] if target.write_mask == Some(0))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::NativeShaderProgramDesc;

    #[test]
    fn atomic_visibility_uses_a_typed_storage_texture_in_both_stages() {
        use crate::types::{bytes_per_pixel, decode_format_code, format_to_webgpu_str};
        let format = decode_format_code(43);
        assert_eq!(format, wgpu::TextureFormat::R64Uint);
        assert_eq!(format_to_webgpu_str(format), "r64uint");
        assert_eq!(bytes_per_pixel(format), 8);
        assert_eq!(decode_format_code(41), wgpu::TextureFormat::Rg32Uint);
        let entry = crate::types::NativeBindGroupLayoutEntry {
            binding: 0,
            visibility: None,
            buffer: None,
            texture: None,
            sampler: None,
            storage_texture: Some(crate::types::NativeLayoutStorageTexture {
                access: Some("atomic".into()),
                format: "r64uint".into(),
                view_dimension: None,
            }),
        };
        for stage in [wgpu::ShaderStages::COMPUTE, wgpu::ShaderStages::FRAGMENT] {
            let layout = declared_layout_entry(&entry, stage);
            assert_eq!(layout.visibility, stage);
            assert_eq!(
                layout.ty,
                wgpu::BindingType::StorageTexture {
                    access: wgpu::StorageTextureAccess::Atomic,
                    format,
                    view_dimension: wgpu::TextureViewDimension::D2,
                }
            );
        }
    }

    #[test]
    fn explicit_empty_color_formats_with_fragment_entry_is_depth_only() {
        let desc = NativeShaderProgramDesc {
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_seed".to_owned()),
            color_formats: Vec::new(),
            no_color_targets: true,
            depth_format: Some("depth32float".to_owned()),
            ..Default::default()
        };
        assert!(is_depth_only_render_pipeline(0, &desc));
        assert!(shader_default_color_formats(&desc, wgpu::TextureFormat::Rgba8Unorm).is_empty());
    }

    #[test]
    fn omitted_color_formats_with_fragment_entry_uses_swapchain_fallback() {
        let desc = NativeShaderProgramDesc {
            vertex_entry_point: Some("vs_main".to_owned()),
            fragment_entry_point: Some("fs_main".to_owned()),
            color_formats: Vec::new(),
            no_color_targets: false,
            depth_format: Some("depth32float".to_owned()),
            ..Default::default()
        };
        assert!(!is_depth_only_render_pipeline(0, &desc));
        assert_eq!(
            shader_default_color_formats(&desc, wgpu::TextureFormat::Bgra8Unorm),
            vec![wgpu::TextureFormat::Bgra8Unorm]
        );
    }

    #[test]
    fn vertex_stream_mask_selects_non_contiguous_streams_and_preserves_instance_slots() {
        use crate::types::NativeVertexAttribute;
        let selector = encode_vertex_stream_mask_selector(Some(0b1011), Some(2));
        assert_eq!(selector, Some(SPLIT_STREAM_MASK_TAG_BIT | 0b1011));
        let (indices, count) = select_split_stream_indices(5, selector);
        assert_eq!(&indices[..count], &[0, 1, 3]);

        // Shader declares vertex slots 0, 1, 3 and an instanced slot at slot 2 + trailing slot 4.
        let mk_vb = |step: Option<&str>, loc: u32| NativeVertexBufferLayout {
            array_stride: 16,
            step_mode: step.map(str::to_owned),
            attributes: vec![NativeVertexAttribute {
                format: "float32x4".to_owned(),
                offset: 0,
                shader_location: loc,
            }],
        };
        let shader_vbs = vec![
            mk_vb(None, 0),
            mk_vb(None, 2),
            mk_vb(Some("instance"), 8),
            mk_vb(None, 13),
            mk_vb(Some("instance"), 9),
        ];
        let (bindings, b_count) =
            compute_split_stream_bindings(&shader_vbs, 5, selector).expect("bindings");
        assert_eq!(b_count, 3);
        assert_eq!(
            &bindings[..3],
            &[
                SplitStreamBinding {
                    gpu_slot: 0,
                    stream_index: 0
                },
                SplitStreamBinding {
                    gpu_slot: 1,
                    stream_index: 1
                },
                SplitStreamBinding {
                    gpu_slot: 3,
                    stream_index: 3
                },
            ]
        );

        let streams: Vec<_> = (0..5)
            .map(|slot| NativeMeshVertexStreamDesc {
                offset: u64::from(slot) * 128,
                size: 128,
                array_stride: 16,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: slot,
                }],
            })
            .collect();
        let selected = &bindings[..b_count];
        let declaration = split_selected_stream_layout_key(&streams, selected);
        // A reallocation changes only the binding ranges. The pipeline declaration
        // still agrees, even if an unselected stream has a different layout.
        let matches = |source: &[NativeMeshVertexStreamDesc], slots: &[SplitStreamBinding]| {
            matches_split_layout(&declaration, source, slots)
        };
        let mut relocated = streams.clone();
        relocated[3].offset += 4096;
        relocated[3].size *= 2;
        relocated[2].attributes.clear();
        assert!(matches(&relocated, selected));
        assert!(!matches(&streams, &selected[..1]));
        let mut changed_slot = selected.to_vec();
        changed_slot[1].gpu_slot += 1;
        assert!(!matches(&streams, &changed_slot));
        for field in 0..5 {
            let mut changed = streams.clone();
            let stream = &mut changed[3];
            match field {
                0 => stream.array_stride += 4,
                1 => stream.attributes[0].shader_location += 1,
                2 => stream.attributes[0].offset += 4,
                3 => stream.attributes[0].format = "uint32x2".to_string(),
                _ => stream.attributes.clear(),
            }
            assert!(!matches(&changed, selected));
            assert_ne!(declaration, split_selected_stream_layout_key(&changed, selected));
        }
    }
}
