// Built-in 4-BGL custom surface shader variants for ECS material features that
// extend standard PBR / unlit shading without modifying the core render-kernel:
//   - Triplanar world/object-space projection (albedo + normal)
//   - Object-space normal map decoding with cofactor normal matrix
//   - Unlit Matcap & view-space Normal / DisplayNormal shading modes
//   - Energy-conserving thin-walled diffuse transmission (foliage)

import {
  buildForwardDepthPrepassCustomWgsl,
  buildForwardScreenShadowReceiverWgsl,
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomShadowCasterWgsl,
  buildKernel4BglCustomSurfaceWgsl,
  FORWARD_SHADOW_COLOR_ENTRY,
  type KernelCustomMaterialLayoutEntry,
  type KernelDepthStencilDesc,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelStencilFaceState,
  kernelLightWalkOpen,
  LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
} from '@forgeax/engine-render-kernel';
import { VERTEX_DISPLACEMENT_WGSL } from '@forgeax/engine-shader';
import { type MaterialAsset, type MaterialValue, RenderQueue } from '@forgeax/engine-types';
import type { CustomSurfaceResolution } from './ecs-custom-surface-sync';

export interface MaterialStencilMeta {
  readonly stencilRef: number;
  readonly isTestOverlay: boolean;
  readonly depthStencil: KernelDepthStencilDesc;
}

interface RawMaterialRenderState {
  readonly stencilWriteMask?: number | undefined;
  readonly stencilReadMask?: number | undefined;
  readonly stencilReference?: number | undefined;
  readonly stencil?:
    | {
        readonly compare?: GPUCompareFunction | undefined;
        readonly failOp?: GPUStencilOperation | undefined;
        readonly depthFailOp?: GPUStencilOperation | undefined;
        readonly passOp?: GPUStencilOperation | undefined;
      }
    | undefined;
  readonly depthWriteEnabled?: boolean | undefined;
  readonly depthCompare?: GPUCompareFunction | undefined;
  readonly depthBias?: number | undefined;
  readonly depthBiasSlopeScale?: number | undefined;
  readonly depthBiasClamp?: number | undefined;
  readonly queue?: number | undefined;
}

function flipStandardDepthCompareToReverseZ(
  compare: GPUCompareFunction | undefined,
): GPUCompareFunction {
  if (compare === 'less') return 'greater';
  if (compare === 'less-equal') return 'greater-equal';
  if (compare === 'greater') return 'less';
  if (compare === 'greater-equal') return 'less-equal';
  return compare ?? 'greater-equal';
}

function extractMaterialDepthBiasDesc(asset: MaterialAsset): KernelDepthStencilDesc | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const rs = passes?.[0]?.renderState as RawMaterialRenderState | undefined;
  if (rs === undefined) return undefined;
  const hasBias =
    (typeof rs.depthBias === 'number' && rs.depthBias !== 0) ||
    (typeof rs.depthBiasSlopeScale === 'number' && rs.depthBiasSlopeScale !== 0) ||
    (typeof rs.depthBiasClamp === 'number' && rs.depthBiasClamp !== 0);
  if (!hasBias) return undefined;
  return {
    format: 'depth32float',
    depthWriteEnabled: rs.depthWriteEnabled ?? true,
    depthCompare: flipStandardDepthCompareToReverseZ(rs.depthCompare),
    // Authored material depthBias follows Standard-Z (negative pulls toward camera).
    // Reverse-Z reverses the depth axis, so hardware depthBias & slope scale negate.
    ...(typeof rs.depthBias === 'number' ? { depthBias: -rs.depthBias } : {}),
    ...(typeof rs.depthBiasSlopeScale === 'number'
      ? { depthBiasSlopeScale: -rs.depthBiasSlopeScale }
      : {}),
    ...(typeof rs.depthBiasClamp === 'number' ? { depthBiasClamp: -rs.depthBiasClamp } : {}),
  };
}

function hasAuthoredStencilState(rs: RawMaterialRenderState): boolean {
  if (rs.stencil !== undefined) return true;
  if (rs.stencilWriteMask !== undefined && rs.stencilWriteMask > 0) return true;
  return rs.stencilReadMask !== undefined || rs.stencilReference !== undefined;
}

/**
 * Extracts stencil pipeline state from a `MaterialAsset`'s primary pass when any stencil
 * operation, mask, or reference value is authored.
 */
export function extractMaterialStencilMeta(asset: MaterialAsset): MaterialStencilMeta | undefined {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const rs = passes?.[0]?.renderState as RawMaterialRenderState | undefined;
  if (rs === undefined || !hasAuthoredStencilState(rs)) return undefined;
  const st = rs.stencil;
  const compare: GPUCompareFunction = st?.compare ?? 'always';
  const passOp: GPUStencilOperation = st?.passOp ?? 'keep';
  const face: KernelStencilFaceState = {
    compare,
    failOp: st?.failOp ?? 'keep',
    depthFailOp: st?.depthFailOp ?? 'keep',
    passOp,
  };
  const writeMask = rs.stencilWriteMask ?? (passOp !== 'keep' ? 0xff : 0x00);
  const depthWriteEnabled = rs.depthWriteEnabled ?? true;
  const queue = rs.queue ?? (RenderQueue.Geometry as number);
  const isTestOverlay =
    compare !== 'always' && (queue > (RenderQueue.Geometry as number) || !depthWriteEnabled);
  return {
    stencilRef: (rs.stencilReference ?? 1) & 0xff,
    isTestOverlay,
    depthStencil: {
      format: 'depth24plus-stencil8',
      depthWriteEnabled,
      depthCompare:
        rs.depthCompare === 'less'
          ? 'greater'
          : rs.depthCompare === 'less-equal'
            ? 'greater-equal'
            : (rs.depthCompare ?? 'greater-equal'),
      stencilFront: face,
      stencilBack: face,
      stencilReadMask: rs.stencilReadMask ?? 0xff,
      stencilWriteMask: writeMask,
    },
  };
}

const SHADER_MATCAP = 'ecs.variant:matcap';
const SHADER_VIEW_NORMAL = 'ecs.variant:view-normal';
const SHADER_LIGHT_FUNCTION_PREVIEW = 'ecs.variant:light-function-preview';
const SHADER_LIGHT_FUNCTION_SPHERICAL_PREVIEW = 'ecs.variant:light-function-spherical-preview';
const SHADER_TRIPLANAR = 'ecs.variant:triplanar';
const SHADER_OBJECT_NORMAL = 'ecs.variant:object-normal';
const SHADER_DIFFUSE_TRANSMISSION = 'ecs.variant:diffuse-transmission';
const SHADER_PARALLAX = 'ecs.variant:parallax';
const SHADER_PARALLAX_SKINNED = 'ecs.variant:parallax-skinned';
const SHADER_VERTEX_DISP = 'ecs.variant:vertex-disp';
const SHADER_VERTEX_DISP_SKINNED = 'ecs.variant:vertex-disp-skinned';
const SHADER_VERTEX_DISP_SHADOW = 'ecs.variant:vertex-disp-shadow';
const SHADER_VERTEX_DISP_SHADOW_SKINNED = 'ecs.variant:vertex-disp-shadow-skinned';
const SHADER_VERTEX_DISP_DEPTH_PREPASS = 'ecs.variant:vertex-disp-depth-prepass';
const SHADER_VERTEX_DISP_DEPTH_PREPASS_SKINNED = 'ecs.variant:vertex-disp-depth-prepass-skinned';
const SHADER_VERTEX_DISP_SCREEN_SHADOW = 'ecs.variant:vertex-disp-screen-shadow';
const SHADER_VERTEX_DISP_GBUFFER = 'ecs.variant:vertex-disp-gbuffer';
const SHADER_VERTEX_DISP_GBUFFER_SKINNED = 'ecs.variant:vertex-disp-gbuffer-skinned';

const VERTEX_DISP_EXTRA_BINDINGS_WGSL = /* wgsl */ `@group(1) @binding(7) var t_displacement: texture_2d<f32>;
@group(1) @binding(8) var s_displacement: sampler;`;

const VERTEX_DISP_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
  { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 7, visibility: 'vertex', kind: 'texture-2d' },
  { binding: 8, visibility: 'vertex', kind: 'sampler-filtering' },
];

const VERTEX_DISP_VS_DEFORM_WGSL = /* wgsl */ `  var _vd_coords: array<vec2<f32>, 8>;
  _vd_coords[0] = uv;
  local_pos = displaceVertex(
    local_pos,
    local_n,
    t_displacement,
    s_displacement,
    u_mat.extra[0].x,
    u_mat.extra[0].y,
    u_mat.extra[1],
    vec4<f32>(0.0, 0.0, 1.0, 1.0),
    u_mat.extra[2],
    _vd_coords,
  );`;

const VERTEX_DISP_FS_WGSL = /* wgsl */ `  if (u_mat.extra[0].x != 0.0 || u_mat.extra[0].y != 0.0) {
    let _vd_tri_n = displacedNormal(in.world_pos, geom_n);
    if ((mat_flags & 4u) == 0u && (mat_flags & 16384u) == 0u) {
      n = _vd_tri_n;
    }
  }
  if (u_mat.extra[0].z < 0.5) {
    ao = 1.0;
  }`;

function readScalar(val: MaterialValue | null | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function readColor3(
  val: MaterialValue | null | undefined,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  if (!Array.isArray(val) || val.length < 3) return fallback;
  return [
    Number(val[0] ?? fallback[0]),
    Number(val[1] ?? fallback[1]),
    Number(val[2] ?? fallback[2]),
  ];
}

const MATCAP_FS_WGSL = /* wgsl */ `
  let _mv_vn_raw = (u_view.view_mat * vec4<f32>(geom_n, 0.0)).xyz;
  let _mv_vn_len = length(_mv_vn_raw);
  let _mv_vn = select(vec3<f32>(0.0, 0.0, 1.0), _mv_vn_raw / _mv_vn_len, _mv_vn_len > 1e-6);
  let _mv_mc_uv = clamp(vec2<f32>(_mv_vn.x * 0.5 + 0.5, 0.5 - _mv_vn.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let _mv_mc = textureSample(t_albedo, s_albedo, _mv_mc_uv);
  base = _mv_mc.rgb * u_mat.albedo.rgb * in.tint.rgb;
  alpha = clamp(_mv_mc.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
`;

const LIGHT_FUNCTION_PREVIEW_FS_WGSL = /* wgsl */ `
  let _mv_lf = kernel_light_function_uv(0u, in.uv);
  let _mv_lf_peak = max(_mv_lf.r, max(_mv_lf.g, _mv_lf.b));
  let _mv_lf_luma = sqrt(max(_mv_lf_peak, 0.0));
  let _mv_lf_alpha = smoothstep(0.015, 0.45, _mv_lf_luma);
  let _mv_lf_hue = select(vec3<f32>(0.0), _mv_lf / max(_mv_lf_peak, 1e-4), _mv_lf_peak > 1e-4);
  base = _mv_lf_hue * max(_mv_lf_peak, _mv_lf_luma * 1.25) * u_mat.albedo.rgb * in.tint.rgb;
  alpha = clamp(_mv_lf_alpha * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
`;

const LIGHT_FUNCTION_SPHERICAL_PREVIEW_FS_WGSL = /* wgsl */ `
  let _mv_lf_len = length(in.local_pos);
  let _mv_lf_d = select(vec3<f32>(0.0, 1.0, 0.0), in.local_pos / _mv_lf_len, _mv_lf_len > 1e-6);
  let _mv_lf_uv = vec2<f32>(
    (atan2(_mv_lf_d.z, _mv_lf_d.x) + PI) / (2.0 * PI),
    acos(clamp(_mv_lf_d.y, -1.0, 1.0)) / PI,
  );
  let _mv_lf = kernel_light_function_uv(0u, _mv_lf_uv);
  let _mv_lf_peak = max(_mv_lf.r, max(_mv_lf.g, _mv_lf.b));
  let _mv_lf_luma = sqrt(max(_mv_lf_peak, 0.0));
  let _mv_lf_alpha = smoothstep(0.015, 0.45, _mv_lf_luma);
  let _mv_lf_hue = select(vec3<f32>(0.0), _mv_lf / max(_mv_lf_peak, 1e-4), _mv_lf_peak > 1e-4);
  base = _mv_lf_hue * max(_mv_lf_peak, _mv_lf_luma * 1.25) * u_mat.albedo.rgb * in.tint.rgb;
  alpha = clamp(_mv_lf_alpha * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
`;

const VIEW_NORMAL_HELPERS_WGSL = /* wgsl */ `
fn _mv_srgb_to_linear_ch(c: f32) -> f32 {
  return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);
}
`;

const VIEW_NORMAL_FS_WGSL = /* wgsl */ `
  let _mv_vn_raw = (u_view.view_mat * vec4<f32>(geom_n, 0.0)).xyz;
  let _mv_vn_len = length(_mv_vn_raw);
  let _mv_vn = select(vec3<f32>(0.0, 0.0, 1.0), _mv_vn_raw / _mv_vn_len, _mv_vn_len > 1e-6);
  let _mv_enc = clamp(_mv_vn * 0.5 + vec3<f32>(0.5), vec3<f32>(0.0), vec3<f32>(1.0));
  let _mv_lin = vec3<f32>(
    _mv_srgb_to_linear_ch(_mv_enc.x),
    _mv_srgb_to_linear_ch(_mv_enc.y),
    _mv_srgb_to_linear_ch(_mv_enc.z),
  );
  base = select(_mv_enc, _mv_lin, u_mat.extra[0].x > 2.5);
  alpha = clamp(u_mat.albedo.a * in.tint.a, 0.0, 1.0);
`;

const TRIPLANAR_FS_WGSL = /* wgsl */ `
  let _tp_is_obj = u_mat.extra[0].x > 1.5;
  let _tp_scale = max(u_mat.extra[0].y, 1e-5);
  let _tp_sharp = max(u_mat.extra[0].z, 1.0);
  let _tp_pos = select(in.world_pos, in.local_pos, _tp_is_obj) * _tp_scale;
  let _tp_ln_len = length(in.local_n);
  let _tp_ln = select(vec3<f32>(0.0, 1.0, 0.0), in.local_n / _tp_ln_len, _tp_ln_len > 1e-6);
  let _tp_ref_n = select(geom_n, select(-_tp_ln, _tp_ln, is_front), _tp_is_obj);
  let _tp_w_raw = pow(max(abs(_tp_ref_n), vec3<f32>(1e-5)), vec3<f32>(_tp_sharp));
  let _tp_w = _tp_w_raw / max(_tp_w_raw.x + _tp_w_raw.y + _tp_w_raw.z, 1e-5);
  let _tp_cx = textureSample(t_albedo, s_albedo, _tp_pos.zy);
  let _tp_cy = textureSample(t_albedo, s_albedo, _tp_pos.xz);
  let _tp_cz = textureSample(t_albedo, s_albedo, _tp_pos.xy);
  let _tp_c = _tp_cx * _tp_w.x + _tp_cy * _tp_w.y + _tp_cz * _tp_w.z;
  base = _tp_c.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  alpha = clamp(_tp_c.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  if (u_mat.extra[0].w > 0.5) {
    let _tp_nx = textureSample(t_normal, s_albedo, _tp_pos.zy).xyz * 2.0 - vec3<f32>(1.0);
    let _tp_ny = textureSample(t_normal, s_albedo, _tp_pos.xz).xyz * 2.0 - vec3<f32>(1.0);
    let _tp_nz = textureSample(t_normal, s_albedo, _tp_pos.xy).xyz * 2.0 - vec3<f32>(1.0);
    let _tp_ns = u_mat.normal_extra.xy;
    let _tp_sx = select(-1.0, 1.0, geom_n.x >= 0.0);
    let _tp_sy = select(-1.0, 1.0, geom_n.y >= 0.0);
    let _tp_sz = select(-1.0, 1.0, geom_n.z >= 0.0);
    let _tp_wx = vec3<f32>(_tp_nx.z * _tp_sx, _tp_nx.y * _tp_ns.y + geom_n.y, _tp_nx.x * _tp_ns.x + geom_n.z);
    let _tp_wy = vec3<f32>(_tp_ny.x * _tp_ns.x + geom_n.x, _tp_ny.z * _tp_sy, _tp_ny.y * _tp_ns.y + geom_n.z);
    let _tp_wz = vec3<f32>(_tp_nz.x * _tp_ns.x + geom_n.x, _tp_nz.y * _tp_ns.y + geom_n.y, _tp_nz.z * _tp_sz);
    let _tp_nsum = _tp_wx * _tp_w.x + _tp_wy * _tp_w.y + _tp_wz * _tp_w.z;
    let _tp_nlen = length(_tp_nsum);
    n = select(geom_n, _tp_nsum / _tp_nlen, _tp_nlen > 1e-5);
  } else {
    n = geom_n;
  }
`;

const OBJECT_NORMAL_FS_WGSL = /* wgsl */ `
  let _on_os = n_sample_raw * 2.0 - vec3<f32>(1.0);
  let _on_ws = in.cof0 * _on_os.x + in.cof1 * _on_os.y + in.cof2 * _on_os.z;
  let _on_len = length(_on_ws);
  let _on_n = select(geom_n, _on_ws / _on_len, _on_len > 1e-6);
  n = select(-_on_n, _on_n, is_front);
`;

const DIFFUSE_TRANSMISSION_FS_WGSL = /* wgsl */ `
  let _dt_mask_a = select(1.0, textureSample(t_occlusion, s_albedo, mat_uv).a, u_mat.extra[1].x > 0.5);
  let _dt_factor = clamp(u_mat.extra[0].w * _dt_mask_a, 0.0, 1.0);
  let _dt_color = max(u_mat.extra[0].xyz, vec3<f32>(0.0));
  if (u_mat.extra[1].x > 0.5) {
    ao = 1.0;
  }
  base = base * (1.0 - _dt_factor);
  let _dt_back_n = -n;
  var _dt_direct = vec3<f32>(0.0);
${kernelLightWalkOpen('_dt_i', '_dt_lt', 'in.world_pos')}
    let _dt_kind = _dt_lt.flags_meta.x;
    var _dt_l = normalize(-_dt_lt.direction_intensity.xyz);
    var _dt_atten = 1.0;
    if (_dt_kind == 1u || _dt_kind == 2u) {
      let _dt_to = _dt_lt.position_range.xyz - in.world_pos;
      let _dt_d2 = max(dot(_dt_to, _dt_to), 0.0025);
      let _dt_d = sqrt(_dt_d2);
      _dt_l = _dt_to / _dt_d;
      let _dt_decay = _dt_lt.extra.y;
      _dt_atten = select(1.0 / pow(_dt_d, _dt_decay), 1.0 / _dt_d2, abs(_dt_decay - 2.0) < 1e-4);
      let _dt_rng = _dt_lt.position_range.w;
      if (_dt_rng > 0.0 && _dt_rng < 1e8) {
        let _dt_ratio = _dt_d / _dt_rng;
        let _dt_win = clamp(1.0 - _dt_ratio * _dt_ratio * _dt_ratio * _dt_ratio, 0.0, 1.0);
        _dt_atten = _dt_atten * _dt_win * _dt_win;
      }
      if (_dt_kind == 2u) {
        let _dt_sdir = normalize(_dt_lt.direction_intensity.xyz);
        let _dt_cos = dot(-_dt_l, _dt_sdir);
        let _dt_outer = _dt_lt.color_outer_cos.w;
        let _dt_inner = max(_dt_outer + 0.001, _dt_lt.extra.x);
        let _dt_t = clamp((_dt_cos - _dt_outer) / max(_dt_inner - _dt_outer, 1e-4), 0.0, 1.0);
        _dt_atten = _dt_atten * _dt_t * _dt_t * (3.0 - 2.0 * _dt_t);
      }
    }
    let _dt_ndl = max(dot(_dt_back_n, _dt_l), 0.0);
    if (_dt_ndl > 0.0 && _dt_atten > 0.0) {
      let _dt_rad = _dt_lt.color_outer_cos.rgb * _dt_lt.direction_intensity.w * _dt_atten * kernel_light_modulation(_dt_i, _dt_lt, in.world_pos);
      _dt_direct = _dt_direct + (_dt_factor * _dt_color * (1.0 - metallic) / PI) * _dt_rad * _dt_ndl;
    }
  }
  let _dt_hdir = u_view.fog_params2.yzw;
  let _dt_hlen = length(_dt_hdir);
  let _dt_hup = select(vec3<f32>(0.0, 1.0, 0.0), _dt_hdir / _dt_hlen, _dt_hlen > 1e-4);
  let _dt_hemi_back = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(_dt_back_n, _dt_hup) * 0.5 + 0.5);
  let _dt_amb = _dt_factor * _dt_color * (1.0 - metallic) * _dt_hemi_back * u_view.sky_color_intensity.w * ao;
  emissive = emissive + _dt_direct + _dt_amb;
`;

const PARALLAX_HELPERS_WGSL = /* wgsl */ `
fn _px_uv_linear(uv: vec2<f32>, sc: vec2<f32>, rot: vec2<f32>) -> vec2<f32> {
  let scaled = uv * sc;
  return vec2<f32>(scaled.x * rot.x - scaled.y * rot.y, scaled.x * rot.y + scaled.y * rot.x);
}
fn _px_height(
  tex: texture_2d<f32>,
  smp: sampler,
  uv: vec2<f32>,
  dx: vec2<f32>,
  dy: vec2<f32>,
  scale: f32,
  bias: f32,
) -> f32 {
  return textureSampleGrad(tex, smp, uv, dx, dy).r * scale + bias;
}
fn _px_march_offset(
  tex: texture_2d<f32>,
  smp: sampler,
  scale: f32,
  bias: f32,
  offset: vec2<f32>,
  sc: vec2<f32>,
  rot: vec2<f32>,
  source_uv: vec2<f32>,
  source_dx: vec2<f32>,
  source_dy: vec2<f32>,
  pos_dx: vec3<f32>,
  pos_dy: vec3<f32>,
  normal: vec3<f32>,
  tangent: vec4<f32>,
  view_dir: vec3<f32>,
  wc0: vec3<f32>,
  wc1: vec3<f32>,
  wc2: vec3<f32>,
) -> vec2<f32> {
  let n0 = normalize(normal);
  let t0 = normalize(tangent.xyz - dot(tangent.xyz, n0) * n0);
  let b0 = cross(n0, t0) * tangent.w;
  let screen_to_plane = mat2x2<f32>(
    vec2<f32>(dot(t0, pos_dx), dot(b0, pos_dx)),
    vec2<f32>(dot(t0, pos_dy), dot(b0, pos_dy)),
  );
  let det = determinant(screen_to_plane);
  let view_n = dot(view_dir, n0);
  if (!(abs(det) > 1e-20) || !(dot(tangent.xyz, tangent.xyz) > 1e-20)) {
    return vec2<f32>(0.0);
  }
  let plane_to_screen = mat2x2<f32>(
    vec2<f32>(screen_to_plane[1].y, -screen_to_plane[0].y),
    vec2<f32>(-screen_to_plane[1].x, screen_to_plane[0].x),
  ) * (1.0 / det);
  let grazing = select(-1.0, 1.0, view_n >= 0.0) * max(abs(view_n), 0.02);
  let normal_scale = length(vec3<f32>(dot(n0, wc0), dot(n0, wc1), dot(n0, wc2)));
  let plane_per_h = vec2<f32>(dot(view_dir, t0), dot(view_dir, b0)) / grazing * normal_scale;
  let screen_per_h = plane_to_screen * plane_per_h;
  let uv_dx = _px_uv_linear(source_dx, sc, rot);
  let uv_dy = _px_uv_linear(source_dy, sc, rot);
  let uv_per_h = mat2x2<f32>(uv_dx, uv_dy) * screen_per_h;
  let low = min(bias, scale + bias);
  let high = max(bias, scale + bias);
  let relief_px = length(screen_per_h) * (high - low);
  let fade = clamp(relief_px - 1.0, 0.0, 1.0);
  if (!(fade > 0.0) || !(abs(sc.x * sc.y) > 1e-20)) {
    return vec2<f32>(0.0);
  }
  let uv = _px_uv_linear(source_uv, sc, rot) + offset;
  let side = select(-1.0, 1.0, view_n >= 0.0);
  let start = select(low, high, view_n >= 0.0);
  let end = select(high, low, view_n >= 0.0);
  let steps = u32(clamp(ceil(relief_px), 4.0, 32.0));
  var outside = start;
  var inside = end;
  for (var i = 0u; i <= steps; i = i + 1u) {
    let d = mix(start, end, f32(i) / f32(steps));
    if (side * (d - _px_height(tex, smp, uv + uv_per_h * d, uv_dx, uv_dy, scale, bias)) <= 0.0) {
      inside = d;
      break;
    }
    outside = d;
  }
  for (var i = 0u; i < 5u; i = i + 1u) {
    let d = 0.5 * (outside + inside);
    if (side * (d - _px_height(tex, smp, uv + uv_per_h * d, uv_dx, uv_dy, scale, bias)) <= 0.0) {
      inside = d;
    } else {
      outside = d;
    }
  }
  let slot_off = uv_per_h * inside * fade;
  let unrot = vec2<f32>(
    slot_off.x * rot.x + slot_off.y * rot.y,
    slot_off.y * rot.x - slot_off.x * rot.y,
  ) / max(dot(rot, rot), 1e-12);
  return unrot / sc;
}
`;

const PARALLAX_FS_WGSL = /* wgsl */ `
  let _px_ortho_v = normalize(vec3<f32>(u_view.view_mat[0].z, u_view.view_mat[1].z, u_view.view_mat[2].z));
  let _px_persp_v = normalize(u_view.camera_pos_exposure.xyz - in.world_pos);
  let _px_view = select(_px_persp_v, _px_ortho_v, u_view.clip_meta.w > 0.5);
  let _px_delta = _px_march_offset(
    t_occlusion,
    s_albedo,
    u_mat.extra[0].x,
    u_mat.extra[0].y,
    u_mat.extra[0].zw,
    u_mat.extra[1].zw,
    u_mat.extra[1].xy,
    mat_uv,
    duv_dx,
    duv_dy,
    dpos_dx,
    dpos_dy,
    geom_n,
    in.world_t,
    _px_view,
    in.wc0,
    in.wc1,
    in.wc2,
  );
  let _px_uv = sample_uv + _px_delta;
  let _px_tex = textureSampleGrad(t_albedo, s_albedo, _px_uv, duv_dx, duv_dy);
  base = _px_tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  alpha = clamp(_px_tex.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  if ((mat_flags & 4u) != 0u) {
    let _px_ns = textureSampleGrad(t_normal, s_albedo, mat_uv + _px_delta, duv_dx, duv_dy).xyz;
    n = decode_tangent_normal(_px_ns, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  }
  if (u_mat.extra[2].x < 0.5) {
    ao = 1.0;
  }
`;

/**
 * Compiles and caches built-in 4-BGL custom shader variants for standard/unlit
 * material features (triplanar, object-space normal, matcap, view normal, diffuse transmission).
 */
export class EcsMaterialVariantsSync {
  private readonly registered = new Set<string>();

  resolve(
    source: KernelSceneSource,
    asset: MaterialAsset,
    isUnlit: boolean,
  ): CustomSurfaceResolution | undefined {
    const stencilMeta = extractMaterialStencilMeta(asset);
    if (stencilMeta !== undefined) {
      return this.resolveStencilVariant(source, isUnlit, stencilMeta);
    }
    const depthBiasDesc = extractMaterialDepthBiasDesc(asset);
    if (depthBiasDesc !== undefined) {
      return this.resolveDepthBiasVariant(source, isUnlit, depthBiasDesc);
    }
    const values = asset.values ?? {};
    if (isUnlit) {
      return this.resolveUnlitVariant(source, values);
    }
    const triplanarSpace = readScalar(values.triplanarSpace, 0);
    if (triplanarSpace >= 0.5) {
      return this.resolveTriplanar(source, values, triplanarSpace);
    }
    if (readScalar(values.normalMapSpace, 0) >= 0.5 && values.normalTexture !== undefined) {
      return this.resolveObjectNormal(source);
    }
    if (values.diffuseTransmission !== undefined) {
      return this.resolveDiffuseTransmission(source, values);
    }
    if (readScalar(values.displacementMode, 0) === 1 && values.displacementTexture !== undefined) {
      return this.resolveParallax(source, asset, values);
    }
    if (readScalar(values.displacementMode, 0) === 0 && values.displacementTexture !== undefined) {
      return this.resolveVertexDisplacement(source, asset, values);
    }
    return undefined;
  }

  private resolveStencilVariant(
    source: KernelSceneSource,
    isUnlit: boolean,
    meta: MaterialStencilMeta,
  ): CustomSurfaceResolution | undefined {
    const ds = meta.depthStencil;
    const f = ds.stencilFront;
    const key = `ecs.variant:stencil:${isUnlit ? 'unlit' : 'pbr'}:${ds.depthWriteEnabled ? 1 : 0}:${ds.depthCompare}:${f?.compare}:${f?.failOp}:${f?.depthFailOp}:${f?.passOp}:${ds.stencilReadMask}:${ds.stencilWriteMask}`;
    if (!this.registered.has(key)) {
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        extraVec4Count: 0,
        unlit: isUnlit,
        fsSurfaceWgsl: '',
      });
      const res = source.registerCustomShader(key, wgsl, {
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        depthStencil: ds,
      });
      if (!res.ok) return undefined;
      this.registered.add(key);
    }
    return { customShaderKey: key, extraParams: new Float32Array(0) };
  }

  private resolveDepthBiasVariant(
    source: KernelSceneSource,
    isUnlit: boolean,
    ds: KernelDepthStencilDesc,
  ): CustomSurfaceResolution | undefined {
    const key = `ecs.variant:depthbias:${isUnlit ? 'unlit' : 'pbr'}:${ds.depthWriteEnabled ? 1 : 0}:${ds.depthCompare}:${ds.depthBias ?? 0}:${ds.depthBiasSlopeScale ?? 0}:${ds.depthBiasClamp ?? 0}`;
    if (!this.registered.has(key)) {
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        extraVec4Count: 0,
        unlit: isUnlit,
        fsSurfaceWgsl: '',
      });
      const res = source.registerCustomShader(key, wgsl, {
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        depthStencil: ds,
      });
      if (!res.ok) return undefined;
      this.registered.add(key);
    }
    return { customShaderKey: key, extraParams: new Float32Array(0) };
  }

  private ensureRegistered(
    source: KernelSceneSource,
    key: KernelResourceKey,
    wgsl: string,
    skinned = false,
  ): boolean {
    const k = String(key);
    if (this.registered.has(k)) return true;
    const res = source.registerCustomShader(key, wgsl, {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      ...(skinned ? { skinned: true } : {}),
    });
    if (!res.ok) return false;
    this.registered.add(k);
    return true;
  }

  private resolveUnlitVariant(
    source: KernelSceneSource,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): CustomSurfaceResolution | undefined {
    const shading = readScalar(values.shading, 0);
    if (shading === 2) {
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        extraVec4Count: 0,
        unlit: true,
        fsSurfaceWgsl: MATCAP_FS_WGSL,
      });
      if (!this.ensureRegistered(source, SHADER_MATCAP, wgsl)) return undefined;
      return { customShaderKey: SHADER_MATCAP, extraParams: new Float32Array(0) };
    }
    if (shading === 1 || shading === 3) {
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        extraVec4Count: 1,
        unlit: true,
        helperWgsl: VIEW_NORMAL_HELPERS_WGSL,
        fsSurfaceWgsl: VIEW_NORMAL_FS_WGSL,
      });
      if (!this.ensureRegistered(source, SHADER_VIEW_NORMAL, wgsl)) return undefined;
      return {
        customShaderKey: SHADER_VIEW_NORMAL,
        extraParams: new Float32Array([shading, 0, 0, 0]),
      };
    }
    if (shading === 4 || shading === 5) {
      const spherical = shading === 5;
      const key = spherical
        ? SHADER_LIGHT_FUNCTION_SPHERICAL_PREVIEW
        : SHADER_LIGHT_FUNCTION_PREVIEW;
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: false,
        extraVec4Count: 0,
        unlit: false,
        fsSurfaceWgsl: spherical
          ? LIGHT_FUNCTION_SPHERICAL_PREVIEW_FS_WGSL
          : LIGHT_FUNCTION_PREVIEW_FS_WGSL,
      });
      if (!this.ensureRegistered(source, key, wgsl)) return undefined;
      return {
        customShaderKey: key,
        extraParams: new Float32Array(0),
      };
    }
    return undefined;
  }

  private resolveTriplanar(
    source: KernelSceneSource,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    triplanarSpace: number,
  ): CustomSurfaceResolution | undefined {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      extraVaryings: [{ name: 'local_n', type: 'vec3<f32>' }],
      vsExtraVaryingsWgsl: '  out.local_n = normal;',
      fsSurfaceWgsl: TRIPLANAR_FS_WGSL,
    });
    if (!this.ensureRegistered(source, SHADER_TRIPLANAR, wgsl)) return undefined;
    const scale = readScalar(values.triplanarScale, 1);
    const sharpness = readScalar(values.triplanarSharpness, 1);
    const hasNormal = values.normalTexture !== undefined ? 1 : 0;
    return {
      customShaderKey: SHADER_TRIPLANAR,
      extraParams: new Float32Array([triplanarSpace, scale, sharpness, hasNormal]),
    };
  }

  private resolveObjectNormal(source: KernelSceneSource): CustomSurfaceResolution | undefined {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      extraVaryings: [
        { name: 'cof0', type: 'vec3<f32>', interpolate: 'flat' },
        { name: 'cof1', type: 'vec3<f32>', interpolate: 'flat' },
        { name: 'cof2', type: 'vec3<f32>', interpolate: 'flat' },
      ],
      vsExtraVaryingsWgsl:
        '  out.cof0 = cross(c1, c2);\n  out.cof1 = cross(c2, c0);\n  out.cof2 = cross(c0, c1);',
      fsSurfaceWgsl: OBJECT_NORMAL_FS_WGSL,
    });
    if (!this.ensureRegistered(source, SHADER_OBJECT_NORMAL, wgsl)) return undefined;
    return { customShaderKey: SHADER_OBJECT_NORMAL, extraParams: new Float32Array(0) };
  }

  private resolveDiffuseTransmission(
    source: KernelSceneSource,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): CustomSurfaceResolution | undefined {
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 2,
      fsSurfaceWgsl: DIFFUSE_TRANSMISSION_FS_WGSL,
    });
    if (!this.ensureRegistered(source, SHADER_DIFFUSE_TRANSMISSION, wgsl)) return undefined;
    const factor = readScalar(values.diffuseTransmission, 0);
    const color = readColor3(values.diffuseTransmissionColor, [1, 1, 1]);
    const hasMask = values.diffuseTransmissionTexture !== undefined ? 1 : 0;
    return {
      customShaderKey: SHADER_DIFFUSE_TRANSMISSION,
      extraParams: new Float32Array([color[0], color[1], color[2], factor, hasMask, 0, 0, 0]),
    };
  }

  private resolveParallax(
    source: KernelSceneSource,
    asset: MaterialAsset,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): CustomSurfaceResolution | undefined {
    const scale = readScalar(values.displacementScale, 0);
    if (Math.abs(scale) <= 1e-8) return undefined;
    const bias = readScalar(values.displacementBias, 0);
    const dispVal = values.displacementTexture as
      | {
          readonly coordinates?: {
            readonly set?: number;
            readonly transform?: {
              readonly offset?: readonly [number, number];
              readonly scale?: readonly [number, number];
              readonly rotation?: number;
            };
          };
        }
      | undefined;
    const baseVal = values.baseColorTexture as
      | { readonly coordinates?: { readonly set?: number } }
      | undefined;
    const heightSet = dispVal?.coordinates?.set ?? 0;
    const baseSet = baseVal?.coordinates?.set ?? 0;
    if (heightSet !== baseSet) return undefined;
    const xf = dispVal?.coordinates?.transform;
    const ox = xf?.offset?.[0] ?? 0;
    const oy = xf?.offset?.[1] ?? 0;
    const sx = xf?.scale?.[0] ?? 1;
    const sy = xf?.scale?.[1] ?? 1;
    const rot = xf?.rotation ?? 0;
    const passes = 'passes' in asset ? asset.passes : undefined;
    const modName = passes?.[0]?.program?.module ?? '';
    const isSkinned = modName.includes('skin');
    const key = isSkinned ? SHADER_PARALLAX_SKINNED : SHADER_PARALLAX;
    const wgsl = buildKernel4BglCustomSurfaceWgsl({
      skinned: isSkinned,
      extraVec4Count: 3,
      extraVaryings: [
        { name: 'wc0', type: 'vec3<f32>', interpolate: 'flat' },
        { name: 'wc1', type: 'vec3<f32>', interpolate: 'flat' },
        { name: 'wc2', type: 'vec3<f32>', interpolate: 'flat' },
      ],
      vsExtraVaryingsWgsl: '  out.wc0 = c0;\n  out.wc1 = c1;\n  out.wc2 = c2;',
      helperWgsl: PARALLAX_HELPERS_WGSL,
      fsSurfaceWgsl: PARALLAX_FS_WGSL,
    });
    if (!this.ensureRegistered(source, key, wgsl, isSkinned)) return undefined;
    const hasExplicitOcc = values.occlusionTexture !== undefined ? 1 : 0;
    return {
      customShaderKey: key,
      skinned: isSkinned,
      extraParams: new Float32Array([
        scale,
        bias,
        ox,
        oy,
        Math.cos(rot),
        Math.sin(rot),
        sx,
        sy,
        hasExplicitOcc,
        0,
        0,
        0,
      ]),
    };
  }

  private resolveVertexDisplacement(
    source: KernelSceneSource,
    asset: MaterialAsset,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): CustomSurfaceResolution | undefined {
    const scale = readScalar(values.displacementScale, 1);
    const bias = readScalar(values.displacementBias, 0);
    const dispVal = values.displacementTexture as
      | {
          readonly coordinates?: {
            readonly transform?: {
              readonly offset?: readonly [number, number];
              readonly scale?: readonly [number, number];
              readonly rotation?: number;
            };
          };
        }
      | undefined;
    const xf = dispVal?.coordinates?.transform;
    const ox = xf?.offset?.[0] ?? 0;
    const oy = xf?.offset?.[1] ?? 0;
    const sx = xf?.scale?.[0] ?? 1;
    const sy = xf?.scale?.[1] ?? 1;
    const rot = xf?.rotation ?? 0;
    const passes = 'passes' in asset ? asset.passes : undefined;
    const modName = passes?.[0]?.program?.module ?? '';
    const isSkinned = modName.includes('skin');
    const key = isSkinned ? SHADER_VERTEX_DISP_SKINNED : SHADER_VERTEX_DISP;
    const shadowKey = isSkinned ? SHADER_VERTEX_DISP_SHADOW_SKINNED : SHADER_VERTEX_DISP_SHADOW;
    const gbufKey = isSkinned ? SHADER_VERTEX_DISP_GBUFFER_SKINNED : SHADER_VERTEX_DISP_GBUFFER;
    if (!this.registered.has(key)) {
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: isSkinned,
        extraVec4Count: 3,
        extraGroup1BindingsWgsl: VERTEX_DISP_EXTRA_BINDINGS_WGSL,
        helperWgsl: VERTEX_DISPLACEMENT_WGSL,
        vsDeformWgsl: VERTEX_DISP_VS_DEFORM_WGSL,
        fsSurfaceWgsl: VERTEX_DISP_FS_WGSL,
        fragmentEntryPoint: 'fs_opaque',
      });
      const res = source.registerCustomShader(key, wgsl, {
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_opaque',
        ...(isSkinned ? { skinned: true } : {}),
        customMaterialLayout: VERTEX_DISP_LAYOUT,
      });
      if (!res.ok) return undefined;
      this.registered.add(key);
    }
    if (!this.registered.has(shadowKey)) {
      const shadowWgsl = buildKernel4BglCustomShadowCasterWgsl({
        skinned: isSkinned,
        extraVec4Count: 3,
        extraGroup1BindingsWgsl: VERTEX_DISP_EXTRA_BINDINGS_WGSL,
        helperWgsl: VERTEX_DISPLACEMENT_WGSL,
        vsDeformWgsl: VERTEX_DISP_VS_DEFORM_WGSL,
      });
      const res = source.registerCustomShader(shadowKey, shadowWgsl, {
        vertexEntryPoint: 'vs_shadow',
        fragmentEntryPoint: 'fs_shadow',
        ...(isSkinned ? { skinned: true } : {}),
        colorFormats: [],
        customMaterialLayout: VERTEX_DISP_LAYOUT,
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'greater-equal',
          depthBias: 0,
          depthBiasSlopeScale: 0,
          depthBiasClamp: 0,
        },
      });
      if (!res.ok) return undefined;
      this.registered.add(shadowKey);
    }
    const depthPrepassKey = isSkinned
      ? SHADER_VERTEX_DISP_DEPTH_PREPASS_SKINNED
      : SHADER_VERTEX_DISP_DEPTH_PREPASS;
    if (!this.registered.has(depthPrepassKey)) {
      const prepassWgsl = buildForwardDepthPrepassCustomWgsl({
        skinned: isSkinned,
        extraVec4Count: 3,
        extraGroup1BindingsWgsl: VERTEX_DISP_EXTRA_BINDINGS_WGSL,
        helperWgsl: VERTEX_DISPLACEMENT_WGSL,
        vsDeformWgsl: VERTEX_DISP_VS_DEFORM_WGSL,
      });
      const res = source.registerCustomShader(depthPrepassKey, prepassWgsl, {
        vertexEntryPoint: 'vs_depth_masked',
        fragmentEntryPoint: 'fs_depth_masked',
        ...(isSkinned ? { skinned: true } : {}),
        colorFormats: [],
        customMaterialLayout: VERTEX_DISP_LAYOUT,
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: true,
          depthCompare: 'greater',
        },
      });
      if (res.ok) this.registered.add(depthPrepassKey);
    }
    const screenShadowKey = isSkinned ? undefined : SHADER_VERTEX_DISP_SCREEN_SHADOW;
    if (screenShadowKey !== undefined && !this.registered.has(screenShadowKey)) {
      const screenWgsl = buildForwardScreenShadowReceiverWgsl({
        extraVec4Count: 3,
        extraGroup1BindingsWgsl: VERTEX_DISP_EXTRA_BINDINGS_WGSL,
        helperWgsl: VERTEX_DISPLACEMENT_WGSL,
        vsDeformWgsl: VERTEX_DISP_VS_DEFORM_WGSL,
        fsSurfaceWgsl: VERTEX_DISP_FS_WGSL,
      });
      const res = source.registerCustomShader(screenShadowKey, screenWgsl, {
        vertexEntryPoint: 'vs_scene_index',
        fragmentEntryPoint: FORWARD_SHADOW_COLOR_ENTRY,
        layoutFamilyId: LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
        customMaterialLayout: VERTEX_DISP_LAYOUT,
        depthStencil: {
          format: 'depth32float',
          depthWriteEnabled: false,
          depthCompare: 'greater-equal',
        },
      });
      if (res.ok) this.registered.add(screenShadowKey);
    }
    if (!this.registered.has(gbufKey)) {
      const gbufWgsl = buildKernel4BglCustomDeferredGbufferWgsl({
        skinned: isSkinned,
        extraVec4Count: 3,
        extraGroup1BindingsWgsl: VERTEX_DISP_EXTRA_BINDINGS_WGSL,
        helperWgsl: VERTEX_DISPLACEMENT_WGSL,
        vsDeformWgsl: VERTEX_DISP_VS_DEFORM_WGSL,
        fsSurfaceWgsl: VERTEX_DISP_FS_WGSL,
      });
      const res = source.registerCustomShader(gbufKey, gbufWgsl, {
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_gbuffer',
        ...(isSkinned ? { skinned: true } : {}),
        colorFormats: ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'],
        customMaterialLayout: VERTEX_DISP_LAYOUT,
      });
      if (!res.ok) return undefined;
      this.registered.add(gbufKey);
    }
    const hasExplicitOcc = values.occlusionTexture !== undefined ? 1 : 0;
    return {
      customShaderKey: key,
      customShadowShaderKey: shadowKey,
      ...(depthPrepassKey !== undefined ? { customDepthPrepassShaderKey: depthPrepassKey } : {}),
      ...(screenShadowKey !== undefined ? { customScreenShadowShaderKey: screenShadowKey } : {}),
      customDeferredGbufferShaderKey: gbufKey,
      skinned: isSkinned,
      customTextureParams: [{ binding: 7, name: 'displacementTexture' }],
      customSamplerParams: [{ binding: 8, name: 'displacementTexture' }],
      extraParams: new Float32Array([
        scale,
        bias,
        hasExplicitOcc,
        0,
        ox,
        oy,
        sx,
        sy,
        Math.cos(rot),
        Math.sin(rot),
        0,
        0,
      ]),
    };
  }

  clear(): void {
    this.registered.clear();
  }
}
