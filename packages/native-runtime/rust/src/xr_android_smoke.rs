//! Interactive OpenXR 1.1 diagnostic & hardware-certification scene (`InteractiveSmokeScene`)
//! running on top of [`crate::xr_app_host::run_openxr_app_host`].
//!
//! Renders the optical calibration room + Virtual Pit, rotating centerpiece,
//! 52 live 26-joint hand cubes + 6-DOF controller aim rays, 3 grabbable/throwable
//! cubes with haptics + AAudio HRTF chimes, and the 6-badge static Quad HUD.

use crate::audio_aaudio::{listener_pose_from_xr, trigger_spatial_voice};
use crate::xr_app_host::{
    log_android, run_openxr_app_host, OpenXrHostConfig, OpenXrScene, OpenXrSceneFrameContext,
    OpenXrSceneFrameStats, OpenXrSceneInitContext, ANDROID_LOG_INFO,
};
use crate::xr_openxr_abi::{
    forgeax_xr_clear_android_context, forgeax_xr_set_android_context,
    forgeax_xr_set_lifecycle_resumed, XrFovf, XrPosef, XrQuaternionf,
    XR_SPACE_LOCATION_POSITION_VALID_BIT,
};
use crate::xr_runtime::FXR1_MAGIC;
use std::ffi::{c_char, c_void, CStr};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use wgpu::util::DeviceExt;

const JNI_VERSION_1_6: i32 = 0x0001_0006;
const MAX_DYNAMIC_VERTS: usize = 8192;

static JAVA_VM_PTR: AtomicUsize = AtomicUsize::new(0);
static SMOKE_RUNNING: AtomicBool = AtomicBool::new(false);

#[no_mangle]
pub unsafe extern "C" fn JNI_OnLoad(vm: *mut c_void, _reserved: *mut c_void) -> i32 {
    JAVA_VM_PTR.store(vm as usize, Ordering::Release);
    log_android(ANDROID_LOG_INFO, "JNI_OnLoad: ForgeAX native runtime loaded");
    JNI_VERSION_1_6
}

unsafe fn jni_new_global_ref(env: *mut c_void, obj: *mut c_void) -> *mut c_void {
    if env.is_null() || obj.is_null() {
        return std::ptr::null_mut();
    }
    let vtable = *(env as *const *const *const c_void);
    let new_global_ref: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
        std::mem::transmute(*vtable.add(21));
    new_global_ref(env, obj)
}

unsafe fn jni_read_utf_string(env: *mut c_void, jstr: *mut c_void) -> Option<String> {
    if env.is_null() || jstr.is_null() {
        return None;
    }
    let vtable = *(env as *const *const *const c_void);
    let get_utf: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut u8) -> *const c_char =
        std::mem::transmute(*vtable.add(169));
    let release_utf: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_char) =
        std::mem::transmute(*vtable.add(170));
    let ptr = get_utf(env, jstr, std::ptr::null_mut());
    if ptr.is_null() {
        return None;
    }
    let out = CStr::from_ptr(ptr).to_string_lossy().into_owned();
    release_utf(env, jstr, ptr);
    Some(out)
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Vertex {
    pos: [f32; 3],
    color: [f32; 3],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct DualUniforms {
    view_proj: [[f32; 4]; 4],
    model: [[f32; 4]; 4],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MultiviewUniforms {
    view_proj: [[[f32; 4]; 4]; 2],
    model: [[f32; 4]; 4],
}

struct GrabbableCube {
    pos: [f32; 3],
    vel: [f32; 3],
    half_extent: f32,
    base_color: [f32; 3],
    held_by: Option<usize>,
    home_pos: [f32; 3],
}

fn as_bytes<T>(slice: &[T]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(slice.as_ptr().cast::<u8>(), std::mem::size_of_val(slice)) }
}

/// Right-handed OpenXR asymmetric-FOV Reverse-Z projection (near -> 1.0, far -> 0.0).
pub(crate) fn asymmetric_reverse_z_proj(fov: XrFovf, near: f32, far: f32) -> [[f32; 4]; 4] {
    let l = fov.angle_left.tan();
    let r = fov.angle_right.tan();
    let u = fov.angle_up.tan();
    let d = fov.angle_down.tan();
    let w = (r - l).max(1e-5);
    let h = (u - d).max(1e-5);
    let c22 = near / (far - near);
    let c32 = (far * near) / (far - near);
    [
        [2.0 / w, 0.0, 0.0, 0.0],
        [0.0, 2.0 / h, 0.0, 0.0],
        [(r + l) / w, (u + d) / h, c22, -1.0],
        [0.0, 0.0, c32, 0.0],
    ]
}

pub(crate) fn view_matrix_from_pose(pose: XrPosef) -> [[f32; 4]; 4] {
    let q = pose.orientation;
    let norm = (q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w).sqrt();
    let (qx, qy, qz, qw) = if norm > 1e-6 {
        (q.x / norm, q.y / norm, q.z / norm, q.w / norm)
    } else {
        (0.0, 0.0, 0.0, 1.0)
    };
    let xx = qx * qx;
    let yy = qy * qy;
    let zz = qz * qz;
    let xy = qx * qy;
    let xz = qx * qz;
    let yz = qy * qz;
    let wx = qw * qx;
    let wy = qw * qy;
    let wz = qw * qz;

    let r00 = 1.0 - 2.0 * (yy + zz);
    let r01 = 2.0 * (xy + wz);
    let r02 = 2.0 * (xz - wy);
    let r10 = 2.0 * (xy - wz);
    let r11 = 1.0 - 2.0 * (xx + zz);
    let r12 = 2.0 * (yz + wx);
    let r20 = 2.0 * (xz + wy);
    let r21 = 2.0 * (yz - wx);
    let r22 = 1.0 - 2.0 * (xx + yy);

    let p = pose.position;
    let tx = -(r00 * p.x + r01 * p.y + r02 * p.z);
    let ty = -(r10 * p.x + r11 * p.y + r12 * p.z);
    let tz = -(r20 * p.x + r21 * p.y + r22 * p.z);

    [
        [r00, r10, r20, 0.0],
        [r01, r11, r21, 0.0],
        [r02, r12, r22, 0.0],
        [tx, ty, tz, 1.0],
    ]
}

pub(crate) fn mat4_mul(a: [[f32; 4]; 4], b: [[f32; 4]; 4]) -> [[f32; 4]; 4] {
    let mut out = [[0.0f32; 4]; 4];
    for c in 0..4 {
        for r in 0..4 {
            out[c][r] = a[0][r] * b[c][0]
                + a[1][r] * b[c][1]
                + a[2][r] * b[c][2]
                + a[3][r] * b[c][3];
        }
    }
    out
}

pub(crate) fn mat4_rotate_y_translate(angle: f32, tx: f32, ty: f32, tz: f32) -> [[f32; 4]; 4] {
    let (s, c) = angle.sin_cos();
    [
        [c, 0.0, -s, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [s, 0.0, c, 0.0],
        [tx, ty, tz, 1.0],
    ]
}

pub(crate) fn mat4_identity() -> [[f32; 4]; 4] {
    [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

fn quat_forward(q: XrQuaternionf) -> [f32; 3] {
    let n = (q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w).sqrt();
    let (x, y, z, w) = if n > 1e-6 {
        (q.x / n, q.y / n, q.z / n, q.w / n)
    } else {
        (0.0, 0.0, 0.0, 1.0)
    };
    [
        -2.0 * (x * z + w * y),
        -2.0 * (y * z - w * x),
        -(1.0 - 2.0 * (x * x + y * y)),
    ]
}

fn dist3(a: [f32; 3], b: [f32; 3]) -> f32 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    let dz = a[2] - b[2];
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn push_box(
    verts: &mut Vec<Vertex>,
    cx: f32,
    cy: f32,
    cz: f32,
    hx: f32,
    hy: f32,
    hz: f32,
    base_color: [f32; 3],
) {
    if verts.len() + 36 > verts.capacity() && verts.capacity() == MAX_DYNAMIC_VERTS {
        return;
    }
    let faces: [([[f32; 3]; 4], f32); 6] = [
        (
            [
                [cx - hx, cy - hy, cz + hz],
                [cx + hx, cy - hy, cz + hz],
                [cx + hx, cy + hy, cz + hz],
                [cx - hx, cy + hy, cz + hz],
            ],
            1.0,
        ),
        (
            [
                [cx + hx, cy - hy, cz - hz],
                [cx - hx, cy - hy, cz - hz],
                [cx - hx, cy + hy, cz - hz],
                [cx + hx, cy + hy, cz - hz],
            ],
            0.55,
        ),
        (
            [
                [cx + hx, cy - hy, cz + hz],
                [cx + hx, cy - hy, cz - hz],
                [cx + hx, cy + hy, cz - hz],
                [cx + hx, cy + hy, cz + hz],
            ],
            0.82,
        ),
        (
            [
                [cx - hx, cy - hy, cz - hz],
                [cx - hx, cy - hy, cz + hz],
                [cx - hx, cy + hy, cz + hz],
                [cx - hx, cy + hy, cz - hz],
            ],
            0.68,
        ),
        (
            [
                [cx - hx, cy + hy, cz + hz],
                [cx + hx, cy + hy, cz + hz],
                [cx + hx, cy + hy, cz - hz],
                [cx - hx, cy + hy, cz - hz],
            ],
            1.15,
        ),
        (
            [
                [cx - hx, cy - hy, cz - hz],
                [cx + hx, cy - hy, cz - hz],
                [cx + hx, cy - hy, cz + hz],
                [cx - hx, cy - hy, cz + hz],
            ],
            0.40,
        ),
    ];
    for (quad, shade) in faces {
        let color = [
            (base_color[0] * shade).min(1.0),
            (base_color[1] * shade).min(1.0),
            (base_color[2] * shade).min(1.0),
        ];
        for idx in [0usize, 1, 2, 0, 2, 3] {
            verts.push(Vertex {
                pos: quad[idx],
                color,
            });
        }
    }
}

fn build_calibration_room_vertices(eye_y: f32) -> (Vec<Vertex>, Vec<Vertex>) {
    let mut room = Vec::new();
    let floor_y = eye_y - 1.35;

    for gx in -4..4 {
        for gz in -6..2 {
            let x = gx as f32 * 0.75 + 0.375;
            let z = gz as f32 * 0.75 + 0.375;
            let in_pit = gx >= -1 && gx <= 0 && gz >= -4 && gz <= -2;
            if in_pit {
                let c = if (gx + gz) % 2 == 0 {
                    [0.06, 0.24, 0.36]
                } else {
                    [0.04, 0.14, 0.24]
                };
                push_box(&mut room, x, floor_y - 2.6, z, 0.36, 0.04, 0.36, c);
            } else {
                let c = if (gx + gz) % 2 == 0 {
                    [0.14, 0.19, 0.27]
                } else {
                    [0.22, 0.28, 0.38]
                };
                push_box(&mut room, x, floor_y, z, 0.36, 0.04, 0.36, c);
            }
        }
    }
    push_box(
        &mut room,
        0.0,
        floor_y + 0.05,
        -2.25,
        0.22,
        0.03,
        1.45,
        [0.95, 0.62, 0.12],
    );
    push_box(&mut room, 0.0, eye_y - 0.56, -0.58, 0.48, 0.025, 0.20, [0.18, 0.25, 0.36]);
    push_box(&mut room, -1.25, eye_y - 0.35, -2.0, 0.14, 0.95, 0.14, [0.95, 0.26, 0.32]);
    push_box(&mut room, 1.25, eye_y - 0.35, -2.0, 0.14, 0.95, 0.14, [0.16, 0.85, 0.92]);
    push_box(&mut room, -2.0, eye_y - 0.1, -3.6, 0.18, 1.2, 0.18, [0.35, 0.78, 0.45]);
    push_box(&mut room, 2.0, eye_y - 0.1, -3.6, 0.18, 1.2, 0.18, [0.95, 0.78, 0.22]);
    push_box(&mut room, 0.0, eye_y + 0.95, -4.2, 1.8, 0.08, 0.08, [0.28, 0.68, 0.98]);
    push_box(&mut room, -1.8, eye_y - 0.15, -4.2, 0.08, 1.1, 0.08, [0.28, 0.68, 0.98]);
    push_box(&mut room, 1.8, eye_y - 0.15, -4.2, 0.08, 1.1, 0.08, [0.28, 0.68, 0.98]);

    let mut centerpiece = Vec::new();
    push_box(&mut centerpiece, 0.0, 0.0, 0.0, 0.28, 0.28, 0.28, [0.16, 0.82, 0.94]);
    push_box(&mut centerpiece, 0.0, 0.36, 0.0, 0.12, 0.12, 0.12, [0.98, 0.74, 0.18]);
    push_box(&mut centerpiece, 0.0, -0.36, 0.0, 0.12, 0.12, 0.12, [0.96, 0.32, 0.48]);
    push_box(&mut centerpiece, 0.42, 0.0, 0.0, 0.08, 0.08, 0.08, [0.32, 0.92, 0.56]);
    push_box(&mut centerpiece, -0.42, 0.0, 0.0, 0.08, 0.08, 0.08, [0.76, 0.44, 0.98]);

    (room, centerpiece)
}

fn make_grabbable_cubes(eye_y: f32) -> [GrabbableCube; 3] {
    let table_top = eye_y - 0.535;
    let h = 0.055;
    let y = table_top + h;
    [
        GrabbableCube {
            pos: [-0.26, y, -0.58],
            vel: [0.0; 3],
            half_extent: h,
            base_color: [0.98, 0.38, 0.42],
            held_by: None,
            home_pos: [-0.26, y, -0.58],
        },
        GrabbableCube {
            pos: [0.0, y, -0.58],
            vel: [0.0; 3],
            half_extent: h,
            base_color: [0.22, 0.90, 0.62],
            held_by: None,
            home_pos: [0.0, y, -0.58],
        },
        GrabbableCube {
            pos: [0.26, y, -0.58],
            vel: [0.0; 3],
            half_extent: h,
            base_color: [0.98, 0.78, 0.18],
            held_by: None,
            home_pos: [0.26, y, -0.58],
        },
    ]
}

pub(crate) fn build_static_quad_hud_rgba(
    w: u32,
    h: u32,
    multiview: bool,
    msaa: bool,
    audio: bool,
    actions: bool,
    hands: bool,
) -> Vec<u8> {
    let mut px = vec![0u8; (w * h * 4) as usize];
    let mut put = |x: u32, y: u32, r: u8, g: u8, b: u8, a: u8| {
        if x < w && y < h {
            let idx = ((y * w + x) * 4) as usize;
            px[idx] = r;
            px[idx + 1] = g;
            px[idx + 2] = b;
            px[idx + 3] = a;
        }
    };
    let fill_rect = |px: &mut [u8], x0: u32, y0: u32, rw: u32, rh: u32, rgba: [u8; 4]| {
        for y in y0..(y0 + rh).min(h) {
            for x in x0..(x0 + rw).min(w) {
                let idx = ((y * w + x) * 4) as usize;
                px[idx..idx + 4].copy_from_slice(&rgba);
            }
        }
    };

    for y in 0..h {
        for x in 0..w {
            let border = x < 4 || x >= w - 4 || y < 4 || y >= h - 4;
            if border {
                put(x, y, 48, 210, 245, 245);
            } else {
                put(x, y, 10, 20, 38, 212);
            }
        }
    }
    fill_rect(&mut px, 4, 4, w - 8, 12, [34, 196, 238, 235]);

    let badges: [(bool, [u8; 4]); 6] = [
        (multiview, [46, 224, 142, 255]),
        (msaa, [56, 189, 248, 255]),
        (true, [250, 204, 21, 255]),
        (audio, [249, 115, 22, 255]),
        (actions, [192, 132, 252, 255]),
        (hands, [251, 113, 133, 255]),
    ];
    let badge_w = 88u32;
    let badge_h = 54u32;
    let gap = 14u32;
    let start_x = 20u32;
    let start_y = 42u32;
    for (i, (ok, col)) in badges.into_iter().enumerate() {
        let bx = start_x + (i as u32) * (badge_w + gap);
        let fill = if ok { col } else { [70, 82, 102, 220] };
        fill_rect(&mut px, bx, start_y, badge_w, badge_h, fill);
        fill_rect(&mut px, bx + 7, start_y + 10, badge_w - 14, 12, [12, 22, 40, 220]);
        fill_rect(
            &mut px,
            bx + 7,
            start_y + 30,
            (badge_w - 14) / 2,
            10,
            [245, 250, 255, 235],
        );
    }
    px
}

const STEREO_DUAL_WGSL: &str = r#"
struct Uniforms {
    view_proj: mat4x4<f32>,
    model: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;

struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) color: vec3<f32>,
};
struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) color: vec3<f32>,
};

@vertex
fn vs_main(in: VsIn) -> VsOut {
    var out: VsOut;
    out.clip_pos = u.view_proj * (u.model * vec4<f32>(in.pos, 1.0));
    out.color = in.color;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.color, 1.0);
}
"#;

const STEREO_MULTIVIEW_WGSL: &str = r#"
struct MultiviewUniforms {
    view_proj: array<mat4x4<f32>, 2>,
    model: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> u: MultiviewUniforms;

struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) color: vec3<f32>,
};
struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) color: vec3<f32>,
};

@vertex
fn vs_main(in: VsIn, @builtin(view_index) view_idx: u32) -> VsOut {
    var out: VsOut;
    out.clip_pos = u.view_proj[view_idx] * (u.model * vec4<f32>(in.pos, 1.0));
    out.color = in.color;
    return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return vec4<f32>(in.color, 1.0);
}
"#;

struct SmokeGpuResources {
    use_multiview: bool,
    pipeline: wgpu::RenderPipeline,
    msaa_color_view: Option<wgpu::TextureView>,
    msaa_depth_view: wgpu::TextureView,
    room_vb: wgpu::Buffer,
    room_vert_count: u32,
    center_vb: wgpu::Buffer,
    center_vert_count: u32,
    dyn_vb: wgpu::Buffer,
    mv_room: (wgpu::Buffer, wgpu::BindGroup),
    mv_center: (wgpu::Buffer, wgpu::BindGroup),
    eye_room_uniforms: [(wgpu::Buffer, wgpu::BindGroup); 2],
    eye_center_uniforms: [(wgpu::Buffer, wgpu::BindGroup); 2],
}

struct InteractiveSmokeScene {
    gpu: Option<SmokeGpuResources>,
    dyn_verts: Vec<Vertex>,
    room_calibrated_y: bool,
    calibrated_eye_y: f32,
    cubes: [GrabbableCube; 3],
    prev_hand_pos: [[f32; 3]; 2],
    hand_vel: [[f32; 3]; 2],
    grab_count: u64,
}

impl InteractiveSmokeScene {
    fn new() -> Self {
        Self {
            gpu: None,
            dyn_verts: Vec::with_capacity(MAX_DYNAMIC_VERTS),
            room_calibrated_y: false,
            calibrated_eye_y: 0.0,
            cubes: make_grabbable_cubes(1.65),
            prev_hand_pos: [[0.0; 3]; 2],
            hand_vel: [[0.0; 3]; 2],
            grab_count: 0,
        }
    }
}

impl OpenXrScene for InteractiveSmokeScene {
    fn scene_id(&self) -> &'static str {
        "smoke"
    }

    fn init(&mut self, ctx: &mut OpenXrSceneInitContext<'_>) -> Result<(), String> {
        let device = ctx.device;
        let use_multiview = ctx.use_multiview;
        let sample_count = ctx.sample_count;
        let init_input = *ctx.bridge.input.lock();
        let init_tel = *ctx.bridge.telemetry.lock();

        if init_tel.quad_layer_active {
            if let Some(qcfg) = ctx.quad_config {
                let hud_rgba = build_static_quad_hud_rgba(
                    qcfg.width,
                    qcfg.height,
                    use_multiview,
                    sample_count > 1,
                    ctx.audio_active,
                    init_input.action_set_attached,
                    init_input.hand_tracking_enabled,
                );
                ctx.bridge.submit_quad_rgba(hud_rgba);
            }
        }

        let shader_src = if use_multiview {
            STEREO_MULTIVIEW_WGSL
        } else {
            STEREO_DUAL_WGSL
        };
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("forgeax.xr.tier3.shader"),
            source: wgpu::ShaderSource::Wgsl(shader_src.into()),
        });
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("forgeax.xr.tier3.bgl"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("forgeax.xr.tier3.layout"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let depth_format = wgpu::TextureFormat::Depth32Float;
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("forgeax.xr.tier3.pipeline"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<Vertex>() as u64,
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
                    ],
                })],
            },
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                cull_mode: Some(wgpu::Face::Back),
                front_face: wgpu::FrontFace::Ccw,
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format: depth_format,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::GreaterEqual),
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: wgpu::MultisampleState {
                count: sample_count,
                mask: !0,
                alpha_to_coverage_enabled: false,
            },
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
            multiview_mask: if use_multiview {
                NonZeroU32::new(0b11)
            } else {
                None
            },
            cache: None,
        });

        let msaa_layers = if use_multiview { 2 } else { 1 };
        let msaa_dim = if use_multiview {
            wgpu::TextureViewDimension::D2Array
        } else {
            wgpu::TextureViewDimension::D2
        };
        let msaa_color_view = if sample_count > 1 {
            let msaa_color = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("forgeax.xr.tier3.msaa_color"),
                size: wgpu::Extent3d {
                    width: ctx.presentation.width,
                    height: ctx.presentation.height,
                    depth_or_array_layers: msaa_layers,
                },
                mip_level_count: 1,
                sample_count,
                dimension: wgpu::TextureDimension::D2,
                format: ctx.presentation.color_format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            });
            Some(msaa_color.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(msaa_dim),
                ..Default::default()
            }))
        } else {
            None
        };
        let msaa_depth = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("forgeax.xr.tier3.msaa_depth"),
            size: wgpu::Extent3d {
                width: ctx.presentation.width,
                height: ctx.presentation.height,
                depth_or_array_layers: msaa_layers,
            },
            mip_level_count: 1,
            sample_count,
            dimension: wgpu::TextureDimension::D2,
            format: depth_format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let msaa_depth_view = msaa_depth.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(msaa_dim),
            ..Default::default()
        });

        let (room_verts, center_verts) = build_calibration_room_vertices(0.0);
        let room_vb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("forgeax.xr.tier3.room_vb"),
            contents: as_bytes(&room_verts),
            usage: wgpu::BufferUsages::VERTEX,
        });
        let room_vert_count = room_verts.len() as u32;
        let center_vb = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("forgeax.xr.tier3.center_vb"),
            contents: as_bytes(&center_verts),
            usage: wgpu::BufferUsages::VERTEX,
        });
        let center_vert_count = center_verts.len() as u32;
        let dyn_vb = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("forgeax.xr.tier3.dyn_vb"),
            size: (MAX_DYNAMIC_VERTS * std::mem::size_of::<Vertex>()) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let make_slot = |label: &'static str, init_bytes: &[u8]| {
            let buf = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some(label),
                contents: init_bytes,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            });
            let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some(label),
                layout: &bgl,
                entries: &[wgpu::BindGroupEntry {
                    binding: 0,
                    resource: buf.as_entire_binding(),
                }],
            });
            (buf, bg)
        };
        let init_dual = DualUniforms {
            view_proj: mat4_identity(),
            model: mat4_identity(),
        };
        let init_mv = MultiviewUniforms {
            view_proj: [mat4_identity(), mat4_identity()],
            model: mat4_identity(),
        };

        self.gpu = Some(SmokeGpuResources {
            use_multiview,
            pipeline,
            msaa_color_view,
            msaa_depth_view,
            room_vb,
            room_vert_count,
            center_vb,
            center_vert_count,
            dyn_vb,
            mv_room: make_slot("forgeax.xr.tier3.mv_room", as_bytes(&[init_mv])),
            mv_center: make_slot("forgeax.xr.tier3.mv_center", as_bytes(&[init_mv])),
            eye_room_uniforms: [
                make_slot("forgeax.xr.tier3.u_room_eye0", as_bytes(&[init_dual])),
                make_slot("forgeax.xr.tier3.u_room_eye1", as_bytes(&[init_dual])),
            ],
            eye_center_uniforms: [
                make_slot("forgeax.xr.tier3.u_center_eye0", as_bytes(&[init_dual])),
                make_slot("forgeax.xr.tier3.u_center_eye1", as_bytes(&[init_dual])),
            ],
        });
        Ok(())
    }

    fn render_frame(&mut self, ctx: &mut OpenXrSceneFrameContext<'_>) -> OpenXrSceneFrameStats {
        debug_assert_eq!(
            u32::from_le_bytes(ctx.fxr1_packet[0..4].try_into().unwrap()),
            FXR1_MAGIC
        );
        let Some(gpu) = self.gpu.as_mut() else {
            return OpenXrSceneFrameStats::default();
        };

        let views = ctx.views;
        let inp = ctx.input;
        let dt = ctx.dt_sec;
        let t = ctx.elapsed_sec;

        if !self.room_calibrated_y {
            self.calibrated_eye_y = views[0].pose.position.y;
            let (rebuilt_room, _) = build_calibration_room_vertices(self.calibrated_eye_y);
            gpu.room_vb = ctx.device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("forgeax.xr.tier3.room_vb.cal"),
                contents: as_bytes(&rebuilt_room),
                usage: wgpu::BufferUsages::VERTEX,
            });
            self.cubes = make_grabbable_cubes(self.calibrated_eye_y);
            self.room_calibrated_y = true;
        }

        if let Some(audio) = ctx.audio_engine {
            let head_pos = [
                0.5 * (views[0].pose.position.x + views[1].pose.position.x),
                0.5 * (views[0].pose.position.y + views[1].pose.position.y),
                0.5 * (views[0].pose.position.z + views[1].pose.position.z),
            ];
            let q = views[0].pose.orientation;
            let beacon_pos = [
                (t * 0.7).cos() * 1.4,
                self.calibrated_eye_y,
                -2.25 + (t * 0.7).sin() * 1.1,
            ];
            if let Some(mut m) = audio.mixer.try_lock() {
                m.set_listener_pose(listener_pose_from_xr(head_pos, [q.x, q.y, q.z, q.w]));
                m.set_source_pos(1, beacon_pos);
            }
        }

        let table_top = self.calibrated_eye_y - 0.535;
        let floor_y = self.calibrated_eye_y - 1.35;
        let mut active_grabber: [Option<([f32; 3], bool)>; 2] = [None, None];
        for hand in 0..2 {
            if inp.hands[hand].active && inp.hands[hand].valid_joints > 5 {
                let pt = inp.hands[hand].pinch_point;
                for k in 0..3 {
                    let raw_v = (pt[k] - self.prev_hand_pos[hand][k]) / dt;
                    self.hand_vel[hand][k] = self.hand_vel[hand][k] * 0.6 + raw_v * 0.4;
                }
                self.prev_hand_pos[hand] = pt;
                active_grabber[hand] = Some((pt, inp.hands[hand].is_pinching));
            } else if inp.controllers[hand].active && inp.controllers[hand].pose_valid {
                let p = inp.controllers[hand].pose.position;
                let pt = [p.x, p.y, p.z];
                for k in 0..3 {
                    let raw_v = (pt[k] - self.prev_hand_pos[hand][k]) / dt;
                    self.hand_vel[hand][k] = self.hand_vel[hand][k] * 0.6 + raw_v * 0.4;
                }
                self.prev_hand_pos[hand] = pt;
                let grasping =
                    inp.controllers[hand].squeeze > 0.55 || inp.controllers[hand].trigger > 0.65;
                active_grabber[hand] = Some((pt, grasping));
            }
        }

        for cube in &mut self.cubes {
            if let Some(hand) = cube.held_by {
                if let Some((pt, true)) = active_grabber[hand] {
                    cube.pos = pt;
                    cube.vel = self.hand_vel[hand];
                } else {
                    cube.held_by = None;
                    if let Some(audio) = ctx.audio_engine {
                        if let Some(mut m) = audio.mixer.try_lock() {
                            trigger_spatial_voice(&mut m, 3, cube.pos);
                        }
                    }
                }
            } else {
                let mut grabbed = false;
                for (hand, maybe) in active_grabber.iter().enumerate() {
                    if let Some((pt, true)) = *maybe {
                        if dist3(pt, cube.pos) < cube.half_extent + 0.085 {
                            cube.held_by = Some(hand);
                            cube.pos = pt;
                            cube.vel = [0.0; 3];
                            self.grab_count += 1;
                            grabbed = true;
                            ctx.bridge.pulse_haptic(hand, 0.55, 25, 160.0);
                            if let Some(audio) = ctx.audio_engine {
                                if let Some(mut m) = audio.mixer.try_lock() {
                                    trigger_spatial_voice(&mut m, 2, pt);
                                }
                            }
                            break;
                        }
                    }
                }
                if !grabbed {
                    cube.vel[1] -= 9.81 * dt;
                    for k in 0..3 {
                        cube.pos[k] += cube.vel[k] * dt;
                    }
                    let over_table = cube.pos[0].abs() < 0.50
                        && (cube.pos[2] - (-0.58)).abs() < 0.22
                        && cube.pos[1] >= table_top - 0.05;
                    let ground = if over_table {
                        table_top + cube.half_extent
                    } else {
                        floor_y + cube.half_extent
                    };
                    if cube.pos[1] < ground {
                        cube.pos[1] = ground;
                        if cube.vel[1].abs() > 0.35 {
                            cube.vel[1] = -cube.vel[1] * 0.42;
                        } else {
                            cube.vel[1] = 0.0;
                        }
                        cube.vel[0] *= 0.85;
                        cube.vel[2] *= 0.85;
                    }
                    if cube.pos[1] < floor_y - 3.0 {
                        cube.pos = cube.home_pos;
                        cube.vel = [0.0; 3];
                    }
                }
            }
        }

        self.dyn_verts.clear();
        for cube in &self.cubes {
            let col = if cube.held_by.is_some() {
                [1.0, 0.96, 0.45]
            } else {
                cube.base_color
            };
            push_box(
                &mut self.dyn_verts,
                cube.pos[0],
                cube.pos[1],
                cube.pos[2],
                cube.half_extent,
                cube.half_extent,
                cube.half_extent,
                col,
            );
        }
        for hand in 0..2 {
            let hs = &inp.hands[hand];
            if !hs.active {
                continue;
            }
            let base_col = if hand == 0 {
                [0.18, 0.92, 0.58]
            } else {
                [0.24, 0.82, 0.98]
            };
            for (ji, j) in hs.joints.iter().enumerate() {
                if (j.location_flags & XR_SPACE_LOCATION_POSITION_VALID_BIT) == 0 {
                    continue;
                }
                let is_tip = ji == 5 || ji == 10;
                let r = j.radius.clamp(0.007, 0.018);
                let col = if is_tip && hs.is_pinching {
                    [1.0, 0.88, 0.16]
                } else if is_tip {
                    [0.98, 0.98, 1.0]
                } else {
                    base_col
                };
                push_box(
                    &mut self.dyn_verts,
                    j.pose.position.x,
                    j.pose.position.y,
                    j.pose.position.z,
                    r,
                    r,
                    r,
                    col,
                );
            }
        }
        for hand in 0..2 {
            let ctrl = &inp.controllers[hand];
            if !ctrl.active || !ctrl.pose_valid {
                continue;
            }
            let p = ctrl.pose.position;
            let fwd = quat_forward(ctrl.pose.orientation);
            let col = if ctrl.trigger > 0.5 || ctrl.squeeze > 0.5 {
                [1.0, 0.85, 0.22]
            } else if hand == 0 {
                [0.75, 0.45, 0.98]
            } else {
                [0.98, 0.42, 0.62]
            };
            push_box(&mut self.dyn_verts, p.x, p.y, p.z, 0.025, 0.025, 0.045, col);
            for step in 1..=8 {
                let d = step as f32 * 0.22;
                push_box(
                    &mut self.dyn_verts,
                    p.x + fwd[0] * d,
                    p.y + fwd[1] * d,
                    p.z + fwd[2] * d,
                    0.005,
                    0.005,
                    0.005,
                    col,
                );
            }
        }

        let dyn_vert_count = self.dyn_verts.len() as u32;
        if !self.dyn_verts.is_empty() {
            ctx.queue
                .write_buffer(&gpu.dyn_vb, 0, as_bytes(&self.dyn_verts));
        }

        let center_model = mat4_rotate_y_translate(t * 0.9, 0.0, self.calibrated_eye_y, -2.25);
        let vp0 = mat4_mul(
            asymmetric_reverse_z_proj(views[0].fov, 0.05, 100.0),
            view_matrix_from_pose(views[0].pose),
        );
        let vp1 = mat4_mul(
            asymmetric_reverse_z_proj(views[1].fov, 0.05, 100.0),
            view_matrix_from_pose(views[1].pose),
        );

        let mut encoder = ctx
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("forgeax.xr.tier3.encoder"),
            });

        let c_idx = ctx.color_image_index as usize;
        let clear_alpha = if ctx.passthrough_active { 0.0 } else { 1.0 };
        if gpu.use_multiview {
            ctx.queue.write_buffer(
                &gpu.mv_room.0,
                0,
                as_bytes(&[MultiviewUniforms {
                    view_proj: [vp0, vp1],
                    model: mat4_identity(),
                }]),
            );
            ctx.queue.write_buffer(
                &gpu.mv_center.0,
                0,
                as_bytes(&[MultiviewUniforms {
                    view_proj: [vp0, vp1],
                    model: center_model,
                }]),
            );
            let resolve_view = &ctx.presentation.color_images[c_idx].multiview_view;
            let (color_view, resolve_target, color_store) = match gpu.msaa_color_view.as_ref() {
                Some(msaa_v) => (msaa_v, Some(resolve_view), wgpu::StoreOp::Discard),
                None => (resolve_view, None, wgpu::StoreOp::Store),
            };
            let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("forgeax.xr.tier3.mv_msaa_pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: color_view,
                    depth_slice: None,
                    resolve_target,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: 0.02,
                            g: 0.045,
                            b: 0.095,
                            a: clear_alpha,
                        }),
                        store: color_store,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &gpu.msaa_depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.0),
                        store: wgpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: NonZeroU32::new(0b11),
            });
            rp.set_pipeline(&gpu.pipeline);
            rp.set_bind_group(0, &gpu.mv_room.1, &[]);
            rp.set_vertex_buffer(0, gpu.room_vb.slice(..));
            rp.draw(0..gpu.room_vert_count, 0..1);
            if dyn_vert_count > 0 {
                rp.set_vertex_buffer(0, gpu.dyn_vb.slice(..));
                rp.draw(0..dyn_vert_count, 0..1);
            }
            rp.set_bind_group(0, &gpu.mv_center.1, &[]);
            rp.set_vertex_buffer(0, gpu.center_vb.slice(..));
            rp.draw(0..gpu.center_vert_count, 0..1);
        } else {
            let vps = [vp0, vp1];
            for eye in 0..2 {
                ctx.queue.write_buffer(
                    &gpu.eye_room_uniforms[eye].0,
                    0,
                    as_bytes(&[DualUniforms {
                        view_proj: vps[eye],
                        model: mat4_identity(),
                    }]),
                );
                ctx.queue.write_buffer(
                    &gpu.eye_center_uniforms[eye].0,
                    0,
                    as_bytes(&[DualUniforms {
                        view_proj: vps[eye],
                        model: center_model,
                    }]),
                );
                let resolve_view = &ctx.presentation.color_images[c_idx].eye_views[eye];
                let (color_view, resolve_target, color_store) = match gpu.msaa_color_view.as_ref()
                {
                    Some(msaa_v) => (msaa_v, Some(resolve_view), wgpu::StoreOp::Discard),
                    None => (resolve_view, None, wgpu::StoreOp::Store),
                };
                let mut rp = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("forgeax.xr.tier3.eye_msaa_pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: color_view,
                        depth_slice: None,
                        resolve_target,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.02,
                                g: 0.045,
                                b: 0.095,
                                a: clear_alpha,
                            }),
                            store: color_store,
                        },
                    })],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                        view: &gpu.msaa_depth_view,
                        depth_ops: Some(wgpu::Operations {
                            load: wgpu::LoadOp::Clear(0.0),
                            store: wgpu::StoreOp::Discard,
                        }),
                        stencil_ops: None,
                    }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rp.set_pipeline(&gpu.pipeline);
                rp.set_bind_group(0, &gpu.eye_room_uniforms[eye].1, &[]);
                rp.set_vertex_buffer(0, gpu.room_vb.slice(..));
                rp.draw(0..gpu.room_vert_count, 0..1);
                if dyn_vert_count > 0 {
                    rp.set_vertex_buffer(0, gpu.dyn_vb.slice(..));
                    rp.draw(0..dyn_vert_count, 0..1);
                }
                rp.set_bind_group(0, &gpu.eye_center_uniforms[eye].1, &[]);
                rp.set_vertex_buffer(0, gpu.center_vb.slice(..));
                rp.draw(0..gpu.center_vert_count, 0..1);
            }
        }

        ctx.queue.submit(std::iter::once(encoder.finish()));
        OpenXrSceneFrameStats {
            grabs: self.grab_count,
            submit_depth: false,
        }
    }
}

fn spawn_openxr_host_thread(scene_mode: String) {
    thread::Builder::new()
        .name("forgeax-openxr-host".to_owned())
        .spawn(move || {
            let normalized = scene_mode.trim().to_ascii_lowercase();
            let initial_passthrough =
                normalized.ends_with("-mr") || normalized.contains("passthrough");
            let use_kernel = normalized.starts_with("kernel");
            let cfg = OpenXrHostConfig {
                app_name: "ForgeAX XR Lab Tier3",
                initial_passthrough,
                ..OpenXrHostConfig::default()
            };
            log_android(
                ANDROID_LOG_INFO,
                &format!(
                    "OpenXrAppHost starting scene_mode='{scene_mode}' (use_kernel={use_kernel}, passthrough={initial_passthrough})"
                ),
            );
            if use_kernel {
                run_openxr_app_host(
                    crate::xr_kernel_scene::RenderKernelXrScene::new(),
                    cfg,
                    &SMOKE_RUNNING,
                );
            } else {
                run_openxr_app_host(InteractiveSmokeScene::new(), cfg, &SMOKE_RUNNING);
            }
        })
        .expect("spawn forgeax-openxr-host thread");
}

#[no_mangle]
pub unsafe extern "C" fn Java_com_forgeax_nativehost_ForgeaxXrSmokeActivity_nativeStartOpenXrSmoke(
    env: *mut c_void,
    activity: *mut c_void,
) {
    if SMOKE_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    let vm = JAVA_VM_PTR.load(Ordering::Acquire) as *mut c_void;
    let global_activity = jni_new_global_ref(env, activity);
    forgeax_xr_set_android_context(vm, global_activity);
    forgeax_xr_set_lifecycle_resumed(1);
    log_android(
        ANDROID_LOG_INFO,
        &format!("nativeStartOpenXrSmoke: vm={vm:p}, activity_global={global_activity:p}"),
    );
    spawn_openxr_host_thread("smoke".to_owned());
}

#[no_mangle]
pub unsafe extern "C" fn Java_com_forgeax_nativehost_ForgeaxXrSmokeActivity_nativeStartOpenXrScene(
    env: *mut c_void,
    activity: *mut c_void,
    scene_mode_jstr: *mut c_void,
) {
    if SMOKE_RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    let vm = JAVA_VM_PTR.load(Ordering::Acquire) as *mut c_void;
    let global_activity = jni_new_global_ref(env, activity);
    let scene_mode = jni_read_utf_string(env, scene_mode_jstr).unwrap_or_else(|| "smoke".to_owned());
    forgeax_xr_set_android_context(vm, global_activity);
    forgeax_xr_set_lifecycle_resumed(1);
    log_android(
        ANDROID_LOG_INFO,
        &format!(
            "nativeStartOpenXrScene: scene='{scene_mode}', vm={vm:p}, activity_global={global_activity:p}"
        ),
    );
    spawn_openxr_host_thread(scene_mode);
}

#[no_mangle]
pub extern "C" fn Java_com_forgeax_nativehost_ForgeaxXrSmokeActivity_nativeOnXrLifecycle(
    _env: *mut c_void,
    _activity: *mut c_void,
    resumed: u8,
) {
    forgeax_xr_set_lifecycle_resumed(resumed);
}

#[no_mangle]
pub extern "C" fn Java_com_forgeax_nativehost_ForgeaxXrSmokeActivity_nativeStopOpenXrSmoke(
    _env: *mut c_void,
    _activity: *mut c_void,
) {
    SMOKE_RUNNING.store(false, Ordering::Release);
    forgeax_xr_clear_android_context();
}
