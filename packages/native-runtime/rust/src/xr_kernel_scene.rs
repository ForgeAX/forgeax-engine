//! Real ForgeAX `WgpuKernelExecutor` (`render-kernel`) scene running inside
//! [`crate::xr_app_host::run_openxr_app_host`] on Android Vulkan OpenXR 1.1 swapchains.
//!
//! Proves the engine's actual `PHYS_*` physical command stream, `WgpuKernelExecutor`
//! buffer/pipeline registries, Single-Pass Multiview (with Dual-Pass fallback),
//! Reverse-Z `Depth32Float` swapchain submission (`XR_KHR_composition_layer_depth`),
//! static compositor Quad HUD, and MR passthrough alpha-clear on live OpenXR runtimes.

use crate::audio_aaudio::listener_pose_from_xr;
use crate::xr_android_smoke::{
    asymmetric_reverse_z_proj, build_static_quad_hud_rgba, mat4_identity, mat4_mul,
    mat4_rotate_y_translate, view_matrix_from_pose,
};
use crate::xr_app_host::{
    log_android, OpenXrScene, OpenXrSceneFrameContext, OpenXrSceneFrameStats,
    OpenXrSceneInitContext, ANDROID_LOG_ERROR, ANDROID_LOG_INFO,
};
use forgeax_render_kernel_core::planner::{
    PHYS_BEGIN_RENDER_PASS, PHYS_DEF_BINDING_SET, PHYS_DRAW_INDEXED, PHYS_END_RENDER_PASS,
    PHYS_SET_BIND_GROUP, PHYS_SET_IB, PHYS_SET_PSO, PHYS_SET_VB,
};
use forgeax_render_kernel_core::pso::{SURFACE_DEPTH_SWAPCHAIN_HANDLE, SURFACE_SWAPCHAIN_HANDLE};
use forgeax_render_kernel_wgpu::types::NativeBufferDesc;
use forgeax_render_kernel_wgpu::WgpuKernelExecutor;
use std::num::NonZeroU32;

const BINDING_KIND_UNIFORM_SLICE: u32 = 5;
const VB_ROOM_ID: u32 = 401;
const IB_ROOM_ID: u32 = 402;
const VB_CENTER_ID: u32 = 403;
const IB_CENTER_ID: u32 = 404;
const PSO_DUAL_SLOT: u32 = 20;
const PSO_MULTIVIEW_SLOT: u32 = 21;

#[repr(C)]
#[derive(Clone, Copy)]
struct KernelVertex {
    pos: [f32; 3],
    normal: [f32; 3],
    color: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KernelDualUniforms {
    view_proj: [[f32; 4]; 4],
    model: [[f32; 4]; 4],
    eye_pos: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KernelMultiviewUniforms {
    view_proj: [[[f32; 4]; 4]; 2],
    model: [[f32; 4]; 4],
    eye_pos: [[f32; 4]; 2],
}

fn as_bytes<T>(slice: &[T]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(slice.as_ptr().cast::<u8>(), std::mem::size_of_val(slice)) }
}

const KERNEL_DUAL_WGSL: &str = r#"
struct Uniforms {
    view_proj: mat4x4<f32>,
    model: mat4x4<f32>,
    eye_pos: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;

struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
};
struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) world_pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
};

@vertex
fn vs_main(in: VsIn) -> VsOut {
    var out: VsOut;
    let wp = (u.model * vec4<f32>(in.pos, 1.0)).xyz;
    out.clip_pos = u.view_proj * vec4<f32>(wp, 1.0);
    out.world_pos = wp;
    out.normal = normalize((u.model * vec4<f32>(in.normal, 0.0)).xyz);
    out.color = in.color;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let n = normalize(in.normal);
    let l = normalize(vec3<f32>(0.45, 0.85, 0.35));
    let v = normalize(u.eye_pos.xyz - in.world_pos);
    let h = normalize(l + v);
    let ndl = max(dot(n, l), 0.0);
    let spec = pow(max(dot(n, h), 0.0), 32.0) * 0.25;
    let hemi = mix(vec3<f32>(0.10, 0.14, 0.22), vec3<f32>(0.32, 0.38, 0.48), n.y * 0.5 + 0.5);
    let lit = in.color * (hemi + vec3<f32>(0.88, 0.86, 0.82) * ndl) + vec3<f32>(spec);
    return vec4<f32>(lit, 1.0);
}
"#;

const KERNEL_MULTIVIEW_WGSL: &str = r#"
struct MultiviewUniforms {
    view_proj: array<mat4x4<f32>, 2>,
    model: mat4x4<f32>,
    eye_pos: array<vec4<f32>, 2>,
};
@group(0) @binding(0) var<uniform> u: MultiviewUniforms;

struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
};
struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) world_pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
    @location(3) eye_pos: vec3<f32>,
};

@vertex
fn vs_main(in: VsIn, @builtin(view_index) view_idx: u32) -> VsOut {
    var out: VsOut;
    let wp = (u.model * vec4<f32>(in.pos, 1.0)).xyz;
    out.clip_pos = u.view_proj[view_idx] * vec4<f32>(wp, 1.0);
    out.world_pos = wp;
    out.normal = normalize((u.model * vec4<f32>(in.normal, 0.0)).xyz);
    out.color = in.color;
    out.eye_pos = u.eye_pos[view_idx].xyz;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    let n = normalize(in.normal);
    let l = normalize(vec3<f32>(0.45, 0.85, 0.35));
    let v = normalize(in.eye_pos - in.world_pos);
    let h = normalize(l + v);
    let ndl = max(dot(n, l), 0.0);
    let spec = pow(max(dot(n, h), 0.0), 32.0) * 0.25;
    let hemi = mix(vec3<f32>(0.10, 0.14, 0.22), vec3<f32>(0.32, 0.38, 0.48), n.y * 0.5 + 0.5);
    let lit = in.color * (hemi + vec3<f32>(0.88, 0.86, 0.82) * ndl) + vec3<f32>(spec);
    return vec4<f32>(lit, 1.0);
}
"#;

fn push_lit_box(
    verts: &mut Vec<KernelVertex>,
    indices: &mut Vec<u32>,
    cx: f32,
    cy: f32,
    cz: f32,
    hx: f32,
    hy: f32,
    hz: f32,
    face_colors: [[f32; 3]; 6],
) {
    let faces: [([[f32; 3]; 4], [f32; 3], [f32; 3]); 6] = [
        (
            [
                [cx - hx, cy - hy, cz + hz],
                [cx + hx, cy - hy, cz + hz],
                [cx + hx, cy + hy, cz + hz],
                [cx - hx, cy + hy, cz + hz],
            ],
            [0.0, 0.0, 1.0],
            face_colors[0],
        ),
        (
            [
                [cx + hx, cy - hy, cz - hz],
                [cx - hx, cy - hy, cz - hz],
                [cx - hx, cy + hy, cz - hz],
                [cx + hx, cy + hy, cz - hz],
            ],
            [0.0, 0.0, -1.0],
            face_colors[1],
        ),
        (
            [
                [cx + hx, cy - hy, cz + hz],
                [cx + hx, cy - hy, cz - hz],
                [cx + hx, cy + hy, cz - hz],
                [cx + hx, cy + hy, cz + hz],
            ],
            [1.0, 0.0, 0.0],
            face_colors[2],
        ),
        (
            [
                [cx - hx, cy - hy, cz - hz],
                [cx - hx, cy - hy, cz + hz],
                [cx - hx, cy + hy, cz + hz],
                [cx - hx, cy + hy, cz - hz],
            ],
            [-1.0, 0.0, 0.0],
            face_colors[3],
        ),
        (
            [
                [cx - hx, cy + hy, cz + hz],
                [cx + hx, cy + hy, cz + hz],
                [cx + hx, cy + hy, cz - hz],
                [cx - hx, cy + hy, cz - hz],
            ],
            [0.0, 1.0, 0.0],
            face_colors[4],
        ),
        (
            [
                [cx - hx, cy - hy, cz - hz],
                [cx + hx, cy - hy, cz - hz],
                [cx + hx, cy - hy, cz + hz],
                [cx - hx, cy - hy, cz + hz],
            ],
            [0.0, -1.0, 0.0],
            face_colors[5],
        ),
    ];
    for (quad, normal, color) in faces {
        let base = verts.len() as u32;
        for pos in quad {
            verts.push(KernelVertex { pos, normal, color });
        }
        indices.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
    }
}

fn build_kernel_room_mesh(eye_y: f32) -> (Vec<KernelVertex>, Vec<u32>, Vec<KernelVertex>, Vec<u32>) {
    let mut room_v = Vec::new();
    let mut room_i = Vec::new();
    let floor_y = eye_y - 1.35;

    for gx in -4..4 {
        for gz in -6..2 {
            let x = gx as f32 * 0.75 + 0.375;
            let z = gz as f32 * 0.75 + 0.375;
            let in_pit = gx >= -1 && gx <= 0 && gz >= -4 && gz <= -2;
            let c = if in_pit {
                if (gx + gz) % 2 == 0 {
                    [0.08, 0.34, 0.50]
                } else {
                    [0.05, 0.20, 0.34]
                }
            } else if (gx + gz) % 2 == 0 {
                [0.16, 0.22, 0.32]
            } else {
                [0.26, 0.34, 0.46]
            };
            let y = if in_pit { floor_y - 2.6 } else { floor_y };
            push_lit_box(&mut room_v, &mut room_i, x, y, z, 0.36, 0.04, 0.36, [c; 6]);
        }
    }
    // Virtual Pit plank & calibration pillars
    push_lit_box(
        &mut room_v,
        &mut room_i,
        0.0,
        floor_y + 0.05,
        -2.25,
        0.22,
        0.03,
        1.45,
        [[0.96, 0.64, 0.14]; 6],
    );
    push_lit_box(
        &mut room_v,
        &mut room_i,
        -1.35,
        eye_y - 0.35,
        -2.2,
        0.15,
        0.95,
        0.15,
        [[0.95, 0.28, 0.34]; 6],
    );
    push_lit_box(
        &mut room_v,
        &mut room_i,
        1.35,
        eye_y - 0.35,
        -2.2,
        0.15,
        0.95,
        0.15,
        [[0.14, 0.86, 0.94]; 6],
    );

    // Khronos HelloXR 6-face high-contrast centerpiece cube
    let mut center_v = Vec::new();
    let mut center_i = Vec::new();
    push_lit_box(
        &mut center_v,
        &mut center_i,
        0.0,
        0.0,
        0.0,
        0.30,
        0.30,
        0.30,
        [
            [0.98, 0.36, 0.06], // +Z Khronos Orange
            [0.58, 0.26, 0.96], // -Z Violet
            [0.10, 0.86, 0.96], // +X Cyan
            [0.96, 0.22, 0.46], // -X Rose
            [0.92, 0.96, 1.00], // +Y White-Blue
            [0.34, 0.92, 0.32], // -Y Lime
        ],
    );

    (room_v, room_i, center_v, center_i)
}

#[allow(clippy::too_many_arguments)]
fn encode_kernel_phys_stream(
    out: &mut Vec<u32>,
    pso_slot: u32,
    multiview_mask: u32,
    has_depth: bool,
    clear_alpha: f32,
    room_indices: u32,
    center_indices: u32,
    room_ubo_offset: u32,
    center_ubo_offset: u32,
    ubo_size: u32,
) {
    out.clear();
    // Binding set 1 -> room UBO
    out.push((6u32 << 16) | u32::from(PHYS_DEF_BINDING_SET));
    out.push(1);
    out.push(1);
    out.push((BINDING_KIND_UNIFORM_SLICE << 16) | 0);
    out.push(room_ubo_offset);
    out.push(ubo_size);

    // Binding set 2 -> centerpiece UBO
    out.push((6u32 << 16) | u32::from(PHYS_DEF_BINDING_SET));
    out.push(2);
    out.push(1);
    out.push((BINDING_KIND_UNIFORM_SLICE << 16) | 0);
    out.push(center_ubo_offset);
    out.push(ubo_size);

    // Begin Render Pass
    let pass_len = 3u32 + 8u32 + if has_depth { 4u32 } else { 0u32 };
    let meta = 1u32 | (u32::from(has_depth) << 8) | ((multiview_mask & 0xFF) << 16);
    out.push((pass_len << 16) | u32::from(PHYS_BEGIN_RENDER_PASS));
    out.push(0);
    out.push(meta);
    // Color attachment 0 -> OpenXR color swapchain view
    out.push(SURFACE_SWAPCHAIN_HANDLE);
    out.push(0); // no resolve
    out.push(0); // mip 0, layer 0
    out.push(0); // LoadOp::Clear, StoreOp::Store
    out.push(0.02f32.to_bits());
    out.push(0.045f32.to_bits());
    out.push(0.095f32.to_bits());
    out.push(clear_alpha.to_bits());
    if has_depth {
        // Depth attachment -> OpenXR depth swapchain view (Reverse-Z Clear 0.0, Store for PTW)
        out.push(SURFACE_DEPTH_SWAPCHAIN_HANDLE);
        out.push(0);
        out.push(0);
        out.push(0.0f32.to_bits());
    }

    // Set PSO
    out.push((6u32 << 16) | u32::from(PHYS_SET_PSO));
    out.extend_from_slice(&[0, 0, 0, 0, pso_slot]);

    // Draw 1: Room
    out.push((4u32 << 16) | u32::from(PHYS_SET_BIND_GROUP));
    out.extend_from_slice(&[0, 1, 0]);
    out.push((4u32 << 16) | u32::from(PHYS_SET_VB));
    out.extend_from_slice(&[0x8000_0000, VB_ROOM_ID, 0]);
    out.push((4u32 << 16) | u32::from(PHYS_SET_IB));
    out.extend_from_slice(&[IB_ROOM_ID, 1, 0]);
    out.push((6u32 << 16) | u32::from(PHYS_DRAW_INDEXED));
    out.extend_from_slice(&[room_indices, 1, 0, 0, 0]);

    // Draw 2: Rotating HelloXR centerpiece
    out.push((4u32 << 16) | u32::from(PHYS_SET_BIND_GROUP));
    out.extend_from_slice(&[0, 2, 0]);
    out.push((4u32 << 16) | u32::from(PHYS_SET_VB));
    out.extend_from_slice(&[0x8000_0000, VB_CENTER_ID, 0]);
    out.push((4u32 << 16) | u32::from(PHYS_SET_IB));
    out.extend_from_slice(&[IB_CENTER_ID, 1, 0]);
    out.push((6u32 << 16) | u32::from(PHYS_DRAW_INDEXED));
    out.extend_from_slice(&[center_indices, 1, 0, 0, 0]);

    // End Render Pass
    out.push((1u32 << 16) | u32::from(PHYS_END_RENDER_PASS));
}

/// Real `WgpuKernelExecutor` OpenXR stereo scene (`--scene kernel`).
pub struct RenderKernelXrScene {
    executor: Option<WgpuKernelExecutor>,
    use_multiview: bool,
    fallback_depth_view: Option<wgpu::TextureView>,
    room_index_count: u32,
    center_index_count: u32,
    calibrated_eye_y: f32,
    room_calibrated: bool,
    cmd_scratch: Vec<u32>,
    ubo_scratch: Vec<u8>,
}

impl RenderKernelXrScene {
    pub fn new() -> Self {
        Self {
            executor: None,
            use_multiview: false,
            fallback_depth_view: None,
            room_index_count: 0,
            center_index_count: 0,
            calibrated_eye_y: 0.0,
            room_calibrated: false,
            cmd_scratch: Vec::with_capacity(128),
            ubo_scratch: Vec::with_capacity(1024),
        }
    }

    fn upload_room_mesh(exec: &mut WgpuKernelExecutor, eye_y: f32) -> (u32, u32) {
        let (room_v, room_i, center_v, center_i) = build_kernel_room_mesh(eye_y);
        let vb_usage = wgpu::BufferUsages::VERTEX.bits();
        let ib_usage = wgpu::BufferUsages::INDEX.bits();
        let rb = as_bytes(&room_v);
        exec.create_buffer(
            VB_ROOM_ID,
            &NativeBufferDesc {
                label: Some("forgeax.xr.kernel.room_vb".to_owned()),
                size: rb.len() as u32,
                usage: vb_usage,
            },
            Some(rb),
        );
        let ri = as_bytes(&room_i);
        exec.create_buffer(
            IB_ROOM_ID,
            &NativeBufferDesc {
                label: Some("forgeax.xr.kernel.room_ib".to_owned()),
                size: ri.len() as u32,
                usage: ib_usage,
            },
            Some(ri),
        );
        let cb = as_bytes(&center_v);
        exec.create_buffer(
            VB_CENTER_ID,
            &NativeBufferDesc {
                label: Some("forgeax.xr.kernel.center_vb".to_owned()),
                size: cb.len() as u32,
                usage: vb_usage,
            },
            Some(cb),
        );
        let ci = as_bytes(&center_i);
        exec.create_buffer(
            IB_CENTER_ID,
            &NativeBufferDesc {
                label: Some("forgeax.xr.kernel.center_ib".to_owned()),
                size: ci.len() as u32,
                usage: ib_usage,
            },
            Some(ci),
        );
        (room_i.len() as u32, center_i.len() as u32)
    }
}

impl OpenXrScene for RenderKernelXrScene {
    fn scene_id(&self) -> &'static str {
        "kernel"
    }

    fn init(&mut self, ctx: &mut OpenXrSceneInitContext<'_>) -> Result<(), String> {
        let mut exec = WgpuKernelExecutor::from_external_device(
            Some(ctx.adapter.clone()),
            ctx.device.clone(),
            ctx.queue.clone(),
            None,
        )
        .map_err(|e| format!("WgpuKernelExecutor::from_external_device failed: {e}"))?;

        self.use_multiview = ctx.use_multiview;
        let depth_fmt = ctx
            .presentation
            .depth_format
            .unwrap_or(wgpu::TextureFormat::Depth32Float);

        // If OpenXR did not expose a depth swapchain, allocate a transient Reverse-Z depth target.
        if ctx.presentation.depth_images.is_empty() {
            let layers = if self.use_multiview { 2 } else { 1 };
            let dim = if self.use_multiview {
                wgpu::TextureViewDimension::D2Array
            } else {
                wgpu::TextureViewDimension::D2
            };
            let tex = ctx.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("forgeax.xr.kernel.fallback_depth"),
                size: wgpu::Extent3d {
                    width: ctx.presentation.width,
                    height: ctx.presentation.height,
                    depth_or_array_layers: layers,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: depth_fmt,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            });
            self.fallback_depth_view = Some(tex.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(dim),
                ..Default::default()
            }));
        }

        let bgl = ctx
            .device
            .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("forgeax.xr.kernel.bgl"),
                entries: &[wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                }],
            });
        let layout = ctx
            .device
            .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some("forgeax.xr.kernel.layout"),
                bind_group_layouts: &[Some(&bgl)],
                immediate_size: 0,
            });
        let vbuf_layout = wgpu::VertexBufferLayout {
            array_stride: std::mem::size_of::<KernelVertex>() as u64,
            step_mode: wgpu::VertexStepMode::Vertex,
            attributes: &[
                wgpu::VertexAttribute {
                    format: wgpu::VertexFormat::Float32x3,
                    offset: 0,
                    shader_location: 0,
                },
                wgpu::VertexAttribute {
                    format: wgpu::VertexFormat::Float32x3,
                    offset: 12,
                    shader_location: 1,
                },
                wgpu::VertexAttribute {
                    format: wgpu::VertexFormat::Float32x3,
                    offset: 24,
                    shader_location: 2,
                },
            ],
        };

        let shader_src = if self.use_multiview {
            KERNEL_MULTIVIEW_WGSL
        } else {
            KERNEL_DUAL_WGSL
        };
        let shader = ctx.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("forgeax.xr.kernel.shader"),
            source: wgpu::ShaderSource::Wgsl(shader_src.into()),
        });
        let pso = ctx
            .device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("forgeax.xr.kernel.pso"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: &shader,
                    entry_point: Some("vs_main"),
                    compilation_options: Default::default(),
                    buffers: &[Some(vbuf_layout)],
                },
                primitive: wgpu::PrimitiveState {
                    topology: wgpu::PrimitiveTopology::TriangleList,
                    cull_mode: Some(wgpu::Face::Back),
                    front_face: wgpu::FrontFace::Ccw,
                    ..Default::default()
                },
                depth_stencil: Some(wgpu::DepthStencilState {
                    format: depth_fmt,
                    depth_write_enabled: Some(true),
                    depth_compare: Some(wgpu::CompareFunction::GreaterEqual),
                    stencil: Default::default(),
                    bias: Default::default(),
                }),
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: &shader,
                    entry_point: Some("fs_main"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: ctx.presentation.color_format,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: if self.use_multiview {
                    NonZeroU32::new(0b11)
                } else {
                    None
                },
                cache: None,
            });
        let pso_slot = if self.use_multiview {
            PSO_MULTIVIEW_SLOT
        } else {
            PSO_DUAL_SLOT
        };
        exec.register_pipeline(pso_slot, pso);

        let (ri, ci) = Self::upload_room_mesh(&mut exec, 0.0);
        self.room_index_count = ri;
        self.center_index_count = ci;

        let init_input = *ctx.bridge.input.lock();
        let init_tel = *ctx.bridge.telemetry.lock();
        if init_tel.quad_layer_active {
            if let Some(qcfg) = ctx.quad_config {
                let hud_rgba = build_static_quad_hud_rgba(
                    qcfg.width,
                    qcfg.height,
                    self.use_multiview,
                    !ctx.presentation.depth_images.is_empty(),
                    ctx.audio_active,
                    init_input.action_set_attached,
                    init_input.hand_tracking_enabled,
                );
                ctx.bridge.submit_quad_rgba(hud_rgba);
            }
        }

        log_android(
            ANDROID_LOG_INFO,
            &format!(
                "KERNEL_SCENE_INIT OK: WgpuKernelExecutor external Vulkan device ready (mv={}, depth_swapchain={}, room_idx={}, center_idx={})",
                self.use_multiview,
                !ctx.presentation.depth_images.is_empty(),
                self.room_index_count,
                self.center_index_count
            ),
        );
        self.executor = Some(exec);
        Ok(())
    }

    fn render_frame(&mut self, ctx: &mut OpenXrSceneFrameContext<'_>) -> OpenXrSceneFrameStats {
        let Some(exec) = self.executor.as_mut() else {
            return OpenXrSceneFrameStats::default();
        };

        let views = ctx.views;
        if !self.room_calibrated {
            self.calibrated_eye_y = views[0].pose.position.y;
            let (ri, ci) = Self::upload_room_mesh(exec, self.calibrated_eye_y);
            self.room_index_count = ri;
            self.center_index_count = ci;
            self.room_calibrated = true;
        }

        let t = ctx.elapsed_sec;
        if let Some(audio) = ctx.audio_engine {
            let head_pos = [
                0.5 * (views[0].pose.position.x + views[1].pose.position.x),
                0.5 * (views[0].pose.position.y + views[1].pose.position.y),
                0.5 * (views[0].pose.position.z + views[1].pose.position.z),
            ];
            let q = views[0].pose.orientation;
            if let Some(mut m) = audio.mixer.try_lock() {
                m.set_listener_pose(listener_pose_from_xr(head_pos, [q.x, q.y, q.z, q.w]));
            }
        }

        let vp0 = mat4_mul(
            asymmetric_reverse_z_proj(views[0].fov, 0.05, 100.0),
            view_matrix_from_pose(views[0].pose),
        );
        let vp1 = mat4_mul(
            asymmetric_reverse_z_proj(views[1].fov, 0.05, 100.0),
            view_matrix_from_pose(views[1].pose),
        );
        let eye0 = [
            views[0].pose.position.x,
            views[0].pose.position.y,
            views[0].pose.position.z,
            1.0,
        ];
        let eye1 = [
            views[1].pose.position.x,
            views[1].pose.position.y,
            views[1].pose.position.z,
            1.0,
        ];
        let center_model = mat4_rotate_y_translate(t * 0.9, 0.0, self.calibrated_eye_y, -2.25);
        let clear_alpha = if ctx.passthrough_active { 0.0 } else { 1.0 };

        let c_img = &ctx.presentation.color_images[ctx.color_image_index as usize];
        let d_img = ctx
            .depth_image_index
            .and_then(|di| ctx.presentation.depth_images.get(di as usize));

        if self.use_multiview {
            let ubo_size = std::mem::size_of::<KernelMultiviewUniforms>();
            let stride = (ubo_size + 255) & !255; // 256-byte minUniformBufferOffsetAlignment
            self.ubo_scratch.clear();
            self.ubo_scratch.resize(stride * 2, 0);
            let room_u = KernelMultiviewUniforms {
                view_proj: [vp0, vp1],
                model: mat4_identity(),
                eye_pos: [eye0, eye1],
            };
            let center_u = KernelMultiviewUniforms {
                view_proj: [vp0, vp1],
                model: center_model,
                eye_pos: [eye0, eye1],
            };
            self.ubo_scratch[..ubo_size].copy_from_slice(as_bytes(&[room_u]));
            self.ubo_scratch[stride..stride + ubo_size].copy_from_slice(as_bytes(&[center_u]));

            let depth_view = d_img
                .map(|d| &d.multiview_view)
                .or(self.fallback_depth_view.as_ref());
            encode_kernel_phys_stream(
                &mut self.cmd_scratch,
                PSO_MULTIVIEW_SLOT,
                0b11,
                depth_view.is_some(),
                clear_alpha,
                self.room_index_count,
                self.center_index_count,
                0,
                stride as u32,
                ubo_size as u32,
            );
            if let Err(e) = exec.execute_physical_stream_with_targets(
                &self.cmd_scratch,
                &self.ubo_scratch,
                Some(&c_img.multiview_view),
                depth_view,
            ) {
                log_android(ANDROID_LOG_ERROR, &format!("kernel multiview exec error: {e}"));
            }
        } else {
            let ubo_size = std::mem::size_of::<KernelDualUniforms>();
            let stride = (ubo_size + 255) & !255;
            let vps = [vp0, vp1];
            let eyes = [eye0, eye1];
            for eye in 0..2 {
                self.ubo_scratch.clear();
                self.ubo_scratch.resize(stride * 2, 0);
                let room_u = KernelDualUniforms {
                    view_proj: vps[eye],
                    model: mat4_identity(),
                    eye_pos: eyes[eye],
                };
                let center_u = KernelDualUniforms {
                    view_proj: vps[eye],
                    model: center_model,
                    eye_pos: eyes[eye],
                };
                self.ubo_scratch[..ubo_size].copy_from_slice(as_bytes(&[room_u]));
                self.ubo_scratch[stride..stride + ubo_size].copy_from_slice(as_bytes(&[center_u]));

                let depth_view = d_img
                    .map(|d| &d.eye_views[eye])
                    .or(self.fallback_depth_view.as_ref());
                encode_kernel_phys_stream(
                    &mut self.cmd_scratch,
                    PSO_DUAL_SLOT,
                    0,
                    depth_view.is_some(),
                    clear_alpha,
                    self.room_index_count,
                    self.center_index_count,
                    0,
                    stride as u32,
                    ubo_size as u32,
                );
                if let Err(e) = exec.execute_physical_stream_with_targets(
                    &self.cmd_scratch,
                    &self.ubo_scratch,
                    Some(&c_img.eye_views[eye]),
                    depth_view,
                ) {
                    log_android(ANDROID_LOG_ERROR, &format!("kernel eye {eye} exec error: {e}"));
                }
            }
        }

        OpenXrSceneFrameStats {
            grabs: 0,
            submit_depth: d_img.is_some(),
        }
    }
}
