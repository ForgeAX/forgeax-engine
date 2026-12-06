// UE5 SingleLayerWaterShading-aligned 4-BGL WGSL lowering for `surface: { model: 'single-layer-medium' }`
// (`forgeax_material::single_layer_medium_surface_v1` and `_v2`) on `KernelStandardSceneRenderer`.

import type { Kernel4BglCustomSurfaceOptions } from '@forgeax/engine-render-kernel';
import type { MaterialAsset } from '@forgeax/engine-types';

interface MediumSurfaceAssetShape {
  readonly surface?: {
    readonly model?: string | undefined;
    readonly module?: string | undefined;
    readonly version?: number | undefined;
    readonly dynamicInput?: {
      readonly name?: string | undefined;
      readonly fields?: readonly { readonly name: string; readonly type: string }[] | undefined;
    };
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

function wgslZeroExprForDynamicField(type: string): {
  readonly wgslType: string;
  readonly zero: string;
} {
  switch (type) {
    case 'i32':
      return { wgslType: 'i32', zero: '0' };
    case 'u32':
      return { wgslType: 'u32', zero: '0u' };
    case 'vec2':
    case 'vec2<f32>':
      return { wgslType: 'vec2<f32>', zero: 'vec2<f32>(0.0)' };
    case 'vec3':
    case 'vec3<f32>':
      return { wgslType: 'vec3<f32>', zero: 'vec3<f32>(0.0)' };
    case 'vec4':
    case 'vec4<f32>':
      return { wgslType: 'vec4<f32>', zero: 'vec4<f32>(0.0)' };
    default:
      return { wgslType: 'f32', zero: '0.0' };
  }
}

export function buildMediumDynamicInputStubWgsl(asset: MaterialAsset, rawWgsl: string): string {
  const dyn = (asset as unknown as MediumSurfaceAssetShape).surface?.dynamicInput;
  const name = dyn?.name;
  const fields = dyn?.fields;
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    !Array.isArray(fields) ||
    fields.length === 0
  ) {
    return '';
  }
  if (rawWgsl.includes(`fn read_${name}(`)) return '';
  const structName = `_FxDynRecord_${name}`;
  const structFields: string[] = [];
  const zeroArgs: string[] = [];
  for (const f of fields) {
    const mapped = wgslZeroExprForDynamicField(f.type);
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

export function buildSingleLayerMedium4BglOptions(input: {
  readonly isV2: boolean;
  readonly extraVec4Count: number;
  readonly timeExpr: string;
  readonly helperBodyWgsl: string;
  readonly extraGroup1BindingsWgsl?: string | undefined;
}): Kernel4BglCustomSurfaceOptions {
  const preamble = input.isV2
    ? SINGLE_LAYER_MEDIUM_V2_PREAMBLE_WGSL
    : SINGLE_LAYER_MEDIUM_V1_PREAMBLE_WGSL;
  const inputTail = input.isV2 ? ',\n    in.pos,\n    12.0,\n    true' : '';
  const v2PostWgsl = input.isV2
    ? `  let _slm_foam_col = max(_slm_out.foamColor, vec3<f32>(0.0));
  let _slm_extra_em = max(_slm_out.emission, vec3<f32>(0.0)) + max(_slm_out.transmissionEmission, vec3<f32>(0.0));
  let _slm_tint = mix(vec3<f32>(1.0), max(_slm_out.transmissionTint, vec3<f32>(0.0)), clamp(_slm_out.transmissionTintWeight, 0.0, 1.0));`
    : `  let _slm_foam_col = vec3<f32>(0.92, 0.95, 0.98);
  let _slm_extra_em = vec3<f32>(0.0);
  let _slm_tint = vec3<f32>(1.0);`;

  const fsSurfaceWgsl = /* wgsl */ `
  let _slm_view = normalize(u_view.camera_pos_exposure.xyz - in.world_pos);
  let _slm_in = SingleLayerMediumSurfaceInput(
    in.local_pos,
    in.world_pos,
    geom_n,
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
    ${input.timeExpr},
    0u,
    0u,
    0u${inputTail}
  );
  let _slm_out = evaluate_surface(_slm_in);
  let _slm_n_len = length(_slm_out.normalWS);
  n = select(geom_n, _slm_out.normalWS / _slm_n_len, _slm_n_len > 1e-5);
  let _slm_foam_cov = clamp(_slm_out.foam, 0.0, 1.0);
  roughness = clamp(mix(_slm_out.roughness, 0.42, _slm_foam_cov), 0.045, 1.0);
  metallic = 0.0;
  let _slm_ior = max(_slm_out.ior, 1.0);
  let _slm_f = (_slm_ior - 1.0) / (_slm_ior + 1.0);
  let _slm_f0 = _slm_f * _slm_f;
  let _slm_ndotv = clamp(dot(n, _slm_view), 0.02, 1.0);
  let _slm_fresnel = _slm_f0 + (1.0 - _slm_f0) * pow(1.0 - _slm_ndotv, 5.0);
  let _slm_max_d = max(_slm_out.maxDistanceMeters, 0.0);
  let _slm_d_opt = min(_slm_max_d, max(2.5, min(_slm_max_d * 0.12, 18.0)) / max(_slm_ndotv, 0.16));
  let _slm_sigma_s = max(_slm_out.scattering, vec3<f32>(0.0));
  let _slm_sigma_t = max(_slm_out.absorption, vec3<f32>(0.0)) + _slm_sigma_s;
  let _slm_trans = exp(-_slm_sigma_t * _slm_d_opt);
  let _slm_scatter_int = clamp(
    _slm_sigma_s * (vec3<f32>(1.0) - _slm_trans) / max(_slm_sigma_t, vec3<f32>(1e-4)),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  let _slm_phase_g = clamp(_slm_out.phaseG, -0.95, 0.95);
${v2PostWgsl}
  let _slm_bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop)), vec2<f32>(1.0, 1.0));
  let _slm_bg_uv = clamp(in.pos.xy / _slm_bg_dim, vec2<f32>(0.001), vec2<f32>(0.999));
  let _slm_n_delta = n - geom_n;
  let _slm_if_str = clamp((_slm_ior - 1.0) / 0.333, 0.0, 1.5);
  let _slm_refr_uv = clamp(_slm_bg_uv + _slm_n_delta.xz * 0.035 * _slm_if_str, vec2<f32>(0.001), vec2<f32>(0.999));
  let _slm_bg_rgb = textureSampleLevel(t_scene_backdrop, s_env_cube, _slm_refr_uv, 0.0).rgb;
  let _slm_inv_exp = 1.0 / max(u_view.camera_pos_exposure.w, 1e-4);
  let _slm_transmitted = _slm_bg_rgb * _slm_inv_exp * _slm_trans * _slm_tint * (1.0 - _slm_fresnel) * (1.0 - _slm_foam_cov);
  let _slm_no_ibl = select(0.0, 1.0, u_view.env_meta.x <= 0.0);
  let _slm_sky_i = max(u_view.sky_color_intensity.w, 0.0) * _slm_no_ibl;
  let _slm_refl_y = reflect(-_slm_view, n).y;
  let _slm_sky_refl = mix(
    u_view.ground_color_bias.rgb * 0.35,
    u_view.sky_color_intensity.rgb,
    smoothstep(-0.08, 0.45, _slm_refl_y),
  ) * _slm_sky_i * _slm_fresnel * (1.0 - _slm_foam_cov);
  let _slm_sky_scat = _slm_scatter_int * (u_view.sky_color_intensity.rgb * _slm_sky_i * 0.35) * (1.0 - _slm_fresnel) * (1.0 - _slm_foam_cov);
  base = _slm_foam_col * _slm_foam_cov;
  emissive = _slm_transmitted + _slm_sky_refl + _slm_sky_scat + _slm_extra_em;
  alpha = clamp(_slm_out.coverage, 0.0, 1.0);
`;

  const fsSpecularOverrideWgsl = /* wgsl */ `  f0_dielectric = vec3<f32>(_slm_f0);
  spec_f90 = 1.0;
  f0 = mix(f0_dielectric, vec3<f32>(0.04), _slm_foam_cov);`;

  // UE5 SingleLayerWaterCommon.ush Schlick phase function on refracted view ray
  const fsDirectLightingDeltaWgsl = /* wgsl */ `      let _slm_refr = refract(-v, n, 1.0 / max(_slm_ior, 1.001));
      let _slm_k = 1.55 * _slm_phase_g - 0.55 * _slm_phase_g * _slm_phase_g * _slm_phase_g;
      let _slm_cos = dot(l, _slm_refr);
      let _slm_den = max(1.0 + _slm_k * _slm_cos, 1e-4);
      let _slm_ph = select(0.0, (1.0 - _slm_k * _slm_k) / (4.0 * PI * _slm_den * _slm_den), dot(_slm_refr, _slm_refr) > 0.0);
      direct = direct + _slm_scatter_int * (radiance * _slm_ph) * (1.0 - _slm_fresnel) * (1.0 - _slm_foam_cov);`;

  // UE5 SingleLayerWaterShading.ush isotropic 1/4 diffuse sky scattering
  const fsIndirectLightingWgsl = /* wgsl */ `    indirect_diffuse = indirect_diffuse + _slm_scatter_int * (env_irr_out * 0.25) * (1.0 - _slm_fresnel) * (1.0 - _slm_foam_cov);`;

  return {
    skinned: false,
    extraVec4Count: input.extraVec4Count,
    ...(input.extraGroup1BindingsWgsl === undefined
      ? {}
      : { extraGroup1BindingsWgsl: input.extraGroup1BindingsWgsl }),
    helperWgsl: `${preamble}\n${input.helperBodyWgsl}`,
    fsSurfaceWgsl,
    fsSpecularOverrideWgsl,
    fsDirectLightingDeltaWgsl,
    fsIndirectLightingWgsl,
  };
}
