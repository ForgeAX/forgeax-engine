import { createMaterialArtifactDigest } from '@forgeax/engine-pack/material-cook';
import type {
  ActiveMediumSurfaceArtifactCore,
  Kernel4BglCustomSurfaceOptions,
  KernelAssetBridgeRegistryLike,
  KernelCustomMaterialLayoutEntry,
  ShaderSourceProviderLike,
} from '@forgeax/engine-render-kernel';
import { buildKernel4BglCustomSurfaceWgsl } from '@forgeax/engine-render-kernel';
import {
  createMaterialProgramArtifactReceipt,
  PLANAR_REFLECTION_WGSL,
  RENDER_WGSL_ASSETS,
  retainMaterialRuntimeArtifact,
} from '@forgeax/engine-shader';
import {
  deriveMaterialDynamicInputLayout,
  type MaterialAsset,
  type MaterialDynamicInputSchema,
} from '@forgeax/engine-types';

const PLANAR_FUNCS_START = PLANAR_REFLECTION_WGSL.indexOf('const PLANAR_GLOSSY_MAX_TAPS');
const STRIPPED_PLANAR_REFLECTION_WGSL =
  PLANAR_FUNCS_START >= 0
    ? PLANAR_REFLECTION_WGSL.slice(PLANAR_FUNCS_START).trim()
    : PLANAR_REFLECTION_WGSL.replace(/^\s*#define_import_path\s+[^\n]*\n?/, '');
export const MEDIUM_OPAQUE_DEPTH_BINDING = 10;
export const MEDIUM_DYN_RECORDS_BINDING = 11;
export const MEDIUM_FRAME_UNIFORM_BINDING = 12;
export const MEDIUM_DYN_RANGES_BINDING = 13;
export const MEDIUM_PLANAR_TEXTURE_BINDING = 15;
export const MEDIUM_PLANAR_UNIFORM_BINDING = 16;
export const MEDIUM_EXTRA_GROUP1_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: MEDIUM_OPAQUE_DEPTH_BINDING, visibility: 'fragment', kind: 'texture-depth-2d' },
  {
    binding: MEDIUM_DYN_RECORDS_BINDING,
    visibility: 'fragment',
    kind: 'read-only-storage-buffer',
  },
  { binding: MEDIUM_FRAME_UNIFORM_BINDING, visibility: 'fragment', kind: 'uniform-buffer' },
  {
    binding: MEDIUM_DYN_RANGES_BINDING,
    visibility: 'fragment',
    kind: 'read-only-storage-buffer',
  },
  { binding: MEDIUM_PLANAR_TEXTURE_BINDING, visibility: 'fragment', kind: 'texture-2d' },
  { binding: MEDIUM_PLANAR_UNIFORM_BINDING, visibility: 'fragment', kind: 'uniform-buffer' },
];
export const MEDIUM_EXTRA_GROUP1_WGSL = RENDER_WGSL_ASSETS['ecs/medium-surface/medium-extra-group1']
  .replaceAll('__FX_RTPL_0__', String(MEDIUM_OPAQUE_DEPTH_BINDING))
  .replaceAll('__FX_RTPL_1__', String(MEDIUM_DYN_RECORDS_BINDING))
  .replaceAll('__FX_RTPL_2__', String(MEDIUM_FRAME_UNIFORM_BINDING))
  .replaceAll('__FX_RTPL_3__', String(MEDIUM_DYN_RANGES_BINDING))
  .replaceAll('__FX_RTPL_4__', String(MEDIUM_PLANAR_TEXTURE_BINDING))
  .replaceAll('__FX_RTPL_5__', String(MEDIUM_PLANAR_UNIFORM_BINDING));
interface MediumSurfaceAssetShape {
  readonly surface?: {
    readonly model?: string | undefined;
    readonly module?: string | undefined;
    readonly version?: number | undefined;
    readonly dynamicInput?: MaterialDynamicInputSchema | undefined;
  };
  readonly passes?: readonly {
    readonly program?: {
      readonly module?: string | undefined;
      readonly moduleSlots?: Readonly<Record<string, string>> | undefined;
    };
  }[];
}
export function isSingleLayerMediumMaterialAsset(asset: MaterialAsset): boolean {
  const shaped = asset as unknown as MediumSurfaceAssetShape;
  if (shaped.surface?.model === 'single-layer-medium') return true;
  const passMod = shaped.passes?.[0]?.program?.module;
  return (
    passMod === 'forgeax::single-layer-medium' ||
    passMod === 'forgeax_material::single-layer-medium'
  );
}
export function readSingleLayerMediumModuleName(asset: MaterialAsset): string | undefined {
  const shaped = asset as unknown as MediumSurfaceAssetShape;
  const direct = shaped.surface?.module;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const slot = shaped.passes?.[0]?.program?.moduleSlots?.surface;
  if (typeof slot === 'string' && slot.length > 0) return slot;
  return undefined;
}
function wgslTypeForDynamicField(type: string): {
  readonly wgslType: string;
  readonly zero: string;
  readonly scalarCount: number;
  readonly scalarKind: 'f32' | 'u32' | 'i32';
} {
  switch (type) {
    case 'i32':
      return { wgslType: 'i32', zero: '0', scalarCount: 1, scalarKind: 'i32' };
    case 'u32':
      return { wgslType: 'u32', zero: '0u', scalarCount: 1, scalarKind: 'u32' };
    case 'vec2':
    case 'vec2<f32>':
      return {
        wgslType: 'vec2<f32>',
        zero: 'vec2<f32>(0.0)',
        scalarCount: 2,
        scalarKind: 'f32',
      };
    case 'vec3':
    case 'vec3<f32>':
      return {
        wgslType: 'vec3<f32>',
        zero: 'vec3<f32>(0.0)',
        scalarCount: 3,
        scalarKind: 'f32',
      };
    case 'vec4':
    case 'vec4<f32>':
      return {
        wgslType: 'vec4<f32>',
        zero: 'vec4<f32>(0.0)',
        scalarCount: 4,
        scalarKind: 'f32',
      };
    default:
      return { wgslType: 'f32', zero: '0.0', scalarCount: 1, scalarKind: 'f32' };
  }
}
function wgslReadScalarWord(wordExpr: string, kind: 'f32' | 'u32' | 'i32'): string {
  if (kind === 'u32') return wordExpr;
  if (kind === 'i32') return `bitcast<i32>(${wordExpr})`;
  return `bitcast<f32>(${wordExpr})`;
}
export function buildMediumDynamicInputStubWgsl(asset: MaterialAsset, rawWgsl: string): string {
  const dyn = (asset as unknown as MediumSurfaceAssetShape).surface?.dynamicInput;
  const name = dyn?.name;
  const fields = dyn?.fields;
  if (
    dyn === undefined ||
    typeof name !== 'string' ||
    name.length === 0 ||
    !Array.isArray(fields) ||
    fields.length === 0
  ) {
    return '';
  }
  if (rawWgsl.includes(`fn read_${name}(`)) return '';
  const structName = `_FxDynRecord_${name}`;
  const derived = deriveMaterialDynamicInputLayout(dyn);
  if (derived.ok) {
    const strideWords = Math.max(1, derived.value.stride >> 2);
    const structFields: string[] = [];
    const readArgs: string[] = [];
    for (const field of derived.value.fields) {
      const mapped = wgslTypeForDynamicField(field.type);
      structFields.push(`  ${field.name}: ${mapped.wgslType},`);
      const wordOff = field.offset >> 2;
      if (mapped.scalarCount === 1) {
        readArgs.push(wgslReadScalarWord(`s_dyn_records[_base + ${wordOff}u]`, mapped.scalarKind));
      } else {
        const comps: string[] = [];
        for (let c = 0; c < mapped.scalarCount; c++) {
          comps.push(
            wgslReadScalarWord(`s_dyn_records[_base + ${wordOff + c}u]`, mapped.scalarKind),
          );
        }
        readArgs.push(`${mapped.wgslType}(${comps.join(', ')})`);
      }
    }
    return RENDER_WGSL_ASSETS['ecs/medium-surface/comps']
      .replaceAll('__FX_RTPL_0__', String(structName))
      .replaceAll('__FX_RTPL_1__', String(structFields.join('\n')))
      .replaceAll('__FX_RTPL_2__', String(name))
      .replaceAll('__FX_RTPL_3__', String(structName))
      .replaceAll('__FX_RTPL_4__', String(strideWords))
      .replaceAll('__FX_RTPL_5__', String(structName))
      .replaceAll(
        '__FX_RTPL_6__',
        String(derived.value.fields.map((f) => wgslTypeForDynamicField(f.type).zero).join(', ')),
      )
      .replaceAll('__FX_RTPL_7__', String(structName))
      .replaceAll('__FX_RTPL_8__', String(readArgs.join(', ')));
  }
  const structFields: string[] = [];
  const zeroArgs: string[] = [];
  for (const f of fields) {
    const mapped = wgslTypeForDynamicField(f.type);
    structFields.push(`  ${f.name}: ${mapped.wgslType},`);
    zeroArgs.push(mapped.zero);
  }
  return RENDER_WGSL_ASSETS['ecs/medium-surface/mapped']
    .replaceAll('__FX_RTPL_0__', String(structName))
    .replaceAll('__FX_RTPL_1__', String(structFields.join('\n')))
    .replaceAll('__FX_RTPL_2__', String(name))
    .replaceAll('__FX_RTPL_3__', String(structName))
    .replaceAll('__FX_RTPL_4__', String(structName))
    .replaceAll('__FX_RTPL_5__', String(zeroArgs.join(', ')));
}
const SINGLE_LAYER_MEDIUM_V1_PREAMBLE_WGSL =
  RENDER_WGSL_ASSETS['ecs/medium-surface/single-layer-medium-v1-preamble'];
const SINGLE_LAYER_MEDIUM_V2_PREAMBLE_WGSL =
  RENDER_WGSL_ASSETS['ecs/medium-surface/single-layer-medium-v2-preamble'];
const MEDIUM_OPTICAL_HELPERS_WGSL = RENDER_WGSL_ASSETS['ecs/medium-surface/medium-optical-helpers'];
export function buildSingleLayerMedium4BglOptions(input: {
  readonly isV2: boolean;
  readonly extraVec4Count: number;
  readonly timeExpr: string;
  readonly helperBodyWgsl: string;
  readonly extraGroup1BindingsWgsl?: string | undefined;
  readonly forwardExtras?: boolean | undefined;
}): Kernel4BglCustomSurfaceOptions {
  const preamble = input.isV2
    ? SINGLE_LAYER_MEDIUM_V2_PREAMBLE_WGSL
    : SINGLE_LAYER_MEDIUM_V1_PREAMBLE_WGSL;
  const combinedExtraBindings =
    input.extraGroup1BindingsWgsl !== undefined && input.extraGroup1BindingsWgsl.length > 0
      ? `${input.extraGroup1BindingsWgsl}\n${MEDIUM_EXTRA_GROUP1_WGSL}`
      : MEDIUM_EXTRA_GROUP1_WGSL;
  const inputTail = input.isV2
    ? ',\n    in.pos,\n    _slm_center_dist,\n    _slm_center_valid'
    : '';
  const v2PostWgsl = input.isV2
    ? `  _slm_trans_col = mix(_slm_trans_col + _slm_out.transmissionEmission, _slm_out.transmissionTint, clamp(_slm_out.transmissionTintWeight, 0.0, 1.0));
  _slm_fresnel = _slm_fresnel * clamp(_slm_out.reflectionStrength, 0.0, 1.0);
  let _slm_foam_light = _slm_med_diffuse + (0.5 * max(dot(_slm_n, _slm_light_dir), 0.0) + 0.3) * _slm_sun_col;
  let _slm_foam_tint = _slm_out.foamColor * _slm_foam_light;
  let _slm_foam_col = mix(_slm_trans_col, _slm_foam_tint, _slm_foam_cov);
  let _slm_half = normalize(_slm_light_dir + _slm_view);
  let _slm_ndotv = max(dot(_slm_n, _slm_view), 0.00002);
  let _slm_a = max(_slm_rough * _slm_rough, 0.002);
  let _slm_a2 = _slm_a * _slm_a;
  let _slm_nh = max(dot(_slm_n, _slm_half), 0.0);
  let _slm_den = 1.0 + (_slm_a2 - 1.0) * _slm_nh * _slm_nh;
  let _slm_dist = _slm_a2 / (3.141592654 * _slm_den * _slm_den);
  let _slm_f0_v2 = pow((_slm_ior - 1.0) / (_slm_ior + 1.0), 2.0);
  let _slm_schlick = _slm_f0_v2 + (1.0 - _slm_f0_v2) * pow(1.0 - max(dot(_slm_half, _slm_view), 0.0), 5.0);
  let _slm_spec = _slm_dist * _slm_schlick / (4.0 * _slm_ndotv + 0.1);
  let _slm_sparkle = pow(max(dot(reflect(-_slm_view, _slm_n), _slm_light_dir), 0.0), 2400.0) * _slm_out.glintStrength;
  let _slm_glint = min((_slm_spec + _slm_sparkle) * _slm_out.sunSpecular, _slm_out.sunSpecularMax) * (1.0 - _slm_foam_cov) * _slm_sun_col;
  let _slm_nl = dot(_slm_n, _slm_light_dir);
  let _slm_wrap = 0.35 + 0.65 * (0.5 + 0.5 * _slm_nl);
  let _slm_sss = max(0.0, _slm_out.waveHeight + 1.5) * pow(max(dot(_slm_light_dir, -_slm_view), 0.0), 4.0) * pow(0.5 - 0.5 * _slm_nl, 3.0);
  let _slm_near_sc = 0.25 * _slm_ndotv * _slm_ndotv;
  let _slm_body = (_slm_wrap * _slm_out.bodyDiffuse + (_slm_sss * _slm_out.sssStrength + _slm_near_sc) * vec3<f32>(0.6, 1.5, 1.1)) * _slm_out.bodyAlbedo * (vec3<f32>(1.0) - _slm_trans) * (1.0 - _slm_fresnel) * (1.0 - _slm_foam_cov) * _slm_sun_col;
  let _slm_shaded = _slm_foam_col * (1.0 - _slm_fresnel) + _slm_reflection * _slm_fresnel + _slm_glint + _slm_body + _slm_out.emission * (1.0 - _slm_foam_cov);`
    : `  let _slm_foam_tint = vec3<f32>(0.9, 0.95, 1.0);
  let _slm_foam_col = mix(_slm_trans_col, _slm_foam_tint, _slm_foam_cov);
  let _slm_nf = fwidth(_slm_n);
  let _slm_glint = _slm_sun_glint(_slm_n, _slm_view, _slm_light_dir, _slm_rough, dot(_slm_nf, _slm_nf)) * _slm_fresnel * _slm_sun_col * (1.0 - _slm_foam_cov);
  let _slm_shaded = _slm_foam_col * (1.0 - _slm_fresnel) + _slm_reflection * _slm_fresnel + _slm_glint;`;
  const fsSurfaceWgsl = /* wgsl */ `
  let _slm_view = _slm_view_dir(in.world_pos);
  let _slm_range_len = arrayLength(&s_dyn_ranges);
  var _slm_range = vec4<u32>(0u, 0u, 0u, 0u);
  if (_slm_range_len > 0u && in.medium_obj_idx < _slm_range_len) {
    let _slm_r_row = s_dyn_ranges[in.medium_obj_idx];
    if (_slm_r_row.w != 0u) {
      _slm_range = _slm_r_row;
    }
  }
  if (_slm_range.w == 0u && u_medium_frame.range_meta.w == 2u) {
    _slm_range = u_medium_frame.range_meta;
  }
  let _slm_frame_time = select(${input.timeExpr}, u_medium_frame.frame_meta.x, u_medium_frame.range_meta.w != 0u);
  let _slm_bg_dim_i = vec2<i32>(textureDimensions(t_scene_backdrop));
  let _slm_bg_dim = max(vec2<f32>(_slm_bg_dim_i), vec2<f32>(1.0, 1.0));
  let _slm_depth_dim_i = vec2<i32>(textureDimensions(t_opaque_depth, 0));
  let _slm_depth_dim = max(vec2<f32>(_slm_depth_dim_i), vec2<f32>(1.0, 1.0));
  let _slm_center_uv = clamp(in.pos.xy / _slm_bg_dim, vec2<f32>(0.0), vec2<f32>(1.0));
  let _slm_center_px = clamp(vec2<i32>(floor(in.pos.xy)), vec2<i32>(0), _slm_bg_dim_i - vec2<i32>(1));
  let _slm_center_dpx = clamp(vec2<i32>(floor(_slm_center_uv * _slm_depth_dim)), vec2<i32>(0), _slm_depth_dim_i - vec2<i32>(1));
  let _slm_center_d = textureLoad(t_opaque_depth, _slm_center_dpx, 0);
  let _slm_plane_n = normalize(geom_n);
  var _slm_center_valid = _slm_center_d > 0.0 && _slm_center_d < 1.0;
  var _slm_center_dist = _SLM_SKY_MISS_DISTANCE;
  if (_slm_center_valid) {
    let _slm_center_ep = _slm_reconstruct_world(_slm_center_uv, _slm_center_d);
    if (dot(_slm_center_ep - in.world_pos, _slm_plane_n) > _SLM_NEAREST_DEPTH_EPSILON) {
      _slm_center_valid = false;
    } else {
      _slm_center_dist = length(_slm_center_ep - in.world_pos);
    }
  }
  let _slm_in = SingleLayerMediumSurfaceInput(
    in.local_pos,
    in.world_pos,
    _slm_plane_n,
    in.world_t,
    _slm_view,
    mat_uv,
    mat_uv,
    mat_uv,
    mat_uv,
    mat_uv,
    mat_uv,
    mat_uv,
    mat_uv,
    vec4<f32>(v_col, 1.0),
    is_front,
    _slm_frame_time,
    _slm_range.z,
    _slm_range.x,
    _slm_range.y${inputTail}
  );
  let _slm_out = evaluate_surface(_slm_in);
  if (_slm_out.coverage <= 0.0) {
    discard;
  }
  let _slm_n_len = length(_slm_out.normalWS);
  let _slm_raw_n = select(_slm_plane_n, _slm_out.normalWS / _slm_n_len, _slm_n_len > 1e-5);
  let _slm_n = select(_slm_raw_n, -_slm_raw_n, !is_front);
  let _slm_ior = max(_slm_out.ior, 1.0001);
  let _slm_rough = clamp(_slm_out.roughness, 0.04, 1.0);
  let _slm_foam_cov = clamp(_slm_out.foam, 0.0, 1.0);
  let _slm_sky_miss = clamp(select(_SLM_SKY_MISS_DISTANCE, _slm_out.maxDistanceMeters, _slm_out.maxDistanceMeters > 0.0 && _slm_out.maxDistanceMeters < 1e30), 0.001, 100000.0);
  let _slm_refr_dir = refract(-_slm_view, _slm_n, 1.0 / _slm_ior);
  let _slm_travel = select(_slm_n, normalize(_slm_refr_dir), length(_slm_refr_dir) > 1e-6);
  var _slm_distort = vec2<f32>(0.0);
  if (_slm_center_valid) {
    _slm_distort = _slm_travel.xy * clamp(min(_slm_center_dist, _slm_sky_miss) * 0.01, 0.0, 0.08);
  }
  let _slm_sample_uv = clamp(_slm_center_uv + _slm_distort, vec2<f32>(0.0), vec2<f32>(1.0));
  let _slm_sample_px = clamp(vec2<i32>(floor(_slm_sample_uv * _slm_bg_dim)), vec2<i32>(0), _slm_bg_dim_i - vec2<i32>(1));
  let _slm_sample_dpx = clamp(vec2<i32>(floor(_slm_sample_uv * _slm_depth_dim)), vec2<i32>(0), _slm_depth_dim_i - vec2<i32>(1));
  let _slm_sample_d = textureLoad(t_opaque_depth, _slm_sample_dpx, 0);
  var _slm_sample_valid = _slm_sample_d > 0.0 && _slm_sample_d < 1.0;
  var _slm_sample_dist = _slm_sky_miss;
  if (_slm_sample_valid) {
    let _slm_sample_ep = _slm_reconstruct_world(_slm_sample_uv, _slm_sample_d);
    if (dot(_slm_sample_ep - in.world_pos, _slm_plane_n) > _SLM_NEAREST_DEPTH_EPSILON) {
      _slm_sample_valid = false;
    } else {
      _slm_sample_dist = min(length(_slm_sample_ep - in.world_pos), _slm_sky_miss);
    }
  }
  let _slm_inv_exp = 1.0 / max(u_view.camera_pos_exposure.w, 1e-4);
  var _slm_path_len = _slm_sky_miss;
  var _slm_bg_rgb = vec3<f32>(0.0);
  if (_slm_sample_valid) {
    _slm_path_len = _slm_sample_dist;
    _slm_bg_rgb = textureLoad(t_scene_backdrop, _slm_sample_px, 0).rgb * _slm_inv_exp;
  } else if (_slm_center_valid) {
    _slm_path_len = min(_slm_center_dist, _slm_sky_miss);
    _slm_bg_rgb = textureLoad(t_scene_backdrop, _slm_center_px, 0).rgb * _slm_inv_exp;
  }
  let _slm_sigma_s = max(_slm_out.scattering, vec3<f32>(0.0));
  let _slm_sigma_t = max(max(_slm_out.absorption, vec3<f32>(0.0)) + _slm_sigma_s, vec3<f32>(0.0));
  let _slm_trans = exp(-_slm_sigma_t * _slm_path_len);
  var _slm_light_dir = vec3<f32>(0.0, 1.0, 0.0);
  var _slm_sun_col = vec3<f32>(0.0);
  let _slm_lcount = min(u_view.light_meta.x, 32u);
  for (var _li: u32 = 0u; _li < _slm_lcount; _li = _li + 1u) {
    let _lt = s_lights[_li];
    if (_lt.flags_meta.x == 0u) {
      let _dl = length(_lt.direction_intensity.xyz);
      _slm_light_dir = select(vec3<f32>(0.0, 1.0, 0.0), -_lt.direction_intensity.xyz / _dl, _dl > 1e-6);
      _slm_sun_col = _lt.color_outer_cos.rgb * _lt.direction_intensity.w;
      break;
    }
  }
  let _slm_phase_g = clamp(_slm_out.phaseG, -0.95, 0.95);
  let _slm_phase_cos = dot(_slm_light_dir, -_slm_view);
  let _slm_phase_den = max(1.0 + _slm_phase_g * _slm_phase_g - 2.0 * _slm_phase_g * _slm_phase_cos, 0.0001);
  let _slm_phase = (1.0 - _slm_phase_g * _slm_phase_g) / (12.5663706 * pow(_slm_phase_den, 1.5));
  let _slm_in_scatter = vec3<f32>(
    _slm_single_scatter_integral(_slm_sigma_s.x, _slm_sigma_t.x, _slm_path_len),
    _slm_single_scatter_integral(_slm_sigma_s.y, _slm_sigma_t.y, _slm_path_len),
    _slm_single_scatter_integral(_slm_sigma_s.z, _slm_sigma_t.z, _slm_path_len),
  ) * _slm_phase;
  let _slm_sky_i = max(u_view.sky_color_intensity.w, 0.0);
  let _slm_hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, clamp(0.5 + 0.5 * dot(_slm_n, vec3<f32>(0.0, 1.0, 0.0)), 0.0, 1.0));
  var _slm_med_diffuse = _slm_hemi * _slm_sky_i;
  let _p_eval = eval_view_light_probes(in.world_pos, _slm_n);
  if (_p_eval.w > 0.0) {
    _slm_med_diffuse = mix(_slm_med_diffuse, _p_eval.rgb, _p_eval.w);
  }
  let _slm_direct_light = max(dot(_slm_n, _slm_light_dir), 0.0) * _slm_sun_col;
  let _slm_light = _slm_direct_light + _slm_med_diffuse;
  var _slm_trans_col = _slm_bg_rgb * _slm_trans + _slm_in_scatter * _slm_light;
  var _slm_fresnel = _slm_fresnel_weight(_slm_n, _slm_view, _slm_ior);
  let _slm_planar = samplePlanarReflection(
    planarReflection,
    planarReflectionTexture,
    s_albedo,
    in.world_pos,
    _slm_n,
    _slm_view,
    _slm_rough,
  );
  var _slm_sky_refl = vec3<f32>(0.0);
  if (u_view.env_meta.x > 0.0) {
    let _slm_r = reflect(-_slm_view, _slm_n);
    _slm_sky_refl = textureSampleLevel(t_env_cube, s_env_cube, _slm_r, _slm_rough * max(u_view.env_meta.y, 0.0)).rgb * u_view.env_meta.x;
  } else if (_slm_sky_i > 0.0) {
    let _slm_refl_y = reflect(-_slm_view, _slm_n).y;
    _slm_sky_refl = mix(u_view.ground_color_bias.rgb * 0.35, u_view.sky_color_intensity.rgb, smoothstep(-0.08, 0.45, _slm_refl_y)) * _slm_sky_i;
  }
  let _slm_reflection = _slm_planar.rgb + _slm_sky_refl * (1.0 - _slm_planar.a);
${v2PostWgsl}
  base = max(_slm_shaded, vec3<f32>(0.0));
  alpha = clamp(_slm_out.coverage, 0.0, 1.0);
`;
  return {
    skinned: false,
    unlit: true,
    forwardExtras: input.forwardExtras,
    extraVec4Count: input.extraVec4Count,
    extraGroup1BindingsWgsl: combinedExtraBindings,
    extraVaryings: [{ name: 'medium_obj_idx', type: 'u32', interpolate: 'flat' }],
    vsExtraVaryingsWgsl: '  out.medium_obj_idx = u32(max(obj.params1.w, 0.0) + 0.5);',
    helperWgsl: `${STRIPPED_PLANAR_REFLECTION_WGSL}\n${preamble}\n${MEDIUM_OPTICAL_HELPERS_WGSL}\n${input.helperBodyWgsl}`,
    fsSurfaceWgsl,
  };
}

export function compileSingleLayerMedium4BglShader(
  asset: MaterialAsset,
  rawWgsl: string,
  opts?: {
    readonly isV2?: boolean | undefined;
    readonly extraVec4Count?: number | undefined;
    readonly timeExpr?: string | undefined;
    readonly paramsStructWgsl?: string | undefined;
    readonly extraGroup1BindingsWgsl?: string | undefined;
    readonly forwardExtras?: boolean | undefined;
  },
): string {
  const stub = buildMediumDynamicInputStubWgsl(asset, rawWgsl);
  const prefix = opts?.paramsStructWgsl ? `${opts.paramsStructWgsl}\n` : '';
  return buildKernel4BglCustomSurfaceWgsl(
    buildSingleLayerMedium4BglOptions({
      isV2:
        opts?.isV2 ??
        (rawWgsl.includes('SingleLayerMediumOutputV2') ||
          rawWgsl.includes('single_layer_medium_surface_v2')),
      extraVec4Count: opts?.extraVec4Count ?? 4,
      timeExpr: opts?.timeExpr ?? 'u_view.view_time.x',
      helperBodyWgsl: `${prefix}${stub}${rawWgsl}`,
      extraGroup1BindingsWgsl: opts?.extraGroup1BindingsWgsl,
      forwardExtras: opts?.forwardExtras,
    }),
  );
}

export function registerCompiledSurfaceArtifactInCloud(
  reg: KernelAssetBridgeRegistryLike | undefined,
  materialKey: number,
  wgsl: string,
  templateIdentity: string,
  surfaceModule: string,
  isMedium: boolean,
): ActiveMediumSurfaceArtifactCore | undefined {
  if (!reg) return undefined;
  const bytes = new TextEncoder().encode(wgsl);
  const digest = createMaterialArtifactDigest(bytes);
  const artifactKey = `kernel-surface:${templateIdentity}:${digest.slice(0, 16)}`;
  const receipt = createMaterialProgramArtifactReceipt({
    schema: [],
    directEntry: 'vs_main',
    vertexInputs: [
      { semantic: 'position', location: 0, format: 'float32x3' },
      { semantic: 'normal', location: 1, format: 'float32x3' },
      { semantic: 'uv', location: 2, format: 'float32x2' },
      { semantic: 'tangent', location: 3, format: 'float32x4' },
    ],
  });
  const artRegistry = (
    reg as {
      readonly materialArtifactRegistry?: {
        get?(k: string): unknown;
        register?(art: unknown): void;
      };
    }
  ).materialArtifactRegistry;
  if (artRegistry?.get && artRegistry.register && artRegistry.get(artifactKey) === undefined) {
    artRegistry.register(
      retainMaterialRuntimeArtifact({
        key: artifactKey,
        bytes,
        digest,
        metadata: {
          module: surfaceModule,
          templateIdentity,
          templatePass: isMedium ? 'color' : 'forward',
          paramSchema: [],
          abi: receipt,
          receipt,
        },
      }),
    );
  }
  const shaderReg = reg.shaderRegistry as
    | (ShaderSourceProviderLike & {
        materialArtifactDeclaration?(id: string): unknown;
        installMaterialArtifactBytes?(
          id: string,
          entry: {
            readonly bytes: Uint8Array;
            readonly digest: string;
            readonly paramSchema: readonly [];
            readonly receipt: unknown;
          },
        ): void;
      })
    | undefined;
  if (
    shaderReg?.installMaterialArtifactBytes &&
    !shaderReg.materialArtifactDeclaration?.(artifactKey)
  ) {
    try {
      shaderReg.installMaterialArtifactBytes(artifactKey, {
        bytes,
        digest,
        paramSchema: [],
        receipt,
      });
    } catch {
      // Ignore if already installed by an earlier revision.
    }
  }
  return {
    materialKey,
    materialHandle: materialKey,
    wgsl,
    specializationKey: artifactKey,
    receiptIdentity: receipt.receiptIdentity,
    receiptGeneration: receipt.generation,
  };
}
