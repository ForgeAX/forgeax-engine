// Single-Layer-Medium 4-BGL WGSL lowering for `surface: { model: 'single-layer-medium' }`
// (`forgeax_material::single_layer_medium_surface_v1` and `_v2`) on `KernelStandardSceneRenderer`.
// Consumes `PLANAR_REFLECTION_WGSL` directly from `@forgeax/engine-shader` (single WGSL authority)
// and implements exact Beer-Lambert optical transmission, Henyey-Greenstein single scattering,
// Schlick Fresnel, dynamic input storage buffer reading, and hardware opaque-depth reconstruction.

import type {
  Kernel4BglCustomSurfaceOptions,
  KernelCustomMaterialLayoutEntry,
} from '@forgeax/engine-render-kernel';
import { PLANAR_REFLECTION_WGSL } from '@forgeax/engine-shader';
import {
  deriveMaterialDynamicInputLayout,
  type MaterialAsset,
  type MaterialDynamicInputSchema,
} from '@forgeax/engine-types';

// `KERNEL_PBR_BINDINGS_BODY` already declares `struct PlanarReflectionUniform`; strip the
// duplicate struct header so only the sampling helpers are spliced into custom medium shaders.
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

export const MEDIUM_EXTRA_GROUP1_WGSL = /* wgsl */ `
@group(1) @binding(${MEDIUM_OPAQUE_DEPTH_BINDING}) var t_opaque_depth: texture_depth_2d;
@group(1) @binding(${MEDIUM_DYN_RECORDS_BINDING}) var<storage, read> s_dyn_records: array<u32>;
struct MediumFrameUniform {
  inv_view_proj: mat4x4<f32>,
  // x: frameTime, y: isOrtho (0 or 1), z: viewportWidth, w: viewportHeight
  frame_meta: vec4<f32>,
  // x: defaultRangeStart, y: defaultRangeCount, z: defaultInstanceIndex, w: hasDynamicInput
  range_meta: vec4<u32>,
};
@group(1) @binding(${MEDIUM_FRAME_UNIFORM_BINDING}) var<uniform> u_medium_frame: MediumFrameUniform;
@group(1) @binding(${MEDIUM_DYN_RANGES_BINDING}) var<storage, read> s_dyn_ranges: array<vec4<u32>>;
@group(1) @binding(${MEDIUM_PLANAR_TEXTURE_BINDING}) var planarReflectionTexture: texture_2d<f32>;
@group(1) @binding(${MEDIUM_PLANAR_UNIFORM_BINDING}) var<uniform> planarReflection: PlanarReflectionUniform;
`;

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
    return /* wgsl */ `struct ${structName} {
${structFields.join('\n')}
};
fn read_${name}(_idx: u32) -> ${structName} {
  let _stride = ${strideWords}u;
  let _len = arrayLength(&s_dyn_records);
  if (_len < _stride) {
    return ${structName}(${derived.value.fields.map((f) => wgslTypeForDynamicField(f.type).zero).join(', ')});
  }
  let _max_idx = (_len / _stride) - 1u;
  let _base = min(_idx, _max_idx) * _stride;
  return ${structName}(${readArgs.join(', ')});
}
`;
  }
  const structFields: string[] = [];
  const zeroArgs: string[] = [];
  for (const f of fields) {
    const mapped = wgslTypeForDynamicField(f.type);
    structFields.push(`  ${f.name}: ${mapped.wgslType},`);
    zeroArgs.push(mapped.zero);
  }
  return `struct ${structName} {\n${structFields.join('\n')}\n};\nfn read_${name}(_idx: u32) -> ${structName} {\n  return ${structName}(${zeroArgs.join(', ')});\n}\n`;
}

const SINGLE_LAYER_MEDIUM_V1_PREAMBLE_WGSL = /* wgsl */ `
struct SingleLayerMediumSurfaceInput {
  positionOS: vec3<f32>,
  positionWS: vec3<f32>,
  geometricNormalWS: vec3<f32>,
  tangentWS: vec4<f32>,
  viewDirectionWS: vec3<f32>,
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  uv2: vec2<f32>,
  uv3: vec2<f32>,
  uv4: vec2<f32>,
  uv5: vec2<f32>,
  uv6: vec2<f32>,
  uv7: vec2<f32>,
  vertexColor: vec4<f32>,
  frontFacing: bool,
  frameTime: f32,
  instanceIndex: u32,
  eventRangeStart: u32,
  eventRangeCount: u32,
};

struct SingleLayerMediumSurfaceData {
  normalWS: vec3<f32>,
  roughness: f32,
  coverage: f32,
  foam: f32,
  absorption: vec3<f32>,
  scattering: vec3<f32>,
  ior: f32,
  phaseG: f32,
  maxDistanceMeters: f32,
};
`;

const SINGLE_LAYER_MEDIUM_V2_PREAMBLE_WGSL = /* wgsl */ `
struct SingleLayerMediumSurfaceInput {
  positionOS: vec3<f32>,
  positionWS: vec3<f32>,
  geometricNormalWS: vec3<f32>,
  tangentWS: vec4<f32>,
  viewDirectionWS: vec3<f32>,
  uv0: vec2<f32>,
  uv1: vec2<f32>,
  uv2: vec2<f32>,
  uv3: vec2<f32>,
  uv4: vec2<f32>,
  uv5: vec2<f32>,
  uv6: vec2<f32>,
  uv7: vec2<f32>,
  vertexColor: vec4<f32>,
  frontFacing: bool,
  frameTime: f32,
  instanceIndex: u32,
  eventRangeStart: u32,
  eventRangeCount: u32,
  pixelPosition: vec4<f32>,
  backgroundDistanceMeters: f32,
  backgroundValid: bool,
};

struct SingleLayerMediumSurfaceData {
  normalWS: vec3<f32>,
  roughness: f32,
  coverage: f32,
  foam: f32,
  absorption: vec3<f32>,
  scattering: vec3<f32>,
  ior: f32,
  phaseG: f32,
  maxDistanceMeters: f32,
  emission: vec3<f32>,
  foamColor: vec3<f32>,
  bodyAlbedo: vec3<f32>,
  bodyDiffuse: f32,
  waveHeight: f32,
  sssStrength: f32,
  glintStrength: f32,
  sunSpecular: f32,
  sunSpecularMax: f32,
  reflectionStrength: f32,
  transmissionEmission: vec3<f32>,
  transmissionTint: vec3<f32>,
  transmissionTintWeight: f32,
};
`;

const MEDIUM_OPTICAL_HELPERS_WGSL = /* wgsl */ `
const _SLM_SKY_MISS_DISTANCE: f32 = 1000.0;
const _SLM_NEAREST_DEPTH_EPSILON: f32 = 0.0005;

fn _slm_one_minus_exp_neg(x: f32) -> f32 {
  let safeX = max(x, 0.0);
  if (safeX < 0.001) {
    let x2 = safeX * safeX;
    return safeX * (1.0 - safeX * 0.5 + x2 / 6.0 - safeX * x2 / 24.0);
  }
  return 1.0 - exp(-safeX);
}

fn _slm_single_scatter_integral(sigmaS: f32, sigmaT: f32, dist: f32) -> f32 {
  let safeS = max(sigmaS, 0.0);
  let safeD = max(dist, 0.0);
  let ext = max(sigmaT, 0.0);
  if (ext <= 0.0) {
    return safeS * safeD;
  }
  return safeS * _slm_one_minus_exp_neg(ext * safeD) / ext;
}

fn _slm_fresnel_weight(normal: vec3<f32>, viewDir: vec3<f32>, ior: f32) -> f32 {
  let f = (ior - 1.0) / (ior + 1.0);
  let f0 = f * f;
  return clamp(f0 + (1.0 - f0) * pow(1.0 - max(dot(normal, viewDir), 0.0), 5.0), 0.0, 1.0);
}

fn _slm_sun_glint(
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  lightDir: vec3<f32>,
  roughness: f32,
  footprintVariance: f32,
) -> f32 {
  let mirrored = reflect(-lightDir, normal);
  let cosine = max(dot(mirrored, viewDir), 0.0);
  let shininess = clamp(2.0 / (roughness * roughness + footprintVariance) - 2.0, 1.0, 1000.0);
  return 0.5 * pow(cosine, shininess);
}

fn _slm_reconstruct_world(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let world = u_medium_frame.inv_view_proj * clip;
  return world.xyz / max(abs(world.w), 1e-30);
}

fn _slm_view_dir(worldPos: vec3<f32>) -> vec3<f32> {
  if (u_medium_frame.frame_meta.y >= 0.5) {
    let nearH = u_medium_frame.inv_view_proj * vec4<f32>(0.0, 0.0, 1.0, 1.0);
    let farH = u_medium_frame.inv_view_proj * vec4<f32>(0.0, 0.0, 0.5, 1.0);
    let nearW = nearH.xyz / max(abs(nearH.w), 1e-30);
    let farW = farH.xyz / max(abs(farH.w), 1e-30);
    return normalize(nearW - farW);
  }
  return normalize(u_view.camera_pos_exposure.xyz - worldPos);
}
`;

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
  let _slm_dist = _slm_a2 / (3.14159265359 * _slm_den * _slm_den);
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
