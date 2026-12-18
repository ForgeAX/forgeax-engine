import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';

// Built-in 4-BGL custom surface shader variants for ECS material features that
// extend standard PBR / unlit shading without modifying the core render-kernel:
//   - Triplanar world/object-space projection (albedo + normal)
//   - Object-space normal map decoding with cofactor normal matrix
//   - Unlit Matcap & view-space Normal / DisplayNormal shading modes
//   - Energy-conserving thin-walled diffuse transmission (foliage)

import { VERTEX_DISPLACEMENT_WGSL } from '@forgeax/engine-shader';
import { type MaterialAsset, type MaterialValue, RenderQueue } from '@forgeax/engine-types';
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
} from '../core-index.js';
import type { CustomSurfaceResolution } from './custom-surface-sync.js';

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

const VIEW_NORMAL_HELPERS_WGSL = RENDER_WGSL_ASSETS['ecs/material-variants/view-normal-helpers'];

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
  let _tp_mrx = textureSample(t_metallic_roughness, s_albedo, _tp_pos.zy);
  let _tp_mry = textureSample(t_metallic_roughness, s_albedo, _tp_pos.xz);
  let _tp_mrz = textureSample(t_metallic_roughness, s_albedo, _tp_pos.xy);
  let _tp_mr = _tp_mrx * _tp_w.x + _tp_mry * _tp_w.y + _tp_mrz * _tp_w.z;
  roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * _tp_mr.g, 0.045), normal_spread), 0.045, 1.0);
  metallic = clamp(u_mat.pbr_params.y * _tp_mr.b, 0.0, 1.0);
  if ((mat_flags & 32768u) == 0u) {
    let _tp_ox = textureSample(t_occlusion, s_albedo, _tp_pos.zy).r;
    let _tp_oy = textureSample(t_occlusion, s_albedo, _tp_pos.xz).r;
    let _tp_oz = textureSample(t_occlusion, s_albedo, _tp_pos.xy).r;
    let _tp_occ = _tp_ox * _tp_w.x + _tp_oy * _tp_w.y + _tp_oz * _tp_w.z;
    ao = mix(1.0, _tp_occ, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  }
  if (u_mat.extra[0].w > 0.5) {
    // UE 5.8 WorldAlignedNormal (Whiteout triplanar normal blending): preserves geom_n identity for flat normals.
    let _tp_ns = u_mat.normal_extra.xy;
    let _tp_nx_xy = (textureSample(t_normal, s_albedo, _tp_pos.zy).xy * 2.0 - vec2<f32>(1.0)) * _tp_ns;
    let _tp_ny_xy = (textureSample(t_normal, s_albedo, _tp_pos.xz).xy * 2.0 - vec2<f32>(1.0)) * _tp_ns;
    let _tp_nz_xy = (textureSample(t_normal, s_albedo, _tp_pos.xy).xy * 2.0 - vec2<f32>(1.0)) * _tp_ns;
    let _tp_nx_z = sqrt(max(1.0 - dot(_tp_nx_xy, _tp_nx_xy), 0.0));
    let _tp_ny_z = sqrt(max(1.0 - dot(_tp_ny_xy, _tp_ny_xy), 0.0));
    let _tp_nz_z = sqrt(max(1.0 - dot(_tp_nz_xy, _tp_nz_xy), 0.0));
    let _tp_wx = vec3<f32>(_tp_nx_z * geom_n.x, _tp_nx_xy.y + geom_n.y, _tp_nx_xy.x + geom_n.z);
    let _tp_wy = vec3<f32>(_tp_ny_xy.x + geom_n.x, _tp_ny_z * geom_n.y, _tp_ny_xy.y + geom_n.z);
    let _tp_wz = vec3<f32>(_tp_nz_xy.x + geom_n.x, _tp_nz_xy.y + geom_n.y, _tp_nz_z * geom_n.z);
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

const PARALLAX_HELPERS_WGSL = RENDER_WGSL_ASSETS['ecs/material-variants/parallax-helpers'];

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

export const MATERIAL_VARIANT_FEATURE_BITS = {
  triplanar: 1 << 0,
  objectNormal: 1 << 1,
  diffuseTransmission: 1 << 2,
  parallax: 1 << 3,
  vertexDisplacement: 1 << 4,
  matcap: 1 << 5,
  viewNormal: 1 << 6,
  lightFunctionPreview: 1 << 7,
  lightFunctionSphericalPreview: 1 << 8,
  stencil: 1 << 9,
  depthBias: 1 << 10,
} as const;

interface ParallaxCoordMeta {
  readonly scale: number;
  readonly bias: number;
  readonly ox: number;
  readonly oy: number;
  readonly sx: number;
  readonly sy: number;
  readonly rot: number;
}

function readDisplacementCoordMeta(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  defaultScale: number,
  requireSameBaseUv: boolean,
): ParallaxCoordMeta | undefined {
  const scale = readScalar(values.displacementScale, defaultScale);
  if (requireSameBaseUv && Math.abs(scale) <= 1e-8) return undefined;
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
  if (requireSameBaseUv) {
    const baseVal = values.baseColorTexture as
      | { readonly coordinates?: { readonly set?: number } }
      | undefined;
    if ((dispVal?.coordinates?.set ?? 0) !== (baseVal?.coordinates?.set ?? 0)) {
      return undefined;
    }
  }
  const xf = dispVal?.coordinates?.transform;
  return {
    scale,
    bias,
    ox: xf?.offset?.[0] ?? 0,
    oy: xf?.offset?.[1] ?? 0,
    sx: xf?.scale?.[0] ?? 1,
    sy: xf?.scale?.[1] ?? 1,
    rot: xf?.rotation ?? 0,
  };
}

function detectSkinnedMaterialAsset(asset: MaterialAsset): boolean {
  const passes = 'passes' in asset ? asset.passes : undefined;
  const modName = passes?.[0]?.program?.module ?? '';
  return modName.includes('skin');
}

export function computeMaterialVariantFeatureBits(asset: MaterialAsset, isUnlit: boolean): number {
  const values = asset.values ?? {};
  let bits = 0;
  if (extractMaterialStencilMeta(asset) !== undefined) {
    bits |= MATERIAL_VARIANT_FEATURE_BITS.stencil;
  } else if (extractMaterialDepthBiasDesc(asset) !== undefined) {
    bits |= MATERIAL_VARIANT_FEATURE_BITS.depthBias;
  }
  if (isUnlit) {
    const shading = readScalar(values.shading, 0);
    if (shading === 2) bits |= MATERIAL_VARIANT_FEATURE_BITS.matcap;
    else if (shading === 1 || shading === 3) bits |= MATERIAL_VARIANT_FEATURE_BITS.viewNormal;
    else if (shading === 4) bits |= MATERIAL_VARIANT_FEATURE_BITS.lightFunctionPreview;
    else if (shading === 5) bits |= MATERIAL_VARIANT_FEATURE_BITS.lightFunctionSphericalPreview;
    return bits;
  }
  if (readScalar(values.triplanarSpace, 0) >= 0.5) {
    bits |= MATERIAL_VARIANT_FEATURE_BITS.triplanar;
  }
  if (readScalar(values.normalMapSpace, 0) >= 0.5 && values.normalTexture !== undefined) {
    bits |= MATERIAL_VARIANT_FEATURE_BITS.objectNormal;
  }
  if (values.diffuseTransmission !== undefined) {
    bits |= MATERIAL_VARIANT_FEATURE_BITS.diffuseTransmission;
  }
  const dispMode = readScalar(values.displacementMode, 0);
  if (dispMode === 1 && values.displacementTexture !== undefined) {
    if (readDisplacementCoordMeta(values, 0, true) !== undefined) {
      bits |= MATERIAL_VARIANT_FEATURE_BITS.parallax;
    }
  } else if (dispMode === 0 && values.displacementTexture !== undefined) {
    bits |= MATERIAL_VARIANT_FEATURE_BITS.vertexDisplacement;
  }
  return bits;
}

function shiftExtraSlotWgsl(wgsl: string, baseSlot: number): string {
  if (baseSlot === 0) return wgsl;
  return wgsl.replace(/u_mat\.extra\[(\d+)\]/g, (_m, rawIdx: string) => {
    return `u_mat.extra[${Number(rawIdx) + baseSlot}]`;
  });
}

function buildObjectNormalInlineFsWgsl(): string {
  return /* wgsl */ `
  let _on_m = s_objects[in.obj_meta.w].world;
  let _on_c0 = _on_m[0].xyz;
  let _on_c1 = _on_m[1].xyz;
  let _on_c2 = _on_m[2].xyz;
  let _on_os = n_sample_raw * 2.0 - vec3<f32>(1.0);
  let _on_ws = cross(_on_c1, _on_c2) * _on_os.x + cross(_on_c2, _on_c0) * _on_os.y + cross(_on_c0, _on_c1) * _on_os.z;
  let _on_len = length(_on_ws);
  let _on_n = select(geom_n, _on_ws / _on_len, _on_len > 1e-6);
  n = select(-_on_n, _on_n, is_front);
`;
}

function countSetBits(mask: number): number {
  let n = mask >>> 0;
  let c = 0;
  while (n !== 0) {
    n &= n - 1;
    c += 1;
  }
  return c;
}

interface ComposedVariantPlan {
  readonly featureBits: number;
  readonly isUnlit: boolean;
  readonly isSkinned: boolean;
  readonly extraVec4Count: number;
  readonly extraParams: Float32Array;
  readonly extraVaryings: readonly {
    readonly name: string;
    readonly type: string;
    readonly interpolate?: string;
  }[];
  readonly vsExtraVaryingsWgsl: string;
  readonly helperWgsl: string;
  readonly vsDeformWgsl: string | undefined;
  readonly fsSurfaceWgsl: string;
  readonly hasVertexDisp: boolean;
  readonly depthStencil: KernelDepthStencilDesc | undefined;
  readonly depthStateSig: string;
}

function appendVertexDispPlan(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  params: number[],
  helpers: string[],
  fsChunks: string[],
): string {
  const base = params.length >> 2;
  const meta = readDisplacementCoordMeta(values, 1, false);
  const hasExplicitOcc = values.occlusionTexture !== undefined ? 1 : 0;
  params.push(
    meta?.scale ?? 1,
    meta?.bias ?? 0,
    hasExplicitOcc,
    0,
    meta?.ox ?? 0,
    meta?.oy ?? 0,
    meta?.sx ?? 1,
    meta?.sy ?? 1,
    Math.cos(meta?.rot ?? 0),
    Math.sin(meta?.rot ?? 0),
    0,
    0,
  );
  helpers.push(VERTEX_DISPLACEMENT_WGSL);
  fsChunks.push(shiftExtraSlotWgsl(VERTEX_DISP_FS_WGSL, base));
  return shiftExtraSlotWgsl(VERTEX_DISP_VS_DEFORM_WGSL, base);
}

function appendParallaxPlan(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  params: number[],
  varyings: { readonly name: string; readonly type: string; readonly interpolate?: string }[],
  vsLines: string[],
  helpers: string[],
  fsChunks: string[],
): void {
  const meta = readDisplacementCoordMeta(values, 0, true);
  if (meta === undefined) return;
  const base = params.length >> 2;
  const hasExplicitOcc = values.occlusionTexture !== undefined ? 1 : 0;
  params.push(
    meta.scale,
    meta.bias,
    meta.ox,
    meta.oy,
    Math.cos(meta.rot),
    Math.sin(meta.rot),
    meta.sx,
    meta.sy,
    hasExplicitOcc,
    0,
    0,
    0,
  );
  varyings.push(
    { name: 'wc0', type: 'vec3<f32>', interpolate: 'flat' },
    { name: 'wc1', type: 'vec3<f32>', interpolate: 'flat' },
    { name: 'wc2', type: 'vec3<f32>', interpolate: 'flat' },
  );
  vsLines.push('  out.wc0 = c0;', '  out.wc1 = c1;', '  out.wc2 = c2;');
  helpers.push(PARALLAX_HELPERS_WGSL);
  fsChunks.push(shiftExtraSlotWgsl(PARALLAX_FS_WGSL, base));
}

function appendPbrModifierChunks(
  bits: number,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  params: number[],
  varyings: { readonly name: string; readonly type: string; readonly interpolate?: string }[],
  vsLines: string[],
  fsChunks: string[],
): void {
  if ((bits & MATERIAL_VARIANT_FEATURE_BITS.triplanar) !== 0) {
    const base = params.length >> 2;
    params.push(
      readScalar(values.triplanarSpace, 0),
      readScalar(values.triplanarScale, 1),
      readScalar(values.triplanarSharpness, 1),
      values.normalTexture !== undefined ? 1 : 0,
    );
    varyings.push({ name: 'local_n', type: 'vec3<f32>' });
    vsLines.push('  out.local_n = normal;');
    fsChunks.push(shiftExtraSlotWgsl(TRIPLANAR_FS_WGSL, base));
  }
  if ((bits & MATERIAL_VARIANT_FEATURE_BITS.objectNormal) !== 0) {
    fsChunks.push(buildObjectNormalInlineFsWgsl());
  }
  if ((bits & MATERIAL_VARIANT_FEATURE_BITS.diffuseTransmission) !== 0) {
    const base = params.length >> 2;
    const color = readColor3(values.diffuseTransmissionColor, [1, 1, 1]);
    params.push(
      color[0],
      color[1],
      color[2],
      readScalar(values.diffuseTransmission, 0),
      values.diffuseTransmissionTexture !== undefined ? 1 : 0,
      0,
      0,
      0,
    );
    fsChunks.push(shiftExtraSlotWgsl(DIFFUSE_TRANSMISSION_FS_WGSL, base));
  }
}

function appendUnlitModifierChunks(
  bits: number,
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  params: number[],
  helpers: string[],
  fsChunks: string[],
): boolean {
  if ((bits & MATERIAL_VARIANT_FEATURE_BITS.matcap) !== 0) {
    fsChunks.push(MATCAP_FS_WGSL);
    return true;
  }
  if ((bits & MATERIAL_VARIANT_FEATURE_BITS.viewNormal) !== 0) {
    const base = params.length >> 2;
    params.push(readScalar(values.shading, 1), 0, 0, 0);
    helpers.push(VIEW_NORMAL_HELPERS_WGSL);
    fsChunks.push(shiftExtraSlotWgsl(VIEW_NORMAL_FS_WGSL, base));
    return true;
  }
  if ((bits & MATERIAL_VARIANT_FEATURE_BITS.lightFunctionPreview) !== 0) {
    fsChunks.push(LIGHT_FUNCTION_PREVIEW_FS_WGSL);
    return false;
  }
  if ((bits & MATERIAL_VARIANT_FEATURE_BITS.lightFunctionSphericalPreview) !== 0) {
    fsChunks.push(LIGHT_FUNCTION_SPHERICAL_PREVIEW_FS_WGSL);
    return false;
  }
  return true;
}

function resolveVariantDepthState(asset: MaterialAsset): {
  readonly depthStencil: KernelDepthStencilDesc | undefined;
  readonly depthStateSig: string;
} {
  const stencilMeta = extractMaterialStencilMeta(asset);
  if (stencilMeta !== undefined) {
    const ds = stencilMeta.depthStencil;
    const f = ds.stencilFront;
    return {
      depthStencil: ds,
      depthStateSig: `st:${ds.depthWriteEnabled ? 1 : 0}:${ds.depthCompare}:${f?.compare}:${f?.failOp}:${f?.depthFailOp}:${f?.passOp}:${ds.stencilReadMask}:${ds.stencilWriteMask}`,
    };
  }
  const depthBias = extractMaterialDepthBiasDesc(asset);
  if (depthBias !== undefined) {
    return {
      depthStencil: depthBias,
      depthStateSig: `db:${depthBias.depthWriteEnabled ? 1 : 0}:${depthBias.depthCompare}:${depthBias.depthBias ?? 0}:${depthBias.depthBiasSlopeScale ?? 0}:${depthBias.depthBiasClamp ?? 0}`,
    };
  }
  return { depthStencil: undefined, depthStateSig: '' };
}

function buildComposedVariantPlan(
  asset: MaterialAsset,
  isUnlit: boolean,
  featureBits: number,
): ComposedVariantPlan {
  const values = asset.values ?? {};
  const isSkinned = detectSkinnedMaterialAsset(asset);
  const params: number[] = [];
  const varyings: {
    readonly name: string;
    readonly type: string;
    readonly interpolate?: string;
  }[] = [];
  const vsLines: string[] = [];
  const helpers: string[] = [];
  const fsChunks: string[] = [];
  let vsDeformWgsl: string | undefined;
  const hasVertexDisp = (featureBits & MATERIAL_VARIANT_FEATURE_BITS.vertexDisplacement) !== 0;
  if (hasVertexDisp) {
    vsDeformWgsl = appendVertexDispPlan(values, params, helpers, fsChunks);
  }
  if ((featureBits & MATERIAL_VARIANT_FEATURE_BITS.parallax) !== 0) {
    appendParallaxPlan(values, params, varyings, vsLines, helpers, fsChunks);
  }
  let effectiveUnlit = isUnlit;
  if (isUnlit) {
    effectiveUnlit = appendUnlitModifierChunks(featureBits, values, params, helpers, fsChunks);
  } else {
    appendPbrModifierChunks(featureBits, values, params, varyings, vsLines, fsChunks);
  }
  const { depthStencil, depthStateSig } = resolveVariantDepthState(asset);
  return {
    featureBits,
    isUnlit: effectiveUnlit,
    isSkinned,
    extraVec4Count: params.length >> 2,
    extraParams: new Float32Array(params),
    extraVaryings: varyings,
    vsExtraVaryingsWgsl: vsLines.join('\n'),
    helperWgsl: helpers.join('\n'),
    vsDeformWgsl,
    fsSurfaceWgsl: fsChunks.join('\n'),
    hasVertexDisp,
    depthStencil,
    depthStateSig,
  };
}

const WAVE_E_TIER1_ONLY_MAP_KEYS = [
  'diffuseTransmissionColorTexture',
  'clearcoatTexture',
  'clearcoatRoughnessTexture',
  'clearcoatNormalTexture',
  'sheenColorTexture',
  'sheenRoughnessTexture',
  'iridescenceTexture',
  'iridescenceThicknessTexture',
  'anisotropyTexture',
  'specularTexture',
  'specularColorTexture',
  'transmissionTexture',
  'thicknessTexture',
  'scatterMaskTexture',
  'lightMap',
] as const;

function hasWaveETier1ShadingOrMaps(asset: MaterialAsset): boolean {
  const explicit = (asset as { readonly shadingModel?: unknown }).shadingModel;
  if (
    typeof explicit === 'string' &&
    explicit.length > 0 &&
    explicit !== 'default-lit' &&
    explicit !== 'standard'
  ) {
    return true;
  }
  const sw = (asset as { readonly staticSwitches?: Record<string, unknown> }).staticSwitches;
  if (sw?.twoSidedFoliage === true || sw?.clearcoat === true || sw?.cloth === true) {
    return true;
  }
  const values = asset.values ?? {};
  for (const k of WAVE_E_TIER1_ONLY_MAP_KEYS) {
    if (values[k] !== undefined) return true;
  }
  return false;
}

function delegatedWaveETier1VariantMask(asset: MaterialAsset): number {
  let mask = 0;
  const tier1 = hasWaveETier1ShadingOrMaps(asset);
  const values = asset.values ?? {};
  const dtTex = values.diffuseTransmissionTexture as
    | { readonly coordinates?: { readonly set?: number; readonly transform?: unknown } }
    | undefined;
  const dtNeedsTier1 =
    tier1 ||
    (values.occlusionTexture !== undefined && values.diffuseTransmissionTexture !== undefined) ||
    (dtTex?.coordinates?.set ?? 0) > 0 ||
    dtTex?.coordinates?.transform !== undefined;
  if (dtNeedsTier1) mask |= MATERIAL_VARIANT_FEATURE_BITS.diffuseTransmission;
  if (tier1) mask |= MATERIAL_VARIANT_FEATURE_BITS.vertexDisplacement;
  return mask;
}

/**
 * Compiles and caches built-in 4-BGL custom shader variants for standard/unlit
 * material features using composable modifier `featureBits` (triplanar, parallax,
 * object-space normal, matcap, view-normal, diffuse transmission, vertex displacement,
 * stencil, and depth bias).
 */
function readDisplacementUvTransform(raw: unknown) {
  const xf = (
    raw as
      | {
          readonly coordinates?: {
            readonly transform?: {
              readonly offset?: readonly [number, number];
              readonly scale?: readonly [number, number];
              readonly rotation?: number;
            };
          };
        }
      | undefined
  )?.coordinates?.transform;
  return {
    ox: xf?.offset?.[0] ?? 0,
    oy: xf?.offset?.[1] ?? 0,
    sx: xf?.scale?.[0] ?? 1,
    sy: xf?.scale?.[1] ?? 1,
    rot: xf?.rotation ?? 0,
  };
}

export class EcsMaterialVariantsSync {
  private readonly registered = new Set<string>();

  resolve(
    source: KernelSceneSource,
    asset: MaterialAsset,
    isUnlit: boolean,
  ): CustomSurfaceResolution | undefined {
    let featureBits = computeMaterialVariantFeatureBits(asset, isUnlit);
    if (
      !isUnlit &&
      (source as { readonly supportsScene4Bgl?: boolean }).supportsScene4Bgl !== false
    ) {
      featureBits &= ~delegatedWaveETier1VariantMask(asset);
    }
    if (featureBits === 0) return undefined;
    const values = asset.values ?? {};
    // Fast-path single-bit legacy keys for 100% key stability when only 1 modifier bit is active.
    if (countSetBits(featureBits) === 1) {
      return this.resolveSingleFeatureBit(source, asset, values, isUnlit, featureBits);
    }
    return this.resolveComposedFeatureBits(source, asset, isUnlit, featureBits);
  }

  private resolveSingleFeatureBit(
    source: KernelSceneSource,
    asset: MaterialAsset,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
    isUnlit: boolean,
    bit: number,
  ): CustomSurfaceResolution | undefined {
    if (bit === MATERIAL_VARIANT_FEATURE_BITS.stencil) {
      const meta = extractMaterialStencilMeta(asset);
      return meta === undefined ? undefined : this.resolveStencilVariant(source, isUnlit, meta);
    }
    if (bit === MATERIAL_VARIANT_FEATURE_BITS.depthBias) {
      const ds = extractMaterialDepthBiasDesc(asset);
      return ds === undefined ? undefined : this.resolveDepthBiasVariant(source, isUnlit, ds);
    }
    if (isUnlit) {
      return this.resolveUnlitVariant(source, values);
    }
    if (bit === MATERIAL_VARIANT_FEATURE_BITS.triplanar) {
      return this.resolveTriplanar(source, values, readScalar(values.triplanarSpace, 0));
    }
    if (bit === MATERIAL_VARIANT_FEATURE_BITS.objectNormal) {
      return this.resolveObjectNormal(source);
    }
    if (bit === MATERIAL_VARIANT_FEATURE_BITS.diffuseTransmission) {
      return this.resolveDiffuseTransmission(source, values);
    }
    if (bit === MATERIAL_VARIANT_FEATURE_BITS.parallax) {
      return this.resolveParallax(source, asset, values);
    }
    if (bit === MATERIAL_VARIANT_FEATURE_BITS.vertexDisplacement) {
      return this.resolveVertexDisplacement(source, asset, values);
    }
    return undefined;
  }

  private resolveComposedFeatureBits(
    source: KernelSceneSource,
    asset: MaterialAsset,
    isUnlit: boolean,
    featureBits: number,
  ): CustomSurfaceResolution | undefined {
    const plan = buildComposedVariantPlan(asset, isUnlit, featureBits);
    const baseSig = `ecs.variant:composed:0x${featureBits.toString(16)}:${plan.isUnlit ? 'u' : 'p'}:${plan.isSkinned ? 1 : 0}:${plan.depthStateSig}`;
    const colorKey = baseSig;
    const fsEntry = plan.hasVertexDisp ? 'fs_opaque' : 'fs_main';
    if (!this.registered.has(colorKey)) {
      const wgsl = buildKernel4BglCustomSurfaceWgsl({
        skinned: plan.isSkinned,
        extraVec4Count: plan.extraVec4Count,
        unlit: plan.isUnlit,
        ...(plan.hasVertexDisp
          ? {
              extraGroup1BindingsWgsl: VERTEX_DISP_EXTRA_BINDINGS_WGSL,
              fragmentEntryPoint: 'fs_opaque',
            }
          : {}),
        ...(plan.extraVaryings.length > 0 ? { extraVaryings: plan.extraVaryings } : {}),
        ...(plan.vsExtraVaryingsWgsl.length > 0
          ? { vsExtraVaryingsWgsl: plan.vsExtraVaryingsWgsl }
          : {}),
        ...(plan.helperWgsl.length > 0 ? { helperWgsl: plan.helperWgsl } : {}),
        ...(plan.vsDeformWgsl !== undefined ? { vsDeformWgsl: plan.vsDeformWgsl } : {}),
        fsSurfaceWgsl: plan.fsSurfaceWgsl,
      });
      const res = source.registerCustomShader(colorKey, wgsl, {
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: fsEntry,
        ...(plan.isSkinned ? { skinned: true } : {}),
        ...(plan.depthStencil !== undefined ? { depthStencil: plan.depthStencil } : {}),
        ...(plan.hasVertexDisp ? { customMaterialLayout: VERTEX_DISP_LAYOUT } : {}),
      });
      if (!res.ok) return undefined;
      this.registered.add(colorKey);
    }
    const companions = plan.hasVertexDisp
      ? this.registerComposedDispCompanions(source, baseSig, plan)
      : undefined;
    if (plan.hasVertexDisp && companions === undefined) return undefined;
    return {
      customShaderKey: colorKey,
      ...(companions ?? {}),
      ...(plan.isSkinned ? { skinned: true } : {}),
      ...(plan.hasVertexDisp
        ? {
            customTextureParams: [{ binding: 7, name: 'displacementTexture' }],
            customSamplerParams: [{ binding: 8, name: 'displacementTexture' }],
          }
        : {}),
      extraParams: plan.extraParams,
    };
  }

  private registerComposedDepthOnly(
    source: KernelSceneSource,
    key: string,
    wgsl: string,
    isSkinned: boolean,
    isPrepass: boolean,
  ): boolean {
    if (this.registered.has(key)) return true;
    const res = source.registerCustomShader(key, wgsl, {
      vertexEntryPoint: isPrepass ? 'vs_depth_masked' : 'vs_shadow',
      fragmentEntryPoint: isPrepass ? 'fs_depth_masked' : 'fs_shadow',
      ...(isSkinned ? { skinned: true } : {}),
      colorFormats: [],
      customMaterialLayout: VERTEX_DISP_LAYOUT,
      depthStencil: isPrepass
        ? { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' }
        : {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'less-equal',
            depthBias: 0,
            depthBiasSlopeScale: 0,
            depthBiasClamp: 0,
          },
    });
    if (res.ok) this.registered.add(key);
    return res.ok;
  }

  private registerComposedSurfaceCompanion(
    source: KernelSceneSource,
    key: string,
    wgsl: string,
    isSkinned: boolean,
    isFss: boolean,
  ): boolean {
    if (this.registered.has(key)) return true;
    const res = source.registerCustomShader(
      key,
      wgsl,
      isFss
        ? {
            vertexEntryPoint: 'vs_scene_index',
            fragmentEntryPoint: FORWARD_SHADOW_COLOR_ENTRY,
            layoutFamilyId: LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW,
            customMaterialLayout: VERTEX_DISP_LAYOUT,
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: false,
              depthCompare: 'greater-equal',
            },
          }
        : {
            vertexEntryPoint: 'vs_main',
            fragmentEntryPoint: 'fs_gbuffer',
            ...(isSkinned ? { skinned: true } : {}),
            colorFormats: ['rgba16float', 'rg32uint', 'r32uint', 'r32uint', 'r32uint', 'rg32uint'],
            customMaterialLayout: VERTEX_DISP_LAYOUT,
          },
    );
    if (res.ok) this.registered.add(key);
    return res.ok;
  }

  private registerComposedDispCompanions(
    source: KernelSceneSource,
    baseSig: string,
    plan: ComposedVariantPlan,
  ):
    | {
        readonly customShadowShaderKey: KernelResourceKey;
        readonly customDepthPrepassShaderKey?: KernelResourceKey;
        readonly customScreenShadowShaderKey?: KernelResourceKey;
        readonly customDeferredGbufferShaderKey: KernelResourceKey;
      }
    | undefined {
    const depthOpts = {
      skinned: plan.isSkinned,
      extraVec4Count: plan.extraVec4Count,
      extraGroup1BindingsWgsl: VERTEX_DISP_EXTRA_BINDINGS_WGSL,
      helperWgsl: VERTEX_DISPLACEMENT_WGSL,
      ...(plan.vsDeformWgsl !== undefined ? { vsDeformWgsl: plan.vsDeformWgsl } : {}),
    };
    const shadowKey = `${baseSig}:shadow`;
    if (
      !this.registerComposedDepthOnly(
        source,
        shadowKey,
        buildKernel4BglCustomShadowCasterWgsl(depthOpts),
        plan.isSkinned,
        false,
      )
    ) {
      return undefined;
    }
    const prepassKey = `${baseSig}:prepass`;
    const hasPrepass = this.registerComposedDepthOnly(
      source,
      prepassKey,
      buildForwardDepthPrepassCustomWgsl(depthOpts),
      plan.isSkinned,
      true,
    );
    const surfOpts = {
      ...depthOpts,
      ...(plan.extraVaryings.length > 0 ? { extraVaryings: plan.extraVaryings } : {}),
      ...(plan.vsExtraVaryingsWgsl.length > 0
        ? { vsExtraVaryingsWgsl: plan.vsExtraVaryingsWgsl }
        : {}),
      ...(plan.helperWgsl.length > 0 ? { helperWgsl: plan.helperWgsl } : {}),
      fsSurfaceWgsl: plan.fsSurfaceWgsl,
    };
    let fssKey: string | undefined;
    if (!plan.isSkinned && plan.extraVaryings.length === 0) {
      const candidate = `${baseSig}:fss`;
      if (
        this.registerComposedSurfaceCompanion(
          source,
          candidate,
          buildForwardScreenShadowReceiverWgsl(surfOpts),
          false,
          true,
        )
      ) {
        fssKey = candidate;
      }
    }
    const gbufKey = `${baseSig}:gbuf`;
    if (
      !this.registerComposedSurfaceCompanion(
        source,
        gbufKey,
        buildKernel4BglCustomDeferredGbufferWgsl(surfOpts),
        plan.isSkinned,
        false,
      )
    ) {
      return undefined;
    }
    return {
      customShadowShaderKey: shadowKey,
      ...(hasPrepass ? { customDepthPrepassShaderKey: prepassKey } : {}),
      ...(fssKey !== undefined ? { customScreenShadowShaderKey: fssKey } : {}),
      customDeferredGbufferShaderKey: gbufKey,
    };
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

  private ensureVertexDisplacementCompanionShaders(
    source: KernelSceneSource,
    isSkinned: boolean,
    gbufKey: string,
  ):
    | { readonly depthPrepassKey: string; readonly screenShadowKey: string | undefined }
    | undefined {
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
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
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
    return { depthPrepassKey, screenShadowKey };
  }

  private resolveVertexDisplacement(
    source: KernelSceneSource,
    asset: MaterialAsset,
    values: Readonly<Record<string, MaterialValue | null | undefined>>,
  ): CustomSurfaceResolution | undefined {
    const scale = readScalar(values.displacementScale, 1);
    const bias = readScalar(values.displacementBias, 0);
    const { ox, oy, sx, sy, rot } = readDisplacementUvTransform(values.displacementTexture);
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
    const companions = this.ensureVertexDisplacementCompanionShaders(source, isSkinned, gbufKey);
    if (!companions) return undefined;
    const { depthPrepassKey, screenShadowKey } = companions;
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
