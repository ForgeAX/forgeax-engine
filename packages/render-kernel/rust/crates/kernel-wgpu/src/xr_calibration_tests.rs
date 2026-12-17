//! Tier 1 Real-GPU Phase 0 Visual & Optical Verification:
//! Khronos `HelloXR` + Asymmetric Optical Calibration Room rendered through
//! `WgpuKernelExecutor::execute_openxr_eye_streams` into a real 2-layer `D2Array`
//! OpenXR color + Reverse-Z `Depth32Float` swapchain.
//!
//! Run with `FORGEAX_XR_EXPORT_DIR=/path/to/dir` to export Side-by-Side (SBS),
//! Red-Cyan Anaglyph, and per-eye PNG artifacts outside the source checkout.

use crate::executor::WgpuKernelExecutor;
use crate::types::NativeBufferDesc;
use crate::xr_presentation::{FakeOpenXrDriver, OpenXrPresentationState};
use forgeax_render_kernel_core::planner::{
    PHYS_BEGIN_RENDER_PASS, PHYS_DEF_BINDING_SET, PHYS_DRAW_INDEXED, PHYS_END_RENDER_PASS,
    PHYS_SET_BIND_GROUP, PHYS_SET_IB, PHYS_SET_PSO, PHYS_SET_VB,
};
use forgeax_render_kernel_core::pso::{SURFACE_DEPTH_SWAPCHAIN_HANDLE, SURFACE_SWAPCHAIN_HANDLE};
use std::f32::consts::PI;

const EYE_WIDTH: u32 = 640;
const EYE_HEIGHT: u32 = 640;
const BINDING_KIND_UNIFORM_SLICE: u32 = 5;

/// Vertex layout: position (vec3), normal (vec3), linear color (vec3), pattern_id (f32).
#[repr(C)]
#[derive(Clone, Copy)]
struct CalibVertex {
    pos: [f32; 3],
    normal: [f32; 3],
    color: [f32; 3],
    pattern: f32,
}

/// Per-eye uniform block uploaded through `execute_openxr_eye_streams` uniform slice.
#[repr(C)]
#[derive(Clone, Copy)]
struct EyeUniforms {
    view_proj: [[f32; 4]; 4],
    eye_pos: [f32; 4],
}

/// Asymmetric OpenXR Reverse-Z projection matching `@forgeax/engine-render`
/// `asymmetricPerspectiveReverseZ()` bit-for-bit (column-major, right-handed `-Z` forward,
/// WebGPU depth NDC `[0, 1]` where near -> `1.0`, far -> `0.0`).
fn asymmetric_perspective_reverse_z(
    angle_left: f32,
    angle_right: f32,
    angle_up: f32,
    angle_down: f32,
    near: f32,
    far: f32,
) -> [[f32; 4]; 4] {
    let tan_l = angle_left.tan();
    let tan_r = angle_right.tan();
    let tan_u = angle_up.tan();
    let tan_d = angle_down.tan();
    let tan_w = tan_r - tan_l;
    let tan_h = tan_u - tan_d;
    let inv_range = 1.0 / (far - near);

    // Column-major 4x4 matrix (Reverse-Z: z=-near -> ndc_z=1.0, z=-far -> ndc_z=0.0)
    [
        [2.0 / tan_w, 0.0, 0.0, 0.0],
        [0.0, 2.0 / tan_h, 0.0, 0.0],
        [
            (tan_r + tan_l) / tan_w,
            (tan_u + tan_d) / tan_h,
            near * inv_range,
            -1.0,
        ],
        [0.0, 0.0, near * far * inv_range, 0.0],
    ]
}

fn mat4_mul(a: [[f32; 4]; 4], b: [[f32; 4]; 4]) -> [[f32; 4]; 4] {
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

fn translation_mat4(tx: f32, ty: f32, tz: f32) -> [[f32; 4]; 4] {
    [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [tx, ty, tz, 1.0],
    ]
}

fn vec3_sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn vec3_cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn vec3_norm(v: [f32; 3]) -> [f32; 3] {
    let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt().max(1e-6);
    [v[0] / l, v[1] / l, v[2] / l]
}

fn rot_euler_xyz(p: [f32; 3], rx: f32, ry: f32, rz: f32) -> [f32; 3] {
    let (sx, cx) = rx.sin_cos();
    let (sy, cy) = ry.sin_cos();
    let (sz, cz) = rz.sin_cos();
    let p1 = [p[0], p[1] * cx - p[2] * sx, p[1] * sx + p[2] * cx];
    let p2 = [p1[0] * cy + p1[2] * sy, p1[1], -p1[0] * sy + p1[2] * cy];
    [p2[0] * cz - p2[1] * sz, p2[0] * sz + p2[1] * cz, p2[2]]
}

struct MeshBuilder {
    vertices: Vec<CalibVertex>,
    indices: Vec<u32>,
}

impl MeshBuilder {
    fn new() -> Self {
        Self {
            vertices: Vec::new(),
            indices: Vec::new(),
        }
    }

    fn push_tri(&mut self, a: [f32; 3], b: [f32; 3], c: [f32; 3], color: [f32; 3], pattern: f32) {
        let n = vec3_norm(vec3_cross(vec3_sub(b, a), vec3_sub(c, a)));
        let base = self.vertices.len() as u32;
        for pos in [a, b, c] {
            self.vertices.push(CalibVertex {
                pos,
                normal: n,
                color,
                pattern,
            });
        }
        self.indices.extend_from_slice(&[base, base + 1, base + 2]);
    }

    fn push_quad(
        &mut self,
        a: [f32; 3],
        b: [f32; 3],
        c: [f32; 3],
        d: [f32; 3],
        color: [f32; 3],
        pattern: f32,
    ) {
        self.push_tri(a, b, c, color, pattern);
        self.push_tri(a, c, d, color, pattern);
    }

    fn push_rotated_helloxr_cube(&mut self, center: [f32; 3], half: f32, rot: [f32; 3]) {
        // Canonical Khronos HelloXR 6-face high-contrast colors
        let faces: [([[f32; 3]; 4], [f32; 3]); 6] = [
            // +Z (Front) - Vivid Khronos Orange
            (
                [
                    [-half, -half, half],
                    [half, -half, half],
                    [half, half, half],
                    [-half, half, half],
                ],
                [0.98, 0.34, 0.05],
            ),
            // -Z (Back) - Electric Violet
            (
                [
                    [half, -half, -half],
                    [-half, -half, -half],
                    [-half, half, -half],
                    [half, half, -half],
                ],
                [0.58, 0.25, 0.96],
            ),
            // +X (Right) - Vivid Cyan
            (
                [
                    [half, -half, half],
                    [half, -half, -half],
                    [half, half, -half],
                    [half, half, half],
                ],
                [0.10, 0.85, 0.95],
            ),
            // -X (Left) - Vivid Rose
            (
                [
                    [-half, -half, -half],
                    [-half, -half, half],
                    [-half, half, half],
                    [-half, half, -half],
                ],
                [0.95, 0.20, 0.45],
            ),
            // +Y (Top) - Bright White-Blue
            (
                [
                    [-half, half, half],
                    [half, half, half],
                    [half, half, -half],
                    [-half, half, -half],
                ],
                [0.92, 0.96, 1.00],
            ),
            // -Y (Bottom) - Lime
            (
                [
                    [-half, -half, -half],
                    [half, -half, -half],
                    [half, -half, half],
                    [-half, -half, half],
                ],
                [0.35, 0.92, 0.30],
            ),
        ];
        for (corners, col) in faces {
            let w: Vec<[f32; 3]> = corners
                .iter()
                .map(|&p| {
                    let r = rot_euler_xyz(p, rot[0], rot[1], rot[2]);
                    [center[0] + r[0], center[1] + r[1], center[2] + r[2]]
                })
                .collect();
            self.push_quad(w[0], w[1], w[2], w[3], col, 0.0);
        }
    }

    fn push_lathe(
        &mut self,
        center: [f32; 3],
        profile: &[(f32, f32)],
        segments: usize,
        color: [f32; 3],
        pattern: f32,
    ) {
        let base = self.vertices.len() as u32;
        let ring_stride = (segments + 1) as u32;
        for (pi, &(r, y)) in profile.iter().enumerate() {
            let (r_prev, y_prev) = if pi > 0 { profile[pi - 1] } else { (r, y) };
            let (r_next, y_next) = if pi + 1 < profile.len() {
                profile[pi + 1]
            } else {
                (r, y)
            };
            let dr = r_next - r_prev;
            let dy = y_next - y_prev;
            // Outward normal in (r, y) plane: (dy, -dr)
            let nr_len = (dy * dy + dr * dr).sqrt().max(1e-5);
            let nr = dy / nr_len;
            let ny = -dr / nr_len;

            for si in 0..=segments {
                let theta = (si as f32 / segments as f32) * 2.0 * PI;
                let (st, ct) = theta.sin_cos();
                let pos = [center[0] + r * ct, center[1] + y, center[2] + r * st];
                let normal = vec3_norm([nr * ct, ny, nr * st]);
                self.vertices.push(CalibVertex {
                    pos,
                    normal,
                    color,
                    pattern,
                });
            }
        }
        for pi in 0..profile.len().saturating_sub(1) {
            for si in 0..segments {
                let a = base + (pi as u32) * ring_stride + (si as u32);
                let b = a + 1;
                let c = a + ring_stride + 1;
                let d = a + ring_stride;
                // Winding for outward-facing counter-clockwise triangles
                self.indices.extend_from_slice(&[a, d, c, a, c, b]);
            }
        }
    }

    fn push_tube(
        &mut self,
        spine: &[(f32, f32, f32, f32)], // (x, y, z, radius)
        radial_segs: usize,
        color: [f32; 3],
        pattern: f32,
    ) {
        let base = self.vertices.len() as u32;
        let ring_stride = (radial_segs + 1) as u32;
        for (i, &(x, y, z, rad)) in spine.iter().enumerate() {
            let prev = if i > 0 { spine[i - 1] } else { spine[i] };
            let next = if i + 1 < spine.len() {
                spine[i + 1]
            } else {
                spine[i]
            };
            let tangent = vec3_norm([next.0 - prev.0, next.1 - prev.1, next.2 - prev.2]);
            let ref_axis = if tangent[2].abs() < 0.9 {
                [0.0, 0.0, 1.0]
            } else {
                [0.0, 1.0, 0.0]
            };
            let binormal = vec3_norm(vec3_cross(tangent, ref_axis));
            let normal_axis = vec3_norm(vec3_cross(binormal, tangent));
            for si in 0..=radial_segs {
                let theta = (si as f32 / radial_segs as f32) * 2.0 * PI;
                let (st, ct) = theta.sin_cos();
                let n = vec3_norm([
                    binormal[0] * ct + normal_axis[0] * st,
                    binormal[1] * ct + normal_axis[1] * st,
                    binormal[2] * ct + normal_axis[2] * st,
                ]);
                let pos = [x + n[0] * rad, y + n[1] * rad, z + n[2] * rad];
                self.vertices.push(CalibVertex {
                    pos,
                    normal: n,
                    color,
                    pattern,
                });
            }
        }
        for i in 0..spine.len().saturating_sub(1) {
            for si in 0..radial_segs {
                let a = base + (i as u32) * ring_stride + (si as u32);
                let b = a + 1;
                let c = a + ring_stride + 1;
                let d = a + ring_stride;
                self.indices.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
    }

    fn build_calibration_room() -> Self {
        let mut m = Self::new();
        let x0 = -2.2f32;
        let x1 = 2.2f32;
        let y0 = 0.0f32;
        let y1 = 2.8f32;
        let z_back = -3.6f32;
        let z_front = 1.0f32;

        // Pattern tags:
        // 0.0 = solid shaded
        // 1.0 = metric wall grid (0.5m)
        // 2.0 = floor metric checkerboard + optical axis rail
        // 3.0 = metallic specular (calibration teapot)
        // 4.0 = unlit high-contrast calibration glyph

        // Left wall (x = -2.2): Crimson Red (inward normal +X)
        m.push_quad(
            [x0, y0, z_front],
            [x0, y0, z_back],
            [x0, y1, z_back],
            [x0, y1, z_front],
            [0.86, 0.13, 0.15],
            1.0,
        );
        // Right wall (x = +2.2): Emerald Green (inward normal -X)
        m.push_quad(
            [x1, y0, z_back],
            [x1, y0, z_front],
            [x1, y1, z_front],
            [x1, y1, z_back],
            [0.10, 0.74, 0.22],
            1.0,
        );
        // Back wall (z = -3.6): Cool calibration slate (inward normal +Z)
        m.push_quad(
            [x0, y0, z_back],
            [x1, y0, z_back],
            [x1, y1, z_back],
            [x0, y1, z_back],
            [0.16, 0.19, 0.25],
            1.0,
        );
        // Floor (y = 0.0): Metric checkerboard (upward normal +Y)
        m.push_quad(
            [x0, y0, z_front],
            [x1, y0, z_front],
            [x1, y0, z_back],
            [x0, y0, z_back],
            [0.24, 0.27, 0.33],
            2.0,
        );
        // Ceiling (y = 2.8): Dark charcoal (downward normal -Y)
        m.push_quad(
            [x0, y1, z_back],
            [x1, y1, z_back],
            [x1, y1, z_front],
            [x0, y1, z_front],
            [0.10, 0.12, 0.16],
            1.0,
        );

        // Back wall asymmetric chirality targets (at z = -3.55, facing +Z)
        let z_glyph = z_back + 0.04;
        // 1) Top-Left Bright Yellow Triangle (verifies no X or Y flip)
        m.push_tri(
            [-1.78, 1.72, z_glyph],
            [-0.92, 1.72, z_glyph],
            [-1.35, 2.50, z_glyph],
            [0.98, 0.88, 0.10],
            4.0,
        );
        // 2) Bottom-Right Cyan Ring (16-sided annulus, verifies bottom-right chirality)
        let ring_cx = 1.28f32;
        let ring_cy = 0.72f32;
        let r_in = 0.24f32;
        let r_out = 0.42f32;
        let ring_segs = 20usize;
        for i in 0..ring_segs {
            let a0 = (i as f32 / ring_segs as f32) * 2.0 * PI;
            let a1 = ((i + 1) as f32 / ring_segs as f32) * 2.0 * PI;
            let p0 = [ring_cx + r_in * a0.cos(), ring_cy + r_in * a0.sin(), z_glyph];
            let p1 = [
                ring_cx + r_out * a0.cos(),
                ring_cy + r_out * a0.sin(),
                z_glyph,
            ];
            let p2 = [
                ring_cx + r_out * a1.cos(),
                ring_cy + r_out * a1.sin(),
                z_glyph,
            ];
            let p3 = [ring_cx + r_in * a1.cos(), ring_cy + r_in * a1.sin(), z_glyph];
            m.push_quad(p0, p1, p2, p3, [0.10, 0.90, 0.98], 4.0);
        }
        // 3) Upper-Center High-Frequency Vertical Black/White Grating (AA & optical sharpness)
        let bars = 24usize;
        let g_left = -0.68f32;
        let g_right = 0.68f32;
        let bar_w = (g_right - g_left) / bars as f32;
        for i in 0..bars {
            let bx0 = g_left + i as f32 * bar_w;
            let bx1 = bx0 + bar_w;
            let col = if i % 2 == 0 {
                [0.96, 0.97, 0.99]
            } else {
                [0.04, 0.05, 0.07]
            };
            m.push_quad(
                [bx0, 1.98, z_glyph],
                [bx1, 1.98, z_glyph],
                [bx1, 2.48, z_glyph],
                [bx0, 2.48, z_glyph],
                col,
                4.0,
            );
        }

        // Central Pedestal (octagonal column at x=0, z=-1.85, y=0..0.82)
        let ped_profile = [
            (0.42, 0.00),
            (0.42, 0.08),
            (0.32, 0.12),
            (0.28, 0.72),
            (0.38, 0.78),
            (0.38, 0.82),
            (0.00, 0.82),
        ];
        m.push_lathe([0.0, 0.0, -1.85], &ped_profile, 16, [0.36, 0.40, 0.48], 0.0);

        // Sculpted Procedural Utah-style Calibration Teapot on Pedestal (y=0.82..1.46, z=-1.85)
        // Spout points +X (right), handle points -X (left) for instant horizontal chirality check.
        let tp_center = [0.0, 0.82, -1.85];
        let teapot_color = [0.92, 0.66, 0.22];
        let body_profile = [
            (0.00, 0.00),
            (0.16, 0.00),
            (0.20, 0.04),
            (0.27, 0.14),
            (0.28, 0.24),
            (0.24, 0.34),
            (0.18, 0.41),
            (0.20, 0.43),
            (0.17, 0.44),
            (0.14, 0.49),
            (0.07, 0.52),
            (0.03, 0.54),
            (0.05, 0.57),
            (0.03, 0.60),
            (0.00, 0.61),
        ];
        m.push_lathe(tp_center, &body_profile, 32, teapot_color, 3.0);

        // Teapot spout (+X)
        let spout_spine = [
            (tp_center[0] + 0.22, tp_center[1] + 0.14, tp_center[2], 0.055),
            (tp_center[0] + 0.32, tp_center[1] + 0.20, tp_center[2], 0.044),
            (tp_center[0] + 0.39, tp_center[1] + 0.31, tp_center[2], 0.034),
            (tp_center[0] + 0.44, tp_center[1] + 0.41, tp_center[2], 0.026),
            (tp_center[0] + 0.47, tp_center[1] + 0.44, tp_center[2], 0.022),
        ];
        m.push_tube(&spout_spine, 14, teapot_color, 3.0);

        // Teapot C-handle (-X)
        let handle_spine = [
            (tp_center[0] - 0.19, tp_center[1] + 0.37, tp_center[2], 0.026),
            (tp_center[0] - 0.33, tp_center[1] + 0.38, tp_center[2], 0.026),
            (tp_center[0] - 0.40, tp_center[1] + 0.29, tp_center[2], 0.026),
            (tp_center[0] - 0.37, tp_center[1] + 0.17, tp_center[2], 0.026),
            (tp_center[0] - 0.24, tp_center[1] + 0.11, tp_center[2], 0.026),
        ];
        m.push_tube(&handle_spine, 12, teapot_color, 3.0);

        // Khronos HelloXR Reference Cubes at two distinct depths for measurable stereo disparity:
        // Near cube at z = -1.10 (large parallax)
        m.push_rotated_helloxr_cube([-0.64, 1.18, -1.10], 0.15, [0.42, 0.58, 0.15]);
        // Far cube at z = -2.55 (smaller parallax)
        m.push_rotated_helloxr_cube([0.78, 1.46, -2.55], 0.19, [0.35, -0.65, 0.22]);

        m
    }
}

const CALIBRATION_WGSL: &str = r#"
struct EyeUniforms {
    view_proj: mat4x4<f32>,
    eye_pos: vec4<f32>,
};

@group(0) @binding(0)
var<uniform> eye: EyeUniforms;

struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
    @location(3) pattern: f32,
};

struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) world_pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
    @location(3) pattern: f32,
};

@vertex
fn vs_main(v: VsIn) -> VsOut {
    var o: VsOut;
    o.clip_pos = eye.view_proj * vec4<f32>(v.pos, 1.0);
    o.world_pos = v.pos;
    o.normal = v.normal;
    o.color = v.color;
    o.pattern = v.pattern;
    return o;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    if (in.pattern > 3.5) {
        // High-contrast unlit calibration glyphs (triangle, ring, grating)
        return vec4<f32>(in.color, 1.0);
    }

    let n = normalize(in.normal);
    let light_dir = normalize(vec3<f32>(0.42, 0.82, 0.45));
    let view_dir = normalize(eye.eye_pos.xyz - in.world_pos);
    let half_vec = normalize(light_dir + view_dir);

    var albedo = in.color;
    if (in.pattern > 0.5 && in.pattern < 1.5) {
        // 0.5m metric grid lines on walls/ceiling
        let gx = abs(fract(in.world_pos.x * 2.0 + 0.5) - 0.5);
        let gy = abs(fract(in.world_pos.y * 2.0 + 0.5) - 0.5);
        let gz = abs(fract(in.world_pos.z * 2.0 + 0.5) - 0.5);
        let on_x = step(0.475, max(gy, gz)) * step(0.5, abs(n.x));
        let on_y = step(0.475, max(gx, gz)) * step(0.5, abs(n.y));
        let on_z = step(0.475, max(gx, gy)) * step(0.5, abs(n.z));
        let line = clamp(on_x + on_y + on_z, 0.0, 1.0);
        albedo = mix(albedo, albedo * 0.35, line);
    } else if (in.pattern > 1.5 && in.pattern < 2.5) {
        // Floor metric checkerboard + center optical axis rail
        let cx = floor(in.world_pos.x * 2.0);
        let cz = floor(in.world_pos.z * 2.0);
        let chk = (cx + cz) - 2.0 * floor((cx + cz) * 0.5);
        albedo = mix(vec3<f32>(0.15, 0.17, 0.22), vec3<f32>(0.29, 0.33, 0.40), chk);
        if (abs(in.world_pos.x) < 0.03) {
            albedo = vec3<f32>(0.20, 0.72, 0.95);
        }
    }

    let ndl = max(dot(n, light_dir), 0.0);
    let hemi = 0.28 + 0.20 * (n.y * 0.5 + 0.5);
    var lit = albedo * (hemi + 0.78 * ndl);

    if (in.pattern > 2.5 && in.pattern < 3.5) {
        // Metallic specular sheen on calibration teapot
        let spec = pow(max(dot(n, half_vec), 0.0), 48.0);
        let fresnel = pow(1.0 - max(dot(n, view_dir), 0.0), 3.0);
        lit = lit + vec3<f32>(1.0, 0.92, 0.75) * (0.65 * spec + 0.18 * fresnel);
    } else {
        let spec = pow(max(dot(n, half_vec), 0.0), 20.0);
        lit = lit + vec3<f32>(0.18) * spec;
    }

    // Subtle distance fog toward room tone for depth readability
    let dist = length(eye.eye_pos.xyz - in.world_pos);
    let fog = clamp((dist - 2.0) / 8.0, 0.0, 0.22);
    lit = mix(lit, vec3<f32>(0.10, 0.12, 0.16), fog);

    // Simple sRGB gamma encode (color target is Rgba8Unorm)
    let gamma = pow(clamp(lit, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(1.0 / 2.2));
    return vec4<f32>(gamma, 1.0);
}
"#;

fn as_bytes<T>(slice: &[T]) -> &[u8] {
    unsafe {
        std::slice::from_raw_parts(
            slice.as_ptr() as *const u8,
            std::mem::size_of_val(slice),
        )
    }
}

fn build_eye_phys_stream(
    vb_id: u32,
    ib_id: u32,
    index_count: u32,
    pso_slot: u32,
    uniform_bytes: u32,
) -> Vec<u32> {
    let mut cmds = Vec::new();
    // 1) Define binding set 1 -> @binding(0) = uniform slice [0..uniform_bytes]
    let set_id = 1u32;
    let def_len = 3u32 + 3u32;
    cmds.push((def_len << 16) | u32::from(PHYS_DEF_BINDING_SET));
    cmds.push(set_id);
    cmds.push(1); // 1 binding entry
    cmds.push((BINDING_KIND_UNIFORM_SLICE << 16) | 0); // slot 0, kind = uniform slice
    cmds.push(0); // byte offset in frame uniform buffer
    cmds.push(uniform_bytes); // byte size

    // 2) Begin render pass: 1 color attachment (SURFACE_SWAPCHAIN_HANDLE) + 1 Reverse-Z depth attachment (SURFACE_DEPTH_SWAPCHAIN_HANDLE)
    // Header (3) + color (8) + depth (4) = 15 words
    let pass_len = 3u32 + 8u32 + 4u32;
    cmds.push((pass_len << 16) | u32::from(PHYS_BEGIN_RENDER_PASS));
    cmds.push(0); // pass_id
    cmds.push(1 | (1 << 8)); // 1 color attachment, has_depth = 1
    // Color attachment 0: OpenXR color swapchain eye view, Clear dark navy, Store
    cmds.push(SURFACE_SWAPCHAIN_HANDLE);
    cmds.push(0); // no resolve
    cmds.push(0); // mip 0, layer 0
    cmds.push(0); // LoadOp::Clear (0), StoreOp::Store (0)
    cmds.push(0.04f32.to_bits());
    cmds.push(0.05f32.to_bits());
    cmds.push(0.08f32.to_bits());
    cmds.push(1.0f32.to_bits());
    // Depth attachment: OpenXR depth swapchain eye view, Reverse-Z Clear 0.0, Store
    cmds.push(SURFACE_DEPTH_SWAPCHAIN_HANDLE);
    cmds.push(0); // mip 0, layer 0
    cmds.push(0); // LoadOp::Clear (0), StoreOp::Store (0), read_only = 0
    cmds.push(0.0f32.to_bits()); // Reverse-Z far clear value = 0.0

    // 3) Set PSO (slot = pso_slot)
    cmds.push((6u32 << 16) | u32::from(PHYS_SET_PSO));
    cmds.extend_from_slice(&[0, 0, 0, 0, pso_slot]);

    // 4) Set BindGroup 0 = set_id
    cmds.push((4u32 << 16) | u32::from(PHYS_SET_BIND_GROUP));
    cmds.push(0); // group slot 0
    cmds.push(set_id);
    cmds.push(0); // 0 dynamic offsets

    // 5) Set Vertex Buffer (raw_slot with high bit = buffer table)
    cmds.push((4u32 << 16) | u32::from(PHYS_SET_VB));
    cmds.push(0x8000_0000); // buffer slot 0
    cmds.push(vb_id);
    cmds.push(0);

    // 6) Set Index Buffer (Uint32)
    cmds.push((4u32 << 16) | u32::from(PHYS_SET_IB));
    cmds.push(ib_id);
    cmds.push(1); // is_u32 = true
    cmds.push(0);

    // 7) Draw Indexed
    cmds.push((6u32 << 16) | u32::from(PHYS_DRAW_INDEXED));
    cmds.push(index_count);
    cmds.push(1); // 1 instance
    cmds.push(0); // first_index
    cmds.push(0); // base_vertex
    cmds.push(0); // first_instance

    // 8) End Render Pass
    cmds.push((1u32 << 16) | u32::from(PHYS_END_RENDER_PASS));
    cmds
}

/// Minimal dependency-free RGBA8 PNG writer (stored deflate blocks, valid RFC 1950/2083).
fn write_rgba_png(path: &std::path::Path, width: u32, height: u32, rgba: &[u8]) {
    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &b in data {
            crc ^= u32::from(b);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }
    fn adler32(data: &[u8]) -> u32 {
        let mut s1 = 1u32;
        let mut s2 = 0u32;
        for &b in data {
            s1 = (s1 + u32::from(b)) % 65521;
            s2 = (s2 + s1) % 65521;
        }
        (s2 << 16) | s1
    }
    fn push_chunk(out: &mut Vec<u8>, tag: &[u8; 4], payload: &[u8]) {
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        let start = out.len();
        out.extend_from_slice(tag);
        out.extend_from_slice(payload);
        let crc = crc32(&out[start..]);
        out.extend_from_slice(&crc.to_be_bytes());
    }

    let mut raw = Vec::with_capacity((width as usize * 4 + 1) * height as usize);
    let row_bytes = width as usize * 4;
    for y in 0..height as usize {
        raw.push(0); // Filter type 0 (None)
        raw.extend_from_slice(&rgba[y * row_bytes..(y + 1) * row_bytes]);
    }

    // Wrap raw scanlines in uncompressed zlib stream (CMF=0x78, FLG=0x01)
    let mut zlib = Vec::with_capacity(raw.len() + (raw.len() / 65535 + 1) * 5 + 6);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0usize;
    while offset < raw.len() {
        let chunk_len = (raw.len() - offset).min(65535);
        let is_last = offset + chunk_len == raw.len();
        zlib.push(if is_last { 1 } else { 0 });
        let len16 = chunk_len as u16;
        zlib.extend_from_slice(&len16.to_le_bytes());
        zlib.extend_from_slice(&(!len16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + chunk_len]);
        offset += chunk_len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::new();
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA
    push_chunk(&mut png, b"IHDR", &ihdr);
    push_chunk(&mut png, b"IDAT", &zlib);
    push_chunk(&mut png, b"IEND", &[]);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(path, png).expect("write PNG artifact");
}

fn compose_sbs_rgba(width: u32, height: u32, left: &[u8], right: &[u8]) -> Vec<u8> {
    let sbs_w = width * 2;
    let mut out = vec![0u8; (sbs_w * height * 4) as usize];
    for y in 0..height as usize {
        let l_src = y * width as usize * 4;
        let d_row = y * sbs_w as usize * 4;
        out[d_row..d_row + width as usize * 4]
            .copy_from_slice(&left[l_src..l_src + width as usize * 4]);
        out[d_row + width as usize * 4..d_row + sbs_w as usize * 4]
            .copy_from_slice(&right[l_src..l_src + width as usize * 4]);
    }
    out
}

fn compose_anaglyph_aligned_rgba(
    width: u32,
    height: u32,
    left: &[u8],
    right: &[u8],
    shift_px: i32,
) -> Vec<u8> {
    let mut out = vec![255u8; left.len()];
    let w = width as i32;
    for y in 0..height as i32 {
        for x in 0..w {
            let lx = (x + shift_px).clamp(0, w - 1) as u32;
            let rx = (x - shift_px).clamp(0, w - 1) as u32;
            let li = ((y as u32 * width + lx) * 4) as usize;
            let ri = ((y as u32 * width + rx) * 4) as usize;
            let oi = ((y as u32 * width + x as u32) * 4) as usize;
            // Red channel from Left Eye, Green+Blue channels from Right Eye
            out[oi] = left[li];
            out[oi + 1] = right[ri + 1];
            out[oi + 2] = right[ri + 2];
            out[oi + 3] = 255;
        }
    }
    out
}

fn region_avg_rgb(rgba: &[u8], width: u32, x0: u32, y0: u32, x1: u32, y1: u32) -> [f32; 3] {
    let mut sum = [0.0f64; 3];
    let mut count = 0.0f64;
    for y in y0..y1 {
        for x in x0..x1 {
            let idx = ((y * width + x) * 4) as usize;
            sum[0] += f64::from(rgba[idx]);
            sum[1] += f64::from(rgba[idx + 1]);
            sum[2] += f64::from(rgba[idx + 2]);
            count += 1.0;
        }
    }
    [
        (sum[0] / count) as f32,
        (sum[1] / count) as f32,
        (sum[2] / count) as f32,
    ]
}

fn find_color_centroid_x(
    rgba: &[u8],
    width: u32,
    x0: u32,
    y0: u32,
    x1: u32,
    y1: u32,
    pred: impl Fn(u8, u8, u8) -> bool,
) -> Option<(f32, usize)> {
    let mut sum_x = 0.0f64;
    let mut count = 0usize;
    for y in y0..y1 {
        for x in x0..x1 {
            let idx = ((y * width + x) * 4) as usize;
            if pred(rgba[idx], rgba[idx + 1], rgba[idx + 2]) {
                sum_x += f64::from(x);
                count += 1;
            }
        }
    }
    if count == 0 {
        None
    } else {
        Some(((sum_x / count as f64) as f32, count))
    }
}

#[test]
fn tier1_openxr_asymmetric_optical_calibration_room_gpu_stereo_and_disparity() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        eprintln!("SKIP: no GPU adapter available in test environment");
        return;
    };

    // 1) Attach Tier 1 simulated OpenXR 2-layer D2Array color + Reverse-Z Depth32Float swapchains
    let driver = FakeOpenXrDriver::new(2, true);
    let pres = OpenXrPresentationState::new_simulated(
        &exec.device,
        EYE_WIDTH,
        EYE_HEIGHT,
        wgpu::TextureFormat::Rgba8Unorm,
        Some(wgpu::TextureFormat::Depth32Float),
        2,
        driver,
    );
    exec.attach_openxr_presentation(pres);

    // 2) Build Calibration Room + HelloXR Cubes + Utah-style Teapot geometry
    let mesh = MeshBuilder::build_calibration_room();
    const VB_ID: u32 = 101;
    const IB_ID: u32 = 102;
    const PSO_SLOT: u32 = 1;

    exec.create_buffer(
        VB_ID,
        &NativeBufferDesc {
            size: std::mem::size_of_val(mesh.vertices.as_slice()) as u32,
            usage: (wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST).bits(),
            label: Some("xr.calib.vb".to_owned()),
        },
        Some(as_bytes(&mesh.vertices)),
    );
    exec.create_buffer(
        IB_ID,
        &NativeBufferDesc {
            size: std::mem::size_of_val(mesh.indices.as_slice()) as u32,
            usage: (wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST).bits(),
            label: Some("xr.calib.ib".to_owned()),
        },
        Some(as_bytes(&mesh.indices)),
    );

    // 3) Create Reverse-Z RenderPipeline (`CompareFunction::Greater`, `Depth32Float`, `Rgba8Unorm`)
    let shader = exec
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("xr.calibration.wgsl"),
            source: wgpu::ShaderSource::Wgsl(CALIBRATION_WGSL.into()),
        });
    let bgl = exec
        .device
        .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("xr.calibration.bgl"),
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
    let layout = exec
        .device
        .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("xr.calibration.layout"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
    let pipeline = exec
        .device
        .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("xr.calibration.pso"),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<CalibVertex>() as u64,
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
                        wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32,
                            offset: 36,
                            shader_location: 3,
                        },
                    ],
                })],
            },
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                cull_mode: None,
                front_face: wgpu::FrontFace::Ccw,
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format: wgpu::TextureFormat::Depth32Float,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::Greater), // Reverse-Z!
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
    exec.register_pipeline(PSO_SLOT, pipeline);

    // 4) Compute per-eye asymmetric Reverse-Z projection * view matrices (IPD = 64mm)
    let deg = PI / 180.0;
    let left_pos = [-0.032f32, 1.26, 0.35];
    let right_pos = [0.032f32, 1.26, 0.35];
    // Asymmetric canted OpenXR FOV: temporal 45 deg, nasal 39 deg, up 42 deg, down -44 deg
    let left_proj = asymmetric_perspective_reverse_z(
        -45.0 * deg,
        39.0 * deg,
        42.0 * deg,
        -44.0 * deg,
        0.05,
        50.0,
    );
    let right_proj = asymmetric_perspective_reverse_z(
        -39.0 * deg,
        45.0 * deg,
        42.0 * deg,
        -44.0 * deg,
        0.05,
        50.0,
    );
    let left_view = translation_mat4(-left_pos[0], -left_pos[1], -left_pos[2]);
    let right_view = translation_mat4(-right_pos[0], -right_pos[1], -right_pos[2]);

    let left_ubo = EyeUniforms {
        view_proj: mat4_mul(left_proj, left_view),
        eye_pos: [left_pos[0], left_pos[1], left_pos[2], 1.0],
    };
    let right_ubo = EyeUniforms {
        view_proj: mat4_mul(right_proj, right_view),
        eye_pos: [right_pos[0], right_pos[1], right_pos[2], 1.0],
    };

    let phys_stream = build_eye_phys_stream(
        VB_ID,
        IB_ID,
        mesh.indices.len() as u32,
        PSO_SLOT,
        std::mem::size_of::<EyeUniforms>() as u32,
    );

    // 5) Execute real OpenXR stereo frame on GPU
    let waited = exec.wait_openxr_frame().expect("wait_openxr_frame");
    assert!(waited.should_render);
    let executed = exec
        .execute_openxr_eye_streams(
            waited.frame_token,
            waited.predicted_display_time_ns,
            true,
            (&phys_stream, as_bytes(std::slice::from_ref(&left_ubo))),
            (&phys_stream, as_bytes(std::slice::from_ref(&right_ubo))),
        )
        .expect("execute_openxr_eye_streams");

    assert!(executed.rendered);
    assert_eq!(executed.left_draws, 1);
    assert_eq!(executed.right_draws, 1);
    let img_idx = executed.color_image_index.expect("color swapchain index");

    // 6) Read back both eye layers from the 2-layer D2Array swapchain
    let left_rgba = exec
        .readback_openxr_eye_rgba(img_idx, 0)
        .expect("readback left eye");
    let right_rgba = exec
        .readback_openxr_eye_rgba(img_idx, 1)
        .expect("readback right eye");

    // Optional PNG export when FORGEAX_XR_EXPORT_DIR is set (outside source tree)
    // Principal-point X offset in pixels for left eye (+offset) vs right eye (-offset)
    let pp_shift_px = (((39.0 * deg).tan() + (-45.0 * deg).tan())
        / ((39.0 * deg).tan() - (-45.0 * deg).tan())
        * -0.5
        * EYE_WIDTH as f32)
        .round() as i32;
    if let Ok(export_dir) = std::env::var("FORGEAX_XR_EXPORT_DIR") {
        if !export_dir.trim().is_empty() {
            let dir = std::path::PathBuf::from(export_dir);
            let sbs = compose_sbs_rgba(EYE_WIDTH, EYE_HEIGHT, &left_rgba, &right_rgba);
            let anaglyph = compose_anaglyph_aligned_rgba(
                EYE_WIDTH,
                EYE_HEIGHT,
                &left_rgba,
                &right_rgba,
                pp_shift_px,
            );
            write_rgba_png(
                &dir.join("tier1-calibration-sbs.png"),
                EYE_WIDTH * 2,
                EYE_HEIGHT,
                &sbs,
            );
            write_rgba_png(
                &dir.join("tier1-calibration-anaglyph.png"),
                EYE_WIDTH,
                EYE_HEIGHT,
                &anaglyph,
            );
            write_rgba_png(
                &dir.join("tier1-calibration-left.png"),
                EYE_WIDTH,
                EYE_HEIGHT,
                &left_rgba,
            );
            write_rgba_png(
                &dir.join("tier1-calibration-right.png"),
                EYE_WIDTH,
                EYE_HEIGHT,
                &right_rgba,
            );
        }
    }

    // 7) Optical & Stereo Polarity Invariants:
    // 7a) Left wall strip is red-dominant in both eyes; right wall strip is green-dominant in both eyes.
    let l_left_wall = region_avg_rgb(&left_rgba, EYE_WIDTH, 10, 220, 60, 420);
    let l_right_wall = region_avg_rgb(&left_rgba, EYE_WIDTH, 580, 220, 630, 420);
    let r_left_wall = region_avg_rgb(&right_rgba, EYE_WIDTH, 10, 220, 60, 420);
    let r_right_wall = region_avg_rgb(&right_rgba, EYE_WIDTH, 580, 220, 630, 420);

    assert!(
        l_left_wall[0] > l_left_wall[1] + 60.0 && r_left_wall[0] > r_left_wall[1] + 60.0,
        "Left wall must be crimson-red in both eyes: left={l_left_wall:?}, right={r_left_wall:?}"
    );
    assert!(
        l_right_wall[1] > l_right_wall[0] + 50.0 && r_right_wall[1] > r_right_wall[0] + 50.0,
        "Right wall must be emerald-green in both eyes: left={l_right_wall:?}, right={r_right_wall:?}"
    );

    // 7b) Top-left yellow triangle exists ONLY in top-left quadrant (verifies no Y-flip or X-flip!)
    let is_yellow = |r: u8, g: u8, b: u8| r > 220 && g > 195 && b < 80;
    let tl_yellow_l = find_color_centroid_x(&left_rgba, EYE_WIDTH, 80, 60, 320, 280, is_yellow);
    let tl_yellow_r = find_color_centroid_x(&right_rgba, EYE_WIDTH, 80, 60, 320, 280, is_yellow);
    let bl_yellow = find_color_centroid_x(&left_rgba, EYE_WIDTH, 80, 400, 320, 580, is_yellow);
    let (back_lx, back_lcnt) =
        tl_yellow_l.expect("Expected bright yellow triangle in top-left quadrant (left eye)");
    let (back_rx, back_rcnt) =
        tl_yellow_r.expect("Expected bright yellow triangle in top-left quadrant (right eye)");
    assert!(back_lcnt > 400 && back_rcnt > 400);
    assert!(
        bl_yellow.is_none_or(|(_, cnt)| cnt < 50),
        "Yellow triangle must NOT appear in bottom-left quadrant (Y-flip check), got {bl_yellow:?}"
    );

    // 7c) Bottom-right cyan ring exists ONLY in right half (verifies horizontal chirality)
    let is_cyan_ring = |r: u8, g: u8, b: u8| r < 90 && g > 200 && b > 220;
    let br_cyan = find_color_centroid_x(&left_rgba, EYE_WIDTH, 360, 280, 580, 480, is_cyan_ring);
    assert!(
        br_cyan.is_some_and(|(_, cnt)| cnt > 400),
        "Expected cyan ring in bottom-right region, got {br_cyan:?}"
    );

    // 7d) Depth-ordered Stereo Parallax Verification:
    // Near HelloXR cube (z=-1.10) vs Back-wall Yellow Triangle (z=-3.56).
    // After compensating for the asymmetric frustum principal-point shift (2 * pp_shift_px),
    // every object in front of infinity has positive crossed disparity (x_left_aligned > x_right_aligned),
    // and the closer HelloXR cube MUST have strictly larger disparity than the back wall!
    let is_near_cube_orange = |r: u8, g: u8, b: u8| r > 170 && g > 70 && g < 165 && b < 75;
    let (near_lx, near_lcnt) = find_color_centroid_x(
        &left_rgba,
        EYE_WIDTH,
        100,
        240,
        300,
        440,
        is_near_cube_orange,
    )
    .expect("Near HelloXR cube must be visible in left eye");
    let (near_rx, near_rcnt) = find_color_centroid_x(
        &right_rgba,
        EYE_WIDTH,
        40,
        240,
        280,
        440,
        is_near_cube_orange,
    )
    .expect("Near HelloXR cube must be visible in right eye");
    assert!(near_lcnt > 400 && near_rcnt > 400);

    let pp_total = 2.0 * pp_shift_px as f32;
    let near_disp = (near_lx - near_rx) - pp_total;
    let back_disp = (back_lx - back_rx) - pp_total;
    assert!(
        near_disp > back_disp + 4.0 && back_disp > 1.0,
        "Expected physically ordered positive crossed stereo disparity (near > back > 0): near_disp={near_disp:.2}px, back_disp={back_disp:.2}px (pp_total={pp_total:.1}px)"
    );

    // 7e) Ensure Left and Right eye buffers are genuinely distinct (zero accidental duplicate eye)
    let diff_pixels = left_rgba
        .chunks_exact(4)
        .zip(right_rgba.chunks_exact(4))
        .filter(|(a, b)| {
            (i32::from(a[0]) - i32::from(b[0])).abs() > 8
                || (i32::from(a[1]) - i32::from(b[1])).abs() > 8
                || (i32::from(a[2]) - i32::from(b[2])).abs() > 8
        })
        .count();
    assert!(
        diff_pixels > 50_000,
        "Stereo eye pair must exhibit substantial stereo parallax across the scene (diff_pixels={diff_pixels})"
    );

    exec.detach_openxr_presentation();
}

fn look_at_rh(eye: [f32; 3], target: [f32; 3], up: [f32; 3]) -> [[f32; 4]; 4] {
    let f = vec3_norm(vec3_sub(target, eye));
    let s = vec3_norm(vec3_cross(f, up));
    let u = vec3_cross(s, f);
    let dot = |a: [f32; 3], b: [f32; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    [
        [s[0], u[0], -f[0], 0.0],
        [s[1], u[1], -f[1], 0.0],
        [s[2], u[2], -f[2], 0.0],
        [-dot(s, eye), -dot(u, eye), dot(f, eye), 1.0],
    ]
}

impl MeshBuilder {
    fn push_box(&mut self, center: [f32; 3], half: [f32; 3], color: [f32; 3], pattern: f32) {
        let [cx, cy, cz] = center;
        let [hx, hy, hz] = half;
        // +Y top
        self.push_quad(
            [cx - hx, cy + hy, cz + hz],
            [cx + hx, cy + hy, cz + hz],
            [cx + hx, cy + hy, cz - hz],
            [cx - hx, cy + hy, cz - hz],
            color,
            pattern,
        );
        // -Y bottom
        self.push_quad(
            [cx - hx, cy - hy, cz - hz],
            [cx + hx, cy - hy, cz - hz],
            [cx + hx, cy - hy, cz + hz],
            [cx - hx, cy - hy, cz + hz],
            color,
            pattern,
        );
        // +Z front
        self.push_quad(
            [cx - hx, cy - hy, cz + hz],
            [cx + hx, cy - hy, cz + hz],
            [cx + hx, cy + hy, cz + hz],
            [cx - hx, cy + hy, cz + hz],
            color,
            pattern,
        );
        // -Z back
        self.push_quad(
            [cx + hx, cy - hy, cz - hz],
            [cx - hx, cy - hy, cz - hz],
            [cx - hx, cy + hy, cz - hz],
            [cx + hx, cy + hy, cz - hz],
            color,
            pattern,
        );
        // -X left
        self.push_quad(
            [cx - hx, cy - hy, cz - hz],
            [cx - hx, cy - hy, cz + hz],
            [cx - hx, cy + hy, cz + hz],
            [cx - hx, cy + hy, cz - hz],
            color,
            pattern,
        );
        // +X right
        self.push_quad(
            [cx + hx, cy - hy, cz + hz],
            [cx + hx, cy - hy, cz - hz],
            [cx + hx, cy + hy, cz - hz],
            [cx + hx, cy + hy, cz + hz],
            color,
            pattern,
        );
    }

    /// Builds the UNC Virtual Pit (10m illuminated pit shaft + 0.30m x 3.2m wooden plank
    /// + falling red dynamic sphere + depth marker bands every 2m).
    fn build_virtual_pit_scene() -> Self {
        let mut m = Self::new();
        let px0 = -2.4f32;
        let px1 = 2.4f32;
        let pz_near = 0.6f32;
        let pz_far = -4.6f32;
        let y_top = 0.0f32;
        let y_bot = -10.0f32;

        // 1) 10m Pit Shaft Walls (metric grid lines every 0.5m)
        // Left pit wall (-X)
        m.push_quad(
            [px0, y_bot, pz_near],
            [px0, y_bot, pz_far],
            [px0, y_top + 2.5, pz_far],
            [px0, y_top + 2.5, pz_near],
            [0.24, 0.28, 0.36],
            1.0,
        );
        // Right pit wall (+X)
        m.push_quad(
            [px1, y_bot, pz_far],
            [px1, y_bot, pz_near],
            [px1, y_top + 2.5, pz_near],
            [px1, y_top + 2.5, pz_far],
            [0.24, 0.28, 0.36],
            1.0,
        );
        // Far pit wall (-Z)
        m.push_quad(
            [px0, y_bot, pz_far],
            [px1, y_bot, pz_far],
            [px1, y_top + 2.5, pz_far],
            [px0, y_top + 2.5, pz_far],
            [0.20, 0.24, 0.32],
            1.0,
        );
        // Pit floor at y = -10m (high-contrast safety checkerboard)
        m.push_quad(
            [px0, y_bot, pz_near],
            [px1, y_bot, pz_near],
            [px1, y_bot, pz_far],
            [px0, y_bot, pz_far],
            [0.32, 0.36, 0.44],
            2.0,
        );

        // Glowing amber/cyan depth marker strips along the far & side shaft walls at -2m, -4m, -6m, -8m
        for (i, depth) in [-2.0f32, -4.0, -6.0, -8.0].iter().enumerate() {
            let col = if i % 2 == 0 {
                [0.98, 0.65, 0.12]
            } else {
                [0.14, 0.85, 0.96]
            };
            m.push_box([0.0, *depth, pz_far + 0.05], [2.32, 0.06, 0.04], col, 4.0);
            m.push_box([px0 + 0.05, *depth, -2.0], [0.04, 0.06, 2.5], col, 4.0);
            m.push_box([px1 - 0.05, *depth, -2.0], [0.04, 0.06, 2.5], col, 4.0);
        }

        // 2) Upper concrete standing ledge (y = 0, z > 0) + caution yellow edge trim
        m.push_box([0.0, -0.25, 0.65], [2.4, 0.25, 0.65], [0.38, 0.42, 0.48], 1.0);
        m.push_box([0.0, 0.005, 0.02], [2.38, 0.015, 0.06], [0.98, 0.82, 0.10], 4.0);

        // 3) Narrow 1:1 Wooden Plank extending 3.2m over the 10m abyss (width = 0.30m)
        m.push_box([0.0, -0.04, -1.6], [0.15, 0.04, 1.6], [0.76, 0.48, 0.22], 0.0);
        // Dark timber side rails on plank edges for strong binocular edge fusion
        m.push_box([-0.155, -0.04, -1.6], [0.012, 0.045, 1.6], [0.42, 0.24, 0.10], 0.0);
        m.push_box([0.155, -0.04, -1.6], [0.012, 0.045, 1.6], [0.42, 0.24, 0.10], 0.0);

        // 4) Grabbable turquoise cube resting near the plank tip
        m.push_rotated_helloxr_cube([0.0, 0.09, -2.55], 0.085, [0.0, 0.45, 0.0]);

        // 5) Falling crimson test sphere mid-drop past the plank edge (at x=0.45, y=-2.6, z=-2.2)
        let mut sphere_profile = Vec::new();
        let segs = 14usize;
        let rad = 0.20f32;
        for i in 0..=segs {
            let a = -0.5 * PI + (i as f32 / segs as f32) * PI;
            sphere_profile.push((rad * a.cos().max(0.0), rad * a.sin()));
        }
        m.push_lathe([0.52, -2.4, -2.3], &sphere_profile, 24, [0.95, 0.18, 0.22], 3.0);

        // 6) Landing target pad on the -10m pit floor directly below the plank tip
        m.push_box([0.0, y_bot + 0.03, -2.4], [0.75, 0.03, 0.75], [0.14, 0.85, 0.95], 4.0);
        m.push_box([0.0, y_bot + 0.05, -2.4], [0.45, 0.03, 0.45], [0.96, 0.26, 0.22], 4.0);

        m
    }
}

#[test]
fn tier1_openxr_unc_virtual_pit_gpu_stereo_and_depth() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        eprintln!("SKIP: no GPU adapter available in test environment");
        return;
    };

    let driver = FakeOpenXrDriver::new(2, true);
    let pres = OpenXrPresentationState::new_simulated(
        &exec.device,
        EYE_WIDTH,
        EYE_HEIGHT,
        wgpu::TextureFormat::Rgba8Unorm,
        Some(wgpu::TextureFormat::Depth32Float),
        2,
        driver,
    );
    exec.attach_openxr_presentation(pres);

    let mesh = MeshBuilder::build_virtual_pit_scene();
    const VB_ID: u32 = 201;
    const IB_ID: u32 = 202;
    const PSO_SLOT: u32 = 2;

    exec.create_buffer(
        VB_ID,
        &NativeBufferDesc {
            size: std::mem::size_of_val(mesh.vertices.as_slice()) as u32,
            usage: (wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST).bits(),
            label: Some("xr.pit.vb".to_owned()),
        },
        Some(as_bytes(&mesh.vertices)),
    );
    exec.create_buffer(
        IB_ID,
        &NativeBufferDesc {
            size: std::mem::size_of_val(mesh.indices.as_slice()) as u32,
            usage: (wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST).bits(),
            label: Some("xr.pit.ib".to_owned()),
        },
        Some(as_bytes(&mesh.indices)),
    );

    let shader = exec
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("xr.pit.wgsl"),
            source: wgpu::ShaderSource::Wgsl(CALIBRATION_WGSL.into()),
        });
    let bgl = exec
        .device
        .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("xr.pit.bgl"),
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
    let layout = exec
        .device
        .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("xr.pit.layout"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
    let pipeline = exec
        .device
        .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("xr.pit.pso"),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs_main"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<CalibVertex>() as u64,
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
                        wgpu::VertexAttribute {
                            format: wgpu::VertexFormat::Float32,
                            offset: 36,
                            shader_location: 3,
                        },
                    ],
                })],
            },
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                cull_mode: None,
                front_face: wgpu::FrontFace::Ccw,
                ..Default::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format: wgpu::TextureFormat::Depth32Float,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::Greater),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs_main"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
    exec.register_pipeline(PSO_SLOT, pipeline);

    // Standing on the ledge looking 42 deg downward along the narrow wooden plank into the 10m pit!
    let deg = PI / 180.0;
    let left_pos = [-0.032f32, 1.55, 0.08];
    let right_pos = [0.032f32, 1.55, 0.08];
    let look_offset = [0.0f32, -2.55, -2.45];
    let left_view = look_at_rh(
        left_pos,
        [
            left_pos[0] + look_offset[0],
            left_pos[1] + look_offset[1],
            left_pos[2] + look_offset[2],
        ],
        [0.0, 1.0, 0.0],
    );
    let right_view = look_at_rh(
        right_pos,
        [
            right_pos[0] + look_offset[0],
            right_pos[1] + look_offset[1],
            right_pos[2] + look_offset[2],
        ],
        [0.0, 1.0, 0.0],
    );

    let left_proj = asymmetric_perspective_reverse_z(
        -45.0 * deg,
        39.0 * deg,
        42.0 * deg,
        -44.0 * deg,
        0.05,
        50.0,
    );
    let right_proj = asymmetric_perspective_reverse_z(
        -39.0 * deg,
        45.0 * deg,
        42.0 * deg,
        -44.0 * deg,
        0.05,
        50.0,
    );

    let left_ubo = EyeUniforms {
        view_proj: mat4_mul(left_proj, left_view),
        eye_pos: [left_pos[0], left_pos[1], left_pos[2], 1.0],
    };
    let right_ubo = EyeUniforms {
        view_proj: mat4_mul(right_proj, right_view),
        eye_pos: [right_pos[0], right_pos[1], right_pos[2], 1.0],
    };

    let phys_stream = build_eye_phys_stream(
        VB_ID,
        IB_ID,
        mesh.indices.len() as u32,
        PSO_SLOT,
        std::mem::size_of::<EyeUniforms>() as u32,
    );

    let waited = exec.wait_openxr_frame().expect("wait_openxr_frame");
    let executed = exec
        .execute_openxr_eye_streams(
            waited.frame_token,
            waited.predicted_display_time_ns,
            true,
            (&phys_stream, as_bytes(std::slice::from_ref(&left_ubo))),
            (&phys_stream, as_bytes(std::slice::from_ref(&right_ubo))),
        )
        .expect("execute_openxr_eye_streams");

    let img_idx = executed.color_image_index.expect("color swapchain index");
    let left_rgba = exec.readback_openxr_eye_rgba(img_idx, 0).expect("left");
    let right_rgba = exec.readback_openxr_eye_rgba(img_idx, 1).expect("right");

    let pp_shift_px = (((39.0 * deg).tan() + (-45.0 * deg).tan())
        / ((39.0 * deg).tan() - (-45.0 * deg).tan())
        * -0.5
        * EYE_WIDTH as f32)
        .round() as i32;

    if let Ok(export_dir) = std::env::var("FORGEAX_XR_EXPORT_DIR") {
        if !export_dir.trim().is_empty() {
            let dir = std::path::PathBuf::from(export_dir);
            let sbs = compose_sbs_rgba(EYE_WIDTH, EYE_HEIGHT, &left_rgba, &right_rgba);
            let anaglyph = compose_anaglyph_aligned_rgba(
                EYE_WIDTH,
                EYE_HEIGHT,
                &left_rgba,
                &right_rgba,
                pp_shift_px,
            );
            write_rgba_png(
                &dir.join("tier1-virtual-pit-sbs.png"),
                EYE_WIDTH * 2,
                EYE_HEIGHT,
                &sbs,
            );
            write_rgba_png(
                &dir.join("tier1-virtual-pit-anaglyph.png"),
                EYE_WIDTH,
                EYE_HEIGHT,
                &anaglyph,
            );
        }
    }

    // Verify genuine stereo disparity across the 10m pit shaft
    let diff_pixels = left_rgba
        .chunks_exact(4)
        .zip(right_rgba.chunks_exact(4))
        .filter(|(a, b)| {
            (i32::from(a[0]) - i32::from(b[0])).abs() > 8
                || (i32::from(a[1]) - i32::from(b[1])).abs() > 8
                || (i32::from(a[2]) - i32::from(b[2])).abs() > 8
        })
        .count();
    assert!(
        diff_pixels > 50_000,
        "Virtual Pit stereo pair must exhibit strong binocular depth parallax (diff_pixels={diff_pixels})"
    );

    exec.detach_openxr_presentation();
}

#[repr(C)]
#[derive(Clone, Copy)]
struct StereoMultiviewUniforms {
    view_proj: [[[f32; 4]; 4]; 2],
    eye_pos: [[f32; 4]; 2],
}

const MULTIVIEW_CALIBRATION_WGSL: &str = r#"
struct StereoUniforms {
    view_proj: array<mat4x4<f32>, 2>,
    eye_pos: array<vec4<f32>, 2>,
};

@group(0) @binding(0)
var<uniform> stereo: StereoUniforms;

struct VsIn {
    @location(0) pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
    @location(3) pattern: f32,
};

struct VsOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) world_pos: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) color: vec3<f32>,
    @location(3) pattern: f32,
    @location(4) @interpolate(flat) eye_idx: u32,
};

@vertex
fn vs_main(v: VsIn, @builtin(view_index) view_idx: u32) -> VsOut {
    var o: VsOut;
    o.clip_pos = stereo.view_proj[view_idx] * vec4<f32>(v.pos, 1.0);
    o.world_pos = v.pos;
    o.normal = v.normal;
    o.color = v.color;
    o.pattern = v.pattern;
    o.eye_idx = view_idx;
    return o;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    if (in.pattern > 3.5) {
        return vec4<f32>(in.color, 1.0);
    }
    let eye_pos = stereo.eye_pos[in.eye_idx].xyz;
    let n = normalize(in.normal);
    let light_dir = normalize(vec3<f32>(0.42, 0.82, 0.45));
    let view_dir = normalize(eye_pos - in.world_pos);
    let half_vec = normalize(light_dir + view_dir);

    var albedo = in.color;
    if (in.pattern > 0.5 && in.pattern < 1.5) {
        let gx = abs(fract(in.world_pos.x * 2.0 + 0.5) - 0.5);
        let gy = abs(fract(in.world_pos.y * 2.0 + 0.5) - 0.5);
        let gz = abs(fract(in.world_pos.z * 2.0 + 0.5) - 0.5);
        let on_x = step(0.475, max(gy, gz)) * step(0.5, abs(n.x));
        let on_y = step(0.475, max(gx, gz)) * step(0.5, abs(n.y));
        let on_z = step(0.475, max(gx, gy)) * step(0.5, abs(n.z));
        let line = clamp(on_x + on_y + on_z, 0.0, 1.0);
        albedo = mix(albedo, albedo * 0.35, line);
    } else if (in.pattern > 1.5 && in.pattern < 2.5) {
        let cx = floor(in.world_pos.x * 2.0);
        let cz = floor(in.world_pos.z * 2.0);
        let chk = (cx + cz) - 2.0 * floor((cx + cz) * 0.5);
        albedo = mix(vec3<f32>(0.15, 0.17, 0.22), vec3<f32>(0.29, 0.33, 0.40), chk);
        if (abs(in.world_pos.x) < 0.03) {
            albedo = vec3<f32>(0.20, 0.72, 0.95);
        }
    }

    let ndl = max(dot(n, light_dir), 0.0);
    let hemi = 0.28 + 0.20 * (n.y * 0.5 + 0.5);
    var lit = albedo * (hemi + 0.78 * ndl);

    if (in.pattern > 2.5 && in.pattern < 3.5) {
        let spec = pow(max(dot(n, half_vec), 0.0), 48.0);
        let fresnel = pow(1.0 - max(dot(n, view_dir), 0.0), 3.0);
        lit = lit + vec3<f32>(1.0, 0.92, 0.75) * (0.65 * spec + 0.18 * fresnel);
    } else {
        let spec = pow(max(dot(n, half_vec), 0.0), 20.0);
        lit = lit + vec3<f32>(0.18) * spec;
    }

    let dist = length(eye_pos - in.world_pos);
    let fog = clamp((dist - 2.0) / 8.0, 0.0, 0.22);
    lit = mix(lit, vec3<f32>(0.10, 0.12, 0.16), fog);

    let gamma = pow(clamp(lit, vec3<f32>(0.0), vec3<f32>(1.0)), vec3<f32>(1.0 / 2.2));
    return vec4<f32>(gamma, 1.0);
}
"#;

#[test]
fn tier1_openxr_multiview_single_pass_matches_dual_pass_pixels() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        eprintln!("SKIP: no GPU adapter available in test environment");
        return;
    };

    let driver = FakeOpenXrDriver::new(2, true);
    let pres = OpenXrPresentationState::new_simulated(
        &exec.device,
        256,
        256,
        wgpu::TextureFormat::Rgba8Unorm,
        Some(wgpu::TextureFormat::Depth32Float),
        2,
        driver,
    );
    exec.attach_openxr_presentation(pres);

    if !exec.device.features().contains(wgpu::Features::MULTIVIEW) {
        let waited = exec.wait_openxr_frame().expect("wait");
        let err = exec
            .execute_openxr_multiview_stream(
                waited.frame_token,
                waited.predicted_display_time_ns,
                true,
                (&[], &[]),
            )
            .expect_err("must fail closed when MULTIVIEW feature is absent");
        assert!(err.to_string().contains("xr-feature-not-enabled"));
        exec.detach_openxr_presentation();
        return;
    }

    let mesh = MeshBuilder::build_calibration_room();
    exec.create_buffer(
        301,
        &NativeBufferDesc {
            size: std::mem::size_of_val(mesh.vertices.as_slice()) as u32,
            usage: (wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST).bits(),
            label: Some("xr.mv.vb".to_owned()),
        },
        Some(as_bytes(&mesh.vertices)),
    );
    exec.create_buffer(
        302,
        &NativeBufferDesc {
            size: std::mem::size_of_val(mesh.indices.as_slice()) as u32,
            usage: (wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST).bits(),
            label: Some("xr.mv.ib".to_owned()),
        },
        Some(as_bytes(&mesh.indices)),
    );

    let bgl = exec
        .device
        .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("xr.mv.bgl"),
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
    let layout = exec
        .device
        .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("xr.mv.layout"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
    let vbuf_layout = wgpu::VertexBufferLayout {
        array_stride: std::mem::size_of::<CalibVertex>() as u64,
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
            wgpu::VertexAttribute {
                format: wgpu::VertexFormat::Float32,
                offset: 36,
                shader_location: 3,
            },
        ],
    };

    let dual_shader = exec
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("xr.mv.dual"),
            source: wgpu::ShaderSource::Wgsl(CALIBRATION_WGSL.into()),
        });
    let mv_shader = exec
        .device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("xr.mv.single"),
            source: wgpu::ShaderSource::Wgsl(MULTIVIEW_CALIBRATION_WGSL.into()),
        });

    let build_pso = |shader: &wgpu::ShaderModule, mv_mask: Option<std::num::NonZeroU32>| {
        exec.device
            .create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("xr.mv.pso"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: shader,
                    entry_point: Some("vs_main"),
                    compilation_options: Default::default(),
                    buffers: &[Some(vbuf_layout.clone())],
                },
                primitive: wgpu::PrimitiveState {
                    topology: wgpu::PrimitiveTopology::TriangleList,
                    cull_mode: None,
                    front_face: wgpu::FrontFace::Ccw,
                    ..Default::default()
                },
                depth_stencil: Some(wgpu::DepthStencilState {
                    format: wgpu::TextureFormat::Depth32Float,
                    depth_write_enabled: Some(true),
                    depth_compare: Some(wgpu::CompareFunction::Greater),
                    stencil: wgpu::StencilState::default(),
                    bias: wgpu::DepthBiasState::default(),
                }),
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: shader,
                    entry_point: Some("fs_main"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rgba8Unorm,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: mv_mask,
                cache: None,
            })
    };

    let pso_dual = build_pso(&dual_shader, None);
    let pso_mv = build_pso(&mv_shader, std::num::NonZeroU32::new(0b11));
    exec.register_pipeline(10, pso_dual);
    exec.register_pipeline(11, pso_mv);

    let deg = PI / 180.0;
    let left_pos = [-0.032f32, 1.26, 0.35];
    let right_pos = [0.032f32, 1.26, 0.35];
    let left_proj = asymmetric_perspective_reverse_z(
        -45.0 * deg,
        39.0 * deg,
        42.0 * deg,
        -44.0 * deg,
        0.05,
        50.0,
    );
    let right_proj = asymmetric_perspective_reverse_z(
        -39.0 * deg,
        45.0 * deg,
        42.0 * deg,
        -44.0 * deg,
        0.05,
        50.0,
    );
    let left_vp = mat4_mul(left_proj, translation_mat4(-left_pos[0], -left_pos[1], -left_pos[2]));
    let right_vp = mat4_mul(
        right_proj,
        translation_mat4(-right_pos[0], -right_pos[1], -right_pos[2]),
    );

    let left_ubo = EyeUniforms {
        view_proj: left_vp,
        eye_pos: [left_pos[0], left_pos[1], left_pos[2], 1.0],
    };
    let right_ubo = EyeUniforms {
        view_proj: right_vp,
        eye_pos: [right_pos[0], right_pos[1], right_pos[2], 1.0],
    };
    let mv_ubo = StereoMultiviewUniforms {
        view_proj: [left_vp, right_vp],
        eye_pos: [left_ubo.eye_pos, right_ubo.eye_pos],
    };

    // Frame 1: Dual-pass stereo
    let dual_stream = build_eye_phys_stream(
        301,
        302,
        mesh.indices.len() as u32,
        10,
        std::mem::size_of::<EyeUniforms>() as u32,
    );
    let w1 = exec.wait_openxr_frame().expect("w1");
    let e1 = exec
        .execute_openxr_eye_streams(
            w1.frame_token,
            w1.predicted_display_time_ns,
            true,
            (&dual_stream, as_bytes(std::slice::from_ref(&left_ubo))),
            (&dual_stream, as_bytes(std::slice::from_ref(&right_ubo))),
        )
        .expect("dual-pass");
    let idx1 = e1.color_image_index.expect("idx1");
    let dual_l = exec.readback_openxr_eye_rgba(idx1, 0).expect("dual_l");
    let dual_r = exec.readback_openxr_eye_rgba(idx1, 1).expect("dual_r");

    // Frame 2: Single-pass Multiview (multiview_mask = 0b11 encoded in meta bits 16..24)
    let mut mv_stream = build_eye_phys_stream(
        301,
        302,
        mesh.indices.len() as u32,
        11,
        std::mem::size_of::<StereoMultiviewUniforms>() as u32,
    );
    // Patch PHYS_BEGIN_RENDER_PASS meta word (index 8 = after 6-word DEF_BINDING_SET + 2 header words)
    mv_stream[8] |= 0b11 << 16;

    let w2 = exec.wait_openxr_frame().expect("w2");
    let e2 = exec
        .execute_openxr_multiview_stream(
            w2.frame_token,
            w2.predicted_display_time_ns,
            true,
            (&mv_stream, as_bytes(std::slice::from_ref(&mv_ubo))),
        )
        .expect("single-pass multiview");
    assert_eq!(e2.left_draws, 1);
    let idx2 = e2.color_image_index.expect("idx2");
    let mv_l = exec.readback_openxr_eye_rgba(idx2, 0).expect("mv_l");
    let mv_r = exec.readback_openxr_eye_rgba(idx2, 1).expect("mv_r");

    let max_diff = |a: &[u8], b: &[u8]| -> i32 {
        a.iter()
            .zip(b.iter())
            .map(|(&x, &y)| (i32::from(x) - i32::from(y)).abs())
            .max()
            .unwrap_or(0)
    };
    let diff_l = max_diff(&dual_l, &mv_l);
    let diff_r = max_diff(&dual_r, &mv_r);
    assert!(
        diff_l <= 1 && diff_r <= 1,
        "Single-Pass Multiview must match Dual-Pass stereo pixel-for-pixel (max_diff left={diff_l}, right={diff_r})"
    );
    eprintln!(
        "[Tier 1 Multiview Parity] PASS: Single-Pass Multiview matched Dual-Pass on real GPU (max_diff left={diff_l}, right={diff_r})"
    );

    exec.detach_openxr_presentation();
}

#[test]
fn tier1_openxr_ui_layer_skips_static_frames_and_enforces_limit() {
    let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
        eprintln!("SKIP: no GPU adapter available in test environment");
        return;
    };
    let driver = FakeOpenXrDriver::new(2, false);
    let mut pres = OpenXrPresentationState::new_simulated(
        &exec.device,
        64,
        64,
        wgpu::TextureFormat::Rgba8Unorm,
        None,
        2,
        driver,
    );
    pres.max_ui_layers = 2;
    pres.register_simulated_ui_layer(&exec.device, 1, 64, 64)
        .expect("layer 1");
    pres.register_simulated_ui_layer(&exec.device, 2, 64, 64)
        .expect("layer 2");
    let overflow = pres.register_simulated_ui_layer(&exec.device, 3, 64, 64);
    assert!(overflow.is_err(), "exceeding max_ui_layers must fail closed");

    exec.attach_openxr_presentation(pres);

    let pixels = vec![200u8; 64 * 64 * 4];
    // Frame 1 (dirty): rasterizes once
    assert!(exec.update_openxr_ui_layer_rgba(1, true, Some(&pixels)).expect("dirty 1"));
    assert_eq!(exec.openxr_ui_layer_raster_count(1), Some(1));

    // Frames 2..61 (static HUD): zero GPU re-rasterizations!
    for _ in 0..60 {
        let did_raster = exec.update_openxr_ui_layer_rgba(1, false, None).expect("static");
        assert!(!did_raster);
    }
    assert_eq!(exec.openxr_ui_layer_raster_count(1), Some(1));

    // Frame 62 (dirty): increments exactly once to 2
    assert!(exec.update_openxr_ui_layer_rgba(1, true, Some(&pixels)).expect("dirty 2"));
    assert_eq!(exec.openxr_ui_layer_raster_count(1), Some(2));

    exec.detach_openxr_presentation();
}
