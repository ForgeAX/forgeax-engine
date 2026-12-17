import {
  ALPHA_HASH_WGSL,
  APPROXIMATE_DIRECT_DFG_WGSL,
  BRDF_SUN_DISC_WGSL,
  DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
  ENVIRONMENT_MULTI_SCATTERING_WGSL,
  EVAL_DISTANCE_ATTENUATION_WGSL,
  IBL_BOX_PROJECT_WGSL,
  PHYSICAL_IRIDESCENCE_WGSL,
  PIPELINE_WGSL_ASSETS,
  PMREM_ARRAY_SAMPLING_WGSL,
  STANDARD_TONEMAP_CORE_WGSL,
  STANDARD_TRANSMISSION_WGSL,
  skinDualQuaternionWgsl,
  TBN_NORMAL_BUMP_WGSL,
} from '@forgeax/engine-shader';
import {
  KERNEL_LTC_CORE_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  kernelLtcRectAreaWgsl,
  kernelReverseZTypedShadowWgsl,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
} from './ltc-planar-wgsl.js';
import type {
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelStandardLightInput,
  KernelSurfaceMaterialInput,
} from './types.js';

export {
  KERNEL_LTC_CORE_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  kernelLtcRectAreaWgsl,
  kernelReverseZTypedShadowWgsl,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
};

// Shared shader programs and vertex input layouts for the desktop and Standard pipelines.

// Each pipeline owns its descriptor arrays, including the public Standard layouts.
export function standardVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 48,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
      ],
    },
  ];
}

export function skinnedVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 80,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
        { shaderLocation: 5, offset: 64, format: 'float32x4' },
      ],
    },
  ];
}

export function debugLineVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 28,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x4' },
      ],
    },
  ];
}

export const KERNEL_FULLSCREEN_OUTPUT = PIPELINE_WGSL_ASSETS['shared_shaders/001'];

export const KERNEL_FULLSCREEN_VERTEX = PIPELINE_WGSL_ASSETS['shared_shaders/002'];

export const KERNEL_FULLSCREEN_TRIANGLE = /* wgsl */ `${KERNEL_FULLSCREEN_OUTPUT}
${KERNEL_FULLSCREEN_VERTEX}`;

const KERNEL_VIEW_FIELDS = /* wgsl */ `  view_proj: mat4x4<f32>,
  cascade_vp: array<mat4x4<f32>, 4>,
  cascade_splits: vec4<f32>,
  cascade_atlas_rect: array<vec4<f32>, 4>,
  camera_pos_exposure: vec4<f32>,
  sky_color_intensity: vec4<f32>,
  ground_color_bias: vec4<f32>,
  light_meta: vec4<u32>,
  shadow_atlas_meta: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
  fog_params2: vec4<f32>,`;

export function fogModeToCode(mode: KernelStandardFogInput['mode'] | undefined): number {
  if (mode === 'exp') return 1;
  if (mode === 'exp2') return 2;
  return mode === 'linear' ? 3 : 0;
}

/** CPU writer for the shared prefix of both ViewUniform shader layouts. */
export class KernelViewUniform {
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly bytes: Uint8Array;

  constructor(byteLength = 2048) {
    const buffer = new ArrayBuffer(byteLength);
    this.f32 = new Float32Array(buffer);
    this.u32 = new Uint32Array(buffer);
    this.bytes = new Uint8Array(buffer);
  }

  begin(camera: Pick<KernelStandardCameraInput, 'viewProj' | 'position' | 'exposure'>): void {
    const f = this.f32;
    f.fill(0);
    f.set(camera.viewProj);
    f[100] = camera.position[0];
    f[101] = camera.position[1];
    f[102] = camera.position[2];
    f[103] = camera.exposure ?? 1;
  }

  cascade(index: number, vp: Float32Array | undefined): void {
    const base = 16 + index * 16;
    if (vp) this.f32.set(vp, base);
    else this.f32[base] = this.f32[base + 5] = this.f32[base + 10] = this.f32[base + 15] = 1;
  }

  cascadeSplits(
    shadowLight: KernelStandardLightInput | undefined,
    camera?: KernelStandardCameraInput | undefined,
  ): void {
    const f = this.f32;
    const camNear = Math.max(0.01, camera?.near ?? 0.1);
    const camFar = Math.max(camNear + 1, camera?.far ?? 1000);
    const nearSplit = Math.max(camNear, shadowLight?.shadowNear ?? camNear);
    const maxDist = Math.min(Math.max(nearSplit + 1, shadowLight?.shadowDistance ?? 24), camFar);
    const splitLambda = shadowLight?.splitLambda;
    const cascadeCount = Math.max(1, Math.min(4, shadowLight?.cascadeCount ?? 4));
    for (let c = 0; c < 3; c++) {
      const frac = Math.min(1, (c + 1) / cascadeCount);
      if (splitLambda !== undefined && Number.isFinite(splitLambda)) {
        const lam = Math.max(0, Math.min(1, splitLambda));
        const logSplit = nearSplit * (maxDist / nearSplit) ** frac;
        const uniSplit = nearSplit + frac * (maxDist - nearSplit);
        f[80 + c] = lam * logSplit + (1 - lam) * uniSplit;
      } else {
        f[80 + c] = maxDist * frac;
      }
    }
    f[83] = Math.max(0, Math.min(0.5, shadowLight?.cascadeBlend ?? 0));
  }

  atlas(tiled: boolean, inverseSize: number, z: number, w: number): void {
    const f = this.f32;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = tiled ? (c & 1) * 0.5 : 0;
      f[base + 1] = tiled ? (c >> 1) * 0.5 : 0;
      f[base + 2] = tiled ? 0.5 : 1;
      f[base + 3] = tiled ? 0.5 : 1;
    }
    f[116] = f[117] = inverseSize;
    f[118] = z;
    f[119] = w;
  }

  atlasGrid(cols: number, rows: number, invW: number, invH: number): void {
    const f = this.f32;
    const cSafe = Math.max(1, cols);
    const rSafe = Math.max(1, rows);
    const wScale = 1 / cSafe;
    const hScale = 1 / rSafe;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = (c % cSafe) * wScale;
      f[base + 1] = Math.floor(c / cSafe) * hScale;
      f[base + 2] = wScale;
      f[base + 3] = hScale;
    }
    f[116] = invW;
    f[117] = invH;
    f[118] = cSafe;
    f[119] = rSafe;
  }

  skylight(
    sky: readonly [number, number, number],
    intensity: number,
    ground: readonly [number, number, number],
    bias: number,
    direction: readonly [number, number, number] = [0, 1, 0],
  ): void {
    const f = this.f32;
    f[104] = sky[0];
    f[105] = sky[1];
    f[106] = sky[2];
    f[107] = intensity;
    f[108] = ground[0];
    f[109] = ground[1];
    f[110] = ground[2];
    f[111] = bias;
    f[129] = direction[0];
    f[130] = direction[1];
    f[131] = direction[2];
  }

  lights(count: number, shadow: boolean, shadowIndex: number, cascadeCount: number): void {
    this.u32[112] = count;
    this.u32[113] = shadow ? 1 : 0;
    this.u32[114] = shadowIndex;
    this.u32[115] = cascadeCount;
  }

  fog(fog?: KernelStandardFogInput): void {
    const f = this.f32;
    f[120] = fog?.color[0] ?? 0;
    f[121] = fog?.color[1] ?? 0;
    f[122] = fog?.color[2] ?? 0;
    f[123] = fogModeToCode(fog?.mode);
    f[124] = fog?.density ?? 0.02;
    f[125] = fog?.heightFalloff ?? 0;
    f[126] = fog?.near ?? 10;
    f[127] = fog?.far ?? 100;
    f[128] = fog?.maxOpacity ?? 1;
  }
}

export const KERNEL_STANDARD_VIEW_UNIFORM = PIPELINE_WGSL_ASSETS['shared_shaders/003'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_VIEW_FIELDS),
);

export function kernelWgslInlineSsrHelper(samplerIdent: string): string {
  return PIPELINE_WGSL_ASSETS['shared_shaders/004'].replaceAll(
    '__FX_TPL_0__',
    String(samplerIdent),
  );
}

export const KERNEL_WGSL_DIRECT_OUTPUT_ENCODE = PIPELINE_WGSL_ASSETS[
  'shared_shaders/005'
].replaceAll('__FX_TPL_0__', String(STANDARD_TONEMAP_CORE_WGSL));

export const KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES = PIPELINE_WGSL_ASSETS['shared_shaders/006'];

export const KERNEL_SCENE_OBJECT = PIPELINE_WGSL_ASSETS['shared_shaders/007'];

function packIridescence24Bit(input: KernelSurfaceMaterialInput): number {
  const iorByte =
    Math.round(Math.min(1, Math.max(0, (input.iridescenceIor ?? 1.3) - 1.0)) * 255) & 0xff;
  const maxByte =
    Math.round(Math.min(2040, Math.max(0, input.iridescenceThicknessMax ?? 400)) / 8) & 0xff;
  const minByte =
    Math.round(Math.min(2040, Math.max(0, input.iridescenceThicknessMin ?? 100)) / 8) & 0xff;
  return (iorByte | (maxByte << 8) | (minByte << 16)) >>> 0;
}

function resolveDefaultSheen(input: KernelSurfaceMaterialInput): number {
  if (input.sheen !== undefined) return input.sheen;
  const sc = input.sheenColor;
  return sc !== undefined && (sc[0] > 0 || sc[1] > 0 || sc[2] > 0) ? 1 : 0;
}

function writeKernelPhysicalUniform(out: Float32Array, input: KernelSurfaceMaterialInput): void {
  out[15] = resolveDefaultSheen(input);
  if (out.length < 32) return;
  out[24] = input.clearcoat ?? 0;
  out[25] = input.clearcoatRoughness ?? 0;
  out[26] = input.sheenRoughness ?? 1;
  out[27] = input.ior ?? 1.5;
  out[28] = input.sheenColor?.[0] ?? 0;
  out[29] = input.sheenColor?.[1] ?? 0;
  out[30] = input.sheenColor?.[2] ?? 0;
  out[31] = input.transmission ?? 0;
  if (out.length < 36) return;
  out[32] = input.anisotropy ?? input.anisotropyStrength ?? 0;
  out[33] = input.anisotropyRotation ?? 0;
  out[34] = input.specularIntensity ?? 1;
  out[35] = input.bumpScale ?? 0;
  if (out.length < 40) return;
  out[36] = input.specularColor?.[0] ?? 1;
  out[37] = input.specularColor?.[1] ?? 1;
  out[38] = input.specularColor?.[2] ?? 1;
  out[39] = input.iridescence ?? (input.shadingModel === 'iridescence' ? 1 : 0);
  if (out.length >= 76) writeKernelTransmissionUniform(out, input);
}

function writeKernelTransmissionUniform(
  out: Float32Array,
  input: KernelSurfaceMaterialInput,
): void {
  out[68] = input.thickness ?? 0;
  const attenDist = input.attenuationDistance;
  out[69] = attenDist !== undefined && Number.isFinite(attenDist) && attenDist > 0 ? attenDist : 0;
  out[70] = input.transmissionTextureScale ?? 1;
  out[71] = input.thicknessTextureScale ?? 1;
  out[72] = input.attenuationColor?.[0] ?? 1;
  out[73] = input.attenuationColor?.[1] ?? 1;
  out[74] = input.attenuationColor?.[2] ?? 1;
  out[75] = packIridescence24Bit(input);
}

export function writeKernelMaterialUniform(
  out: Float32Array,
  input: KernelSurfaceMaterialInput,
  transparent: boolean,
  hasNormalMap: boolean,
  extraFlags = 0,
): void {
  out[0] = input.baseColor[0];
  out[1] = input.baseColor[1];
  out[2] = input.baseColor[2];
  out[3] = input.baseColor[3];
  out[4] = input.roughness ?? 0.5;
  out[5] = input.metallic ?? 0;
  out[6] = input.alphaCutoff ?? 0.5;
  out[7] =
    (transparent ? 1 : 0) |
    (input.alphaMode === 'mask' ? 2 : 0) |
    (hasNormalMap ? 4 : 0) |
    extraFlags;
  out[8] = input.emissive?.[0] ?? 0;
  out[9] = input.emissive?.[1] ?? 0;
  out[10] = input.emissive?.[2] ?? 0;
  out[11] = input.occlusionStrength ?? 1;
  out[12] = input.normalScale ?? 1;
  out[13] = out[14] = 0;
  writeKernelPhysicalUniform(out, input);
}

export const KERNEL_STANDARD_MATERIAL_UNIFORM = PIPELINE_WGSL_ASSETS['shared_shaders/008'];

export const KERNEL_MATERIAL_CLIP_HELPER = PIPELINE_WGSL_ASSETS['shared_shaders/009'];

// Vertex-only Reverse-Z depth=0.0 fullscreen triangle for clearing individual dirty tiles in a
// persistent shadow map without wiping cached neighbor layers or tiles.
export const WGSL_KERNEL_SHADOW_TILE_CLEAR = PIPELINE_WGSL_ASSETS['shared_shaders/010'];

const KERNEL_PBR_BINDINGS_BODY = PIPELINE_WGSL_ASSETS['shared_shaders/011']
  .replaceAll('__FX_TPL_0__', String(KERNEL_SCENE_OBJECT))
  .replaceAll('__FX_TPL_1__', String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL));

const KERNEL_POINT_SHADOW_BINDING = PIPELINE_WGSL_ASSETS['shared_shaders/012'];

const KERNEL_SKIN_BINDING = PIPELINE_WGSL_ASSETS['shared_shaders/013'];

export function kernelPbrBindings(
  skinned: boolean,
  extraVec4Count?: number,
  pointShadow = true,
): string {
  const matStruct =
    extraVec4Count !== undefined && extraVec4Count > 0
      ? PIPELINE_WGSL_ASSETS['shared_shaders/014'].replaceAll(
          '__FX_TPL_0__',
          String(extraVec4Count),
        )
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const pointB = pointShadow ? KERNEL_POINT_SHADOW_BINDING : '';
  const skinB = skinned ? KERNEL_SKIN_BINDING : '';
  return `${matStruct}\n${KERNEL_PBR_BINDINGS_BODY}${pointB}${skinB}`;
}

export const KERNEL_STANDARD_TRANSMISSION_WGSL = STANDARD_TRANSMISSION_WGSL;

export const KERNEL_REFLECTION_PROBE_ARRAY_WGSL = PIPELINE_WGSL_ASSETS['shared_shaders/015']
  .replaceAll('__FX_TPL_0__', String(PMREM_ARRAY_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_1__', String(IBL_BOX_PROJECT_WGSL));

export const KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL =
  PIPELINE_WGSL_ASSETS['shared_shaders/016'];

export const KERNEL_WGSL_PERTURB_NORMAL_ARB = PIPELINE_WGSL_ASSETS['shared_shaders/017'].replaceAll(
  '__FX_TPL_0__',
  String(TBN_NORMAL_BUMP_WGSL),
);

export const KERNEL_WGSL_IBL_MULTISCATTER = ENVIRONMENT_MULTI_SCATTERING_WGSL;

export const KERNEL_WGSL_IBL_ENERGY_COMP = PIPELINE_WGSL_ASSETS['shared_shaders/018']
  .replaceAll('__FX_TPL_0__', String(KERNEL_WGSL_IBL_MULTISCATTER))
  .replaceAll('__FX_TPL_1__', String(APPROXIMATE_DIRECT_DFG_WGSL));

export const KERNEL_WGSL_HDR_GUARD = PIPELINE_WGSL_ASSETS['shared_shaders/019'];

export const KERNEL_WGSL_PBR_BRDF = PIPELINE_WGSL_ASSETS['shared_shaders/020']
  .replaceAll('__FX_TPL_0__', String(PHYSICAL_IRIDESCENCE_WGSL))
  .replaceAll('__FX_TPL_1__', String(BRDF_SUN_DISC_WGSL))
  .replaceAll('__FX_TPL_2__', String(EVAL_DISTANCE_ATTENUATION_WGSL))
  .replaceAll('__FX_TPL_3__', String(KERNEL_LTC_CORE_WGSL));

export function kernelWgslTransformUv(matUniform: string, fnName = 'transform_mat_uv'): string {
  return /* wgsl */ `fn ${fnName}(uv: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(
    ${matUniform}.uv_xform0.x * uv.x + ${matUniform}.uv_xform0.z * uv.y + ${matUniform}.uv_xform1.x,
    ${matUniform}.uv_xform0.y * uv.x + ${matUniform}.uv_xform0.w * uv.y + ${matUniform}.uv_xform1.y,
  );
}`;
}

export function kernelWgslApplyFog(
  viewUniform: string,
  fnName = 'apply_view_fog',
  hasViewMat = false,
): string {
  const mirrorOriginBlock =
    viewUniform === 'u_view'
      ? `  if ((${viewUniform}.view_flags.x & 32u) != 0u) {
    let p_eye = dot(${viewUniform}.clip_plane, vec4<f32>(fog_origin, 1.0));
    let p_surf = dot(${viewUniform}.clip_plane, vec4<f32>(world_pos, 1.0));
    let t_hit = clamp(p_eye / min(p_eye - p_surf, -1e-20), 0.0, 1.0);
    fog_origin = mix(fog_origin, world_pos, t_hit);
  }
`
      : '';
  const distExpr = hasViewMat
    ? `let radial_dist = length(delta);
  let ortho_dist = abs((${viewUniform}.view_mat * vec4<f32>(world_pos, 1.0)).z);
  let dist = select(radial_dist, ortho_dist, ${viewUniform}.clip_meta.w > 0.5);`
    : `let dist = length(delta);`;
  return /* wgsl */ `fn ${fnName}(hdr_in: vec3<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  let fog_mode = u32(max(${viewUniform}.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  var fog_origin = ${viewUniform}.camera_pos_exposure.xyz;
${mirrorOriginBlock}  let delta = world_pos - fog_origin;
  ${distExpr}
  let density = max(${viewUniform}.fog_params1.x, 0.0);
  let falloff = max(${viewUniform}.fog_params1.y, 0.0);
  let f_near = ${viewUniform}.fog_params1.z;
  let f_far = max(${viewUniform}.fog_params1.w, f_near + 0.001);
  let max_op = clamp(${viewUniform}.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let rho = density * exp(clamp(-falloff * fog_origin.y, -60.0, 60.0));
    let t_h = clamp(falloff * delta.y, -60.0, 60.0);
    let h_int = select((1.0 - exp(-t_h)) / t_h, 1.0 - t_h * 0.5 + t_h * t_h / 6.0, abs(t_h) < 0.001);
    fog_f = 1.0 - exp(-clamp(rho * dist * h_int, 0.0, 80.0));
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = clamp(fog_f, 0.0, 1.0) * max_op;
  // UE ExponentialHeightFog & Three.js fog_fragment: additive-blended surfaces fade toward
  // black (hdr_in * (1 - fog_f)) instead of adding fog in-scatter luminance.
  let fog_hdr = select(
    ${viewUniform}.fog_params0.rgb * ${viewUniform}.camera_pos_exposure.w,
    vec3<f32>(0.0),
    is_additive,
  );
  return mix(hdr_in, fog_hdr, fog_f);
}`;
}

export function kernelWgslApplyTransparentAerial(viewUniform: string, fnName: string): string {
  const pvtExpr =
    viewUniform === 'u_view'
      ? `select(vec3<f32>(0.0), ${viewUniform}.translated_world_origin.xyz, ${viewUniform}.subsurface_profile_meta.z != 0u)`
      : `${viewUniform}.translated_world_origin.xyz`;
  return PIPELINE_WGSL_ASSETS['shared_shaders/021']
    .replaceAll('__FX_TPL_0__', String(fnName))
    .replaceAll('__FX_TPL_1__', String(fnName))
    .replaceAll('__FX_TPL_2__', String(fnName))
    .replaceAll('__FX_TPL_3__', String(viewUniform))
    .replaceAll('__FX_TPL_4__', String(viewUniform))
    .replaceAll('__FX_TPL_5__', String(viewUniform))
    .replaceAll('__FX_TPL_6__', String(viewUniform))
    .replaceAll('__FX_TPL_7__', String(pvtExpr))
    .replaceAll('__FX_TPL_8__', String(viewUniform))
    .replaceAll('__FX_TPL_9__', String(viewUniform))
    .replaceAll('__FX_TPL_10__', String(viewUniform))
    .replaceAll('__FX_TPL_11__', String(viewUniform))
    .replaceAll('__FX_TPL_12__', String(viewUniform))
    .replaceAll('__FX_TPL_13__', String(viewUniform))
    .replaceAll('__FX_TPL_14__', String(viewUniform))
    .replaceAll('__FX_TPL_15__', String(viewUniform))
    .replaceAll('__FX_TPL_16__', String(viewUniform))
    .replaceAll('__FX_TPL_17__', String(viewUniform))
    .replaceAll('__FX_TPL_18__', String(viewUniform))
    .replaceAll('__FX_TPL_19__', String(viewUniform))
    .replaceAll('__FX_TPL_20__', String(viewUniform))
    .replaceAll('__FX_TPL_21__', String(viewUniform))
    .replaceAll('__FX_TPL_22__', String(viewUniform))
    .replaceAll('__FX_TPL_23__', String(viewUniform))
    .replaceAll('__FX_TPL_24__', String(viewUniform))
    .replaceAll('__FX_TPL_25__', String(viewUniform))
    .replaceAll('__FX_TPL_26__', String(fnName))
    .replaceAll('__FX_TPL_27__', String(fnName))
    .replaceAll('__FX_TPL_28__', String(fnName))
    .replaceAll('__FX_TPL_29__', String(viewUniform));
}

export const KERNEL_SKIN_INPUTS = PIPELINE_WGSL_ASSETS['shared_shaders/022'];

export const KERNEL_SKIN_MATRIX = /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    var blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
${skinDualQuaternionWgsl(
  [
    's_skin_joints[base_j + u32(joints.x + 0.5)]',
    's_skin_joints[base_j + u32(joints.y + 0.5)]',
    's_skin_joints[base_j + u32(joints.z + 0.5)]',
    's_skin_joints[base_j + u32(joints.w + 0.5)]',
  ],
  'weights',
  (matrix) => `blended = ${matrix};`,
  '    ',
)}
    if (obj.params1.z > 0.5) {
      let blended_aff = mat4x4<f32>(
        vec4<f32>(blended[0].xyz, 0.0), vec4<f32>(blended[1].xyz, 0.0),
        vec4<f32>(blended[2].xyz, 0.0), vec4<f32>(blended[3].xyz, 1.0));
      skin_mat = obj.world * blended_aff;
    } else {
      // Three restores position.w to 1 in mesh space. Correct for that change
      // when applying the world-space joints.
      let translation = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - translation * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - translation * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - translation * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + translation * (1.0 - blended[3].w), 1.0));
    }
  }`;

export function kernelPbrVertex(
  skinned: boolean,
  withVertexColor = false,
  withVertexIndex = false,
): string {
  const transform = skinned ? 'skin_mat' : 'obj.world';
  const tangentBlock = withVertexColor
    ? `  let has_vcolor = tangent.w > 1.5;
  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    out.world_b = cross(out.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    out.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    out.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }`
    : `  let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
  let t_len = length(wt);
  let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
  let t_w = select(1.0, tangent.w, abs(tangent.w) > 0.5) * det_sign;
  out.world_t = vec4<f32>(t_norm, t_w);
  out.world_b = cross(out.world_n, t_norm) * t_w;`;
  return PIPELINE_WGSL_ASSETS['shared_shaders/023']
    .replaceAll(
      '__FX_TPL_0__',
      String(
        withVertexColor
          ? '\n  @location(5) v_color: vec3<f32>,\n  @location(6) world_b: vec3<f32>,'
          : '\n  @location(5) world_b: vec3<f32>,',
      ),
    )
    .replaceAll('__FX_TPL_1__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll(
      '__FX_TPL_2__',
      String(withVertexIndex ? '\n  @builtin(vertex_index) vertex_idx: u32,' : ''),
    )
    .replaceAll('__FX_TPL_3__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_4__', String(transform))
    .replaceAll('__FX_TPL_5__', String(transform))
    .replaceAll('__FX_TPL_6__', String(transform))
    .replaceAll('__FX_TPL_7__', String(transform))
    .replaceAll('__FX_TPL_8__', String(tangentBlock));
}

export const KERNEL_CLUSTER_LOOKUP_WGSL = PIPELINE_WGSL_ASSETS['shared_shaders/024'];

export const KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL = PIPELINE_WGSL_ASSETS['shared_shaders/025'];

/**
 * Replacement for {@link KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL} on an executor whose mesh-scene
 * group carries the light-function atlas and light-modifier bindings (8 to 13). `wgsl` supplies
 * the projection helpers the modulation calls.
 */
export function kernelSceneLightModulationWgsl(wgsl: string): string {
  return PIPELINE_WGSL_ASSETS['shared_shaders/026'].replaceAll('__FX_TPL_0__', String(wgsl));
}

export interface KernelPbrLightingOptions {
  /** Emit Wave D 3-typed-array shadow sampling (`t_shadow_csm`, `t_shadow_spot`, gated `t_shadow_point`) + Heitz 64x64 LTC LUTs. */
  readonly typedShadowArrays?: boolean | undefined;
  /** Include `@group(2) @binding(23) t_shadow_point` cube-array sampling (default `true`). */
  readonly pointShadow?: boolean | undefined;
  /** Use 4-tap manual `textureLoad` bilinear filtering for `64x64 rgba16float` LTC LUTs (`!float16Filterable`). */
  readonly ltcManualBilinear?: boolean | undefined;
  /** Sampler identifier for hardware-filtered LTC LUT lookups (default `'s_env_cube'`). */
  readonly ltcSamplerIdent?: string | undefined;
  /** Use 4-tap manual `textureLoad` compare on `texture_depth_2d_array` for GLES compatibility. */
  readonly manualCompare2dArray?: boolean | undefined;
}

export function kernelPbrLighting(
  compare: 'textureSampleCompareLevel' | 'textureSampleCompare',
  options?: KernelPbrLightingOptions,
): string {
  if (options?.typedShadowArrays === true) {
    const typedShadows = kernelReverseZTypedShadowWgsl({
      compare,
      pointShadow: options.pointShadow !== false,
      manualCompare2dArray: options.manualCompare2dArray === true,
    });
    const ltcWgsl = kernelLtcRectAreaWgsl({
      manualBilinear: options.ltcManualBilinear === true,
      samplerIdent: options.ltcSamplerIdent ?? 's_env_cube',
    });
    const solarWgsl = kernelSolarTransmittanceWgsl('u_view');
    return /* wgsl */ `${KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL}
${typedShadows}
${KERNEL_WGSL_PBR_BRDF}
${ltcWgsl}
${solarWgsl}`;
  }
  return PIPELINE_WGSL_ASSETS['shared_shaders/043']
    .replaceAll('__FX_TPL_0__', String(KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL))
    .replaceAll('__FX_TPL_1__', String(DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL))
    .replaceAll(
      '__FX_TPL_2__',
      String(
        compare === 'textureSampleCompareLevel' ? PIPELINE_WGSL_ASSETS['shared_shaders/027'] : '',
      ),
    )
    .replaceAll('__FX_TPL_3__', String(compare))
    .replaceAll('__FX_TPL_4__', String(compare))
    .replaceAll('__FX_TPL_5__', String(compare))
    .replaceAll('__FX_TPL_6__', String(compare))
    .replaceAll('__FX_TPL_7__', String(compare))
    .replaceAll(
      '__FX_TPL_8__',
      String(
        compare === 'textureSampleCompareLevel'
          ? `  if (filter_profile == 4u || filter_profile == 5u) {
    let lit = shadow_dir_pcss(
      origin_px,
      cascade_idx,
      base_depth,
      grad_px,
      tile_lo_px,
      tile_hi_px,
      world_texel,
      depth_span,
      filter_profile,
    );
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 1u && !use_plane_grad) {
    let lit = ${compare}(t_shadow, s_shadow, (floor(origin_px) + vec2<f32>(0.5)) / atlas_dims, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 7u) {
    let phase = fract(origin_px + vec2<f32>(0.5));
    let base_i = vec2<i32>(floor(origin_px + vec2<f32>(0.5)));
    let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
    let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
    let lo_i = vec2<i32>(tile_lo_px);
    let hi_i = vec2<i32>(tile_hi_px);
    var sum_s = 0.0;
    for (var s = 0u; s < 16u; s = s + 1u) {
      let sx = i32(s & 3u);
      let sy = i32(s >> 2u);
      let tc = clamp(base_i + vec2<i32>(sx - 2, sy - 2), lo_i, hi_i);
      sum_s = sum_s + shadow_dir_point_compare(tc, origin_px, base_depth, grad_px) * wx[sx] * wy[sy];
    }
    return vec2<f32>(sum_s / 9.0, select(0.0, 1.0, in_bounds));
  }
  // Unify profile 1 (1-tap plane), profile 2 (3x3), profile 3 (5x5), projected 5-tap Vogel,
  // and default 5-tap Vogel into one dynamic-bound tap loop so compilers do not unroll 45 copies
  // of the 4-texel bilinear plane-compare body into every caller.
  let transition = max(0.00001, 2.5 * world_texel / max(depth_span, 0.00001));
  let smooth_scale = select(0.0, mix(0.1, 1.0, clamp(abs_nz_sh, 0.0, 1.0)) / transition, projected_receiver);
  let rot = shadow_vogel_rotation(pixel_xy);
  var tap_count: u32 = 5u;
  var grid_side: u32 = 0u;
  var grid_half: i32 = 0;
  var grid_step = texel;
  if (filter_profile == 1u) {
    tap_count = 1u;
  } else if (filter_profile == 2u) {
    tap_count = 9u;
    grid_side = 3u;
    grid_half = 1;
  } else if (filter_profile == 3u) {
    tap_count = 25u;
    grid_side = 5u;
    grid_half = 2;
    grid_step = texel * select(1.0, 0.5, use_plane_grad);
  }
  var sum_t = 0.0;
  for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
    var off = vec2<f32>(0.0);
    if (grid_side > 0u) {
      let gx = i32(ti % grid_side) - grid_half;
      let gy = i32(ti / grid_side) - grid_half;
      off = vec2<f32>(f32(gx), f32(gy)) * grid_step;
    } else if (tap_count > 1u) {
      let pt = SHADOW_VOGEL_OFFSETS[ti];
      off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    }
    let tap_uv = clamp(atlas_uv + off, tile_min_uv, tile_max_uv);
    let pos = tap_uv * atlas_dims - vec2<f32>(0.5);
    let base_p = floor(pos);
    let phase_p = fract(pos);
    let lo_p = clamp(base_p, tile_lo_px, tile_hi_px);
    let hi_p = clamp(base_p + vec2<f32>(1.0), tile_lo_px, tile_hi_px);
    let stored = vec4<f32>(
      textureLoad(t_shadow, vec2<i32>(lo_p), 0),
      textureLoad(t_shadow, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)), 0),
      textureLoad(t_shadow, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)), 0),
      textureLoad(t_shadow, vec2<i32>(hi_p), 0),
    );
    let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
    let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
    let plane = grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y));
    let reference = clamp(vec4<f32>(base_depth) + max(vec4<f32>(0.0), plane), vec4<f32>(0.0), vec4<f32>(1.0));
    let lit_hard = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
    let lit_proj = select(
      clamp(vec4<f32>(1.0) + (reference - stored) * smooth_scale, vec4<f32>(0.0), vec4<f32>(1.0)),
      vec4<f32>(1.0),
      stored <= vec4<f32>(0.0),
    );
    let lit_v = select(lit_hard, lit_proj, smooth_scale > 0.0);
    let weights = vec4<f32>(
      (1.0 - phase_p.x) * (1.0 - phase_p.y),
      phase_p.x * (1.0 - phase_p.y),
      (1.0 - phase_p.x) * phase_p.y,
      phase_p.x * phase_p.y,
    );
    sum_t = sum_t + dot(lit_v, weights);
  }
  return vec2<f32>(sum_t / f32(tap_count), select(0.0, 1.0, in_bounds));`
          : `  if (filter_profile == 1u) {
    let lit = ${compare}(t_shadow, s_shadow, atlas_uv, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  let rot = shadow_vogel_rotation(pixel_xy);
  var sum_v = 0.0;
  for (var vi = 0u; vi < 5u; vi = vi + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[vi];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    let tap_uv = clamp(atlas_uv + off, tile_min_uv, tile_max_uv);
    let plane_dz = dot(grad, (tap_uv - atlas_uv) * inv_rect);
    let tap_d = clamp(base_depth + max(0.0, plane_dz), 0.0, 1.0);
    sum_v = sum_v + ${compare}(t_shadow, s_shadow, tap_uv, tap_d);
  }
  return vec2<f32>(sum_v * 0.2, select(0.0, 1.0, in_bounds));`,
      ),
    )
    .replaceAll('__FX_TPL_9__', String(compare))
    .replaceAll('__FX_TPL_10__', String(compare))
    .replaceAll('__FX_TPL_11__', String(compare))
    .replaceAll('__FX_TPL_12__', String(compare))
    .replaceAll('__FX_TPL_13__', String(compare))
    .replaceAll('__FX_TPL_14__', String(compare))
    .replaceAll('__FX_TPL_15__', String(compare))
    .replaceAll('__FX_TPL_16__', String(compare))
    .replaceAll('__FX_TPL_17__', String(compare))
    .replaceAll('__FX_TPL_18__', String(compare))
    .replaceAll('__FX_TPL_19__', String(KERNEL_WGSL_PBR_BRDF));
}

function buildKernelPunctualShadowWgsl(typedShadowArrays: boolean): string {
  const pointCall = typedShadowArrays
    ? `let p_layer = u32(p_cast.x);
            let p_sh = sample_point_shadow_pcf(p_layer, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias, in.pos.xy);`
    : `let p_slot = u32(p_cast.y);
            let p_sh = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias);`;
  const spotCall = typedShadowArrays
    ? 'let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);'
    : 'let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z);';
  return /* wgsl */ `
      if (atten > 0.0 && in.obj_meta.x != 0u && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        // Reconstruct pixel-center world position from clip depth to match depth-projected
        // screen shadow passes and avoid 4-bit subpixel vertex-snapping drift on software rasterizers.
        let _sh_vp = vec2<f32>(f32(u_view.view_flags.y & 0xffffu), f32((u_view.view_flags.y >> 16u) & 0xffffu));
        let _sh_uv = in.pos.xy / max(_sh_vp, vec2<f32>(1.0));
        let _sh_ndc = vec4<f32>(_sh_uv.x * 2.0 - 1.0, (1.0 - _sh_uv.y) * 2.0 - 1.0, in.pos.z, 1.0);
        let _sh_wh = u_view.inv_view_proj * _sh_ndc;
        let _sh_wp = _sh_wh.xyz / max(abs(_sh_wh.w), 1e-6) * select(-1.0, 1.0, _sh_wh.w >= 0.0);
        let _sh_px_scale = max(length(dpos_dx), length(dpos_dy));
        let _sh_use_px = _sh_vp.x > 0.5 && _sh_vp.y > 0.5 && abs(_sh_wh.w) > 1e-6 && length(_sh_wp - in.world_pos) <= max(_sh_px_scale * 0.25, 1e-4);
        let _sh_world_pos = select(in.world_pos, _sh_wp, _sh_use_px);
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_sh_int = clamp(extra.z, 0.0, 1.0);
            let p_near = max(p_cast.z, 0.02);
            let p_far = max(p_cast.w, p_near + 0.5);
            let p_has_bias = light.direction_intensity.z > 0.5;
            let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
            let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
            ${pointCall}
            atten = atten * mix(1.0, p_sh, p_sh_int);
          }
        } else if (kind == 2u) {
          let spot_slot = spot_shadow_for(i);
          if (spot_slot >= 0) {
            let sp_sh = decode_light_shadow_params(extra);
            ${spotCall}
            if (sp.y > 0.5) {
              atten = atten * mix(1.0, sp.x, sp_sh.x);
            }
          }
        }
      }`;
}

export type KernelForwardScreenMode = 'none' | 'route-a' | 'route-b';

export interface KernelPbrDirectLightingOptions {
  /** Use Wave D 3-typed-array shadow signatures (`t_shadow_csm`, `t_shadow_spot`, gated `t_shadow_point`). */
  readonly typedShadowArrays?: boolean | undefined;
  /** Evaluate RectArea lights with 64x64 Heitz LTC LUTs (`eval_rect_area_ltc_standard`). */
  readonly ltcLuts?: boolean | undefined;
  /** Fused Forward screen-surface consumption mode (`'route-a'` = `fs_forward_sun_shadow`, `'route-b'` = `fs_forward_screen`). */
  readonly forwardScreenMode?: KernelForwardScreenMode | undefined;
  /** Apply per-pixel solar transmittance on primary directional sun when `KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE` is set. */
  readonly solarTransmittance?: boolean | undefined;
}

function buildKernelRectAreaBranchWgsl(
  physical: boolean,
  extendedLights: boolean,
  ltcLuts: boolean,
): string {
  if (!physical || !extendedLights) {
    return `\n    if (kind == 0u) {`;
  }
  const rectCall = ltcLuts
    ? `eval_rect_area_ltc_standard(
        n, v, in.world_pos, base * (1.0 - transmission), f0, spec_f90, roughness, metallic,
        light.position_range.xyz, half_w, half_h, lcol, (light.flags_meta.z & 1u) != 0u,
      )`
    : `eval_rect_area_light(
        n, v, in.world_pos, base * (1.0 - transmission), f0, spec_f90, roughness, metallic, ndotv,
        light.position_range.xyz, half_w, half_h, lcol,
      )`;
  return `
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, in.world_pos)) {
        continue;
      }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = light.extra;
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
      rect_color = ${rectCall};
      if (!any(rect_color > vec3<f32>(0.0))) {
        continue;
      }
    } else if (kind == 0u) {`;
}

function buildKernelDirShadowBranchWgsl(
  localShadows: boolean,
  physical: boolean,
  extendedLights: boolean,
  forwardScreenMode: KernelForwardScreenMode,
): string {
  if (!localShadows) {
    const legacyContact =
      physical && extendedLights
        ? `
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && !is_transparent && in.obj_meta.x != 0u) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }`
        : '';
    return `      if (i == shadow_idx && light.flags_meta.y != 0u) {
        let dir_sh_int = decode_light_shadow_params(light.extra).x;
        atten = mix(1.0, dir_shadow, dir_sh_int);
      } else if (
        in.obj_meta.x != 0u &&
        light.flags_meta.y != 0u &&
        light.flags_meta.z > 0u &&
        u_view.light_meta.y != 0u
      ) {
        let dir_slot = min(light.flags_meta.z - 1u, 3u);
        let dir_sh = decode_light_shadow_params(light.extra);
        let dir_sp = sample_cascade_pcf(dir_slot, in.world_pos, geom_n, in.pos.xy, true, dir_sh.y, dir_sh.z);
        if (dir_sp.y > 0.5) {
          atten = mix(1.0, dir_sp.x, dir_sh.x);
        }
      }${legacyContact}`;
  }
  const primaryCheck =
    forwardScreenMode === 'route-a'
      ? `        if (is_primary_dir && !is_transparent) {
          let dir_sh = decode_light_shadow_params(light.extra);
          atten = mix(1.0, _fsd_sun_shadow, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {`
      : `        if (is_primary_dir || light.flags_meta.z > 0u) {`;
  const contactBlock =
    forwardScreenMode === 'route-b'
      ? `
      if (!contact_applied) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u) {
          atten = atten * _fsd_contact;
        }
      }`
      : forwardScreenMode === 'route-a'
        ? `
      if (!contact_applied) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u && shadow_idx == 0xffffffffu) {
          atten = atten * _fsd_sun_shadow;
        }
      }`
        : physical && extendedLights
          ? `
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && !is_transparent && in.obj_meta.x != 0u) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }`
          : '';
  return `      if (in.obj_meta.x != 0u && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        let is_primary_dir = i == shadow_idx;
${primaryCheck}
          let dir_sh = decode_light_shadow_params(light.extra);
          let dir_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary_dir);
          let d_bias = select(dir_sh.y, u_view.ground_color_bias.w, is_primary_dir);
          let n_bias = select(dir_sh.z, u_view.clip_meta.y, is_primary_dir);
          let d_vis = eval_dir_shadow_unified(
            in.world_pos,
            geom_n,
            cam_dist,
            in.pos.xy,
            is_primary_dir,
            dir_slot,
            d_bias,
            n_bias,
          );
          atten = mix(1.0, d_vis, dir_sh.x);
        }
      }${contactBlock}`;
}

/**
 * Opens the loop over the lights that can reach `position`, declaring `index` and `light`.
 * The body may `continue`; the caller closes the loop with `}`. Lights without a finite range
 * come first in light-table order, then local lights in tree order.
 */
export function kernelLightWalkOpen(index: string, light: string, position: string): string {
  const node = `${index}_node`;
  const next = `${index}_next`;
  const at = `${index}_at`;
  return /* wgsl */ `  var ${next}: u32 = 0u;
  for (var ${at}: u32 = 0u; ${at} != 0xffffffffu; ${at} = ${next}) {
    let ${node} = s_light_tree[${at}];
    let ${node}_in = all(${position} >= ${node}.box_min) && all(${position} <= ${node}.box_max);
    ${next} = select(${node}.skip, ${at} + 1u, ${node}_in && ${node}.light == 0xffffffffu);
    if (${next} <= ${at}) {
      ${next} = 0xffffffffu;
    }
    if (!${node}_in || ${node}.light == 0xffffffffu) {
      continue;
    }
    let ${index} = ${node}.light;
    let ${light} = s_lights[${index}];`;
}

// The geometry and normal inputs have been sampled by the material fragment.
export function kernelPbrDirectLighting(
  localShadows: boolean,
  extendedLights = false,
  physical = false,
  clustered = false,
  options?: KernelPbrDirectLightingOptions,
): string {
  const typedShadowArrays = options?.typedShadowArrays === true;
  const ltcLuts = options?.ltcLuts === true;
  const forwardScreenMode = options?.forwardScreenMode ?? 'none';
  const solarTransmittance = options?.solarTransmittance === true;
  const punctualShadowBlock = localShadows ? buildKernelPunctualShadowWgsl(typedShadowArrays) : '';
  const rectAreaBranch = buildKernelRectAreaBranchWgsl(physical, extendedLights, ltcLuts);
  const dirShadowBranch = buildKernelDirShadowBranchWgsl(
    localShadows,
    physical,
    extendedLights,
    forwardScreenMode,
  );
  const solarModBlock = solarTransmittance
    ? `
      if ((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE}u) != 0u) {
        dir_solar_trans = kernel_eval_solar_transmittance(in.world_pos, l);
      }`
    : '';
  const decayBlock = extendedLights
    ? `      let extra = light.extra;
      let decay = extra.y;
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);`
    : `      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, 2.0, 1e-4);`;
  const spotBlock = extendedLights
    ? `        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);`
    : `        let inner_cos = min(1.0, outer_cos + (1.0 - outer_cos) * 0.35);
        let cone = smoothstep(outer_cos, max(inner_cos, outer_cos + 0.001), cos_theta);`;
  const physicalSetup = physical
    ? `  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = max(u_mat.physical3.rgb, vec3<f32>(0.0));
  let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let dielectric_f90 = clamp(specular_intensity, 0.0, 1.0);
  let _ir_packed = u32(max(u_mat.transmission1.w, 0.0) + 0.5);
  let _ir_ior = select(1.3, 1.0 + f32(_ir_packed & 255u) / 255.0, _ir_packed != 0u);
  let _ir_max = select(400.0, f32((_ir_packed >> 8u) & 255u) * 8.0, _ir_packed != 0u);
  let f0_irid_d = select(f0_dielectric, evaluateIridescenceFresnel(f0_dielectric, clamp(u_mat.physical3.w, 0.0, 1.0), _ir_ior, _ir_max), u_mat.physical3.w > 0.0);
  let spec_f90 = mix(dielectric_f90, 1.0, metallic);
  let f0 = mix(f0_irid_d, base, metallic);
  let clearcoat = clamp(u_mat.physical0.x, 0.0, 1.0);
  let cc_rough = clamp(u_mat.physical0.y, 0.045, 1.0);
  let sheen = clamp(u_mat.normal_extra.w, 0.0, 1.0);
  let sheen_rough = clamp(u_mat.physical0.z, 0.07, 1.0);
  let sheen_color = u_mat.physical1.rgb;
  let transmission = clamp(u_mat.physical1.w, 0.0, 1.0);
  let aniso_signed = clamp(u_mat.physical2.x, -1.0, 1.0);
  let anisotropy = abs(aniso_signed);
  let aniso_rot = u_mat.physical2.y;
  var aniso_t = vec3<f32>(1.0, 0.0, 0.0);
  var aniso_b = vec3<f32>(0.0, 1.0, 0.0);
  var aniso_geom_b = vec3<f32>(0.0, 1.0, 0.0);
  if (anisotropy > 0.001) {
    // UE 5.8.1 ShadingCommon.ush / BRDF.ush:
    // 1. Construct a strict unit-orthonormal geometric basis (geom_t, geom_b, geom_n) for IBL
    //    bent-normal fiber direction (aniso_geom_b), unaffected by high-frequency normal-map ripples.
    //    Without explicit vertex tangents, derive from uv_b first (latitude/meridian bitangent) so
    //    trapezoidal UV-sphere quads avoid diagonal du/dy sawtooth faceting.
    // 2. Orthonormalize against shading normal n via Gram-Schmidt for direct BRDF
    //    (aniso_t, aniso_b, n) so D_GGXaniso / Vis_SmithJointAniso satisfy
    //    (T.H)^2 + (B.H)^2 + (N.H)^2 == 1 with zero plateau clamp and zero grazing fireflies.
    let has_wt = abs(in.world_t.w) > 1e-4 && dot(in.world_t.xyz, in.world_t.xyz) > 1e-6;
    var geom_t = vec3<f32>(1.0, 0.0, 0.0);
    var geom_b = vec3<f32>(0.0, 1.0, 0.0);
    var t_hand = 1.0;
    if (has_wt) {
      t_hand = select(-1.0, 1.0, in.world_t.w >= 0.0);
      let g_proj_t = in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n);
      let g_proj_t_len2 = dot(g_proj_t, g_proj_t);
      if (g_proj_t_len2 > 1e-8) {
        geom_t = g_proj_t * inverseSqrt(g_proj_t_len2);
        let g_raw_b = cross(geom_n, geom_t) * t_hand;
        let g_raw_b_len2 = dot(g_raw_b, g_raw_b);
        geom_b = select(vec3<f32>(0.0, 1.0, 0.0), g_raw_b * inverseSqrt(g_raw_b_len2), g_raw_b_len2 > 1e-12);
      } else {
        let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
        geom_t = normalize(cross(g_up, geom_n));
        geom_b = normalize(cross(geom_n, geom_t));
      }
    } else {
      let q1perp = cross(geom_n, dpos_dy);
      let q0perp = cross(dpos_dx, geom_n);
      let uv_t = q1perp * duv_dx.x + q0perp * duv_dy.x;
      let uv_b = q1perp * duv_dx.y + q0perp * duv_dy.y;
      let uv_b_len2 = dot(uv_b, uv_b);
      let uv_t_len2 = dot(uv_t, uv_t);
      if (uv_b_len2 > 1e-30) {
        let raw_b = uv_b * inverseSqrt(uv_b_len2);
        let g_proj_b = raw_b - geom_n * dot(raw_b, geom_n);
        let g_proj_b_len2 = dot(g_proj_b, g_proj_b);
        if (g_proj_b_len2 > 1e-8) {
          geom_b = g_proj_b * inverseSqrt(g_proj_b_len2);
          t_hand = select(-1.0, 1.0, dot(cross(geom_b, geom_n), uv_t) >= 0.0);
          let g_raw_t = cross(geom_b, geom_n) * t_hand;
          let g_raw_t_len2 = dot(g_raw_t, g_raw_t);
          geom_t = select(vec3<f32>(1.0, 0.0, 0.0), g_raw_t * inverseSqrt(g_raw_t_len2), g_raw_t_len2 > 1e-12);
        } else {
          let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
          geom_t = normalize(cross(g_up, geom_n));
          geom_b = normalize(cross(geom_n, geom_t));
        }
      } else if (uv_t_len2 > 1e-30) {
        let raw_t = uv_t * inverseSqrt(uv_t_len2);
        let g_proj_t = raw_t - geom_n * dot(raw_t, geom_n);
        let g_proj_t_len2 = dot(g_proj_t, g_proj_t);
        if (g_proj_t_len2 > 1e-8) {
          geom_t = g_proj_t * inverseSqrt(g_proj_t_len2);
          geom_b = normalize(cross(geom_n, geom_t));
        } else {
          let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
          geom_t = normalize(cross(g_up, geom_n));
          geom_b = normalize(cross(geom_n, geom_t));
        }
      } else {
        let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
        geom_t = normalize(cross(g_up, geom_n));
        geom_b = normalize(cross(geom_n, geom_t));
      }
    }
    var base_t = geom_t;
    var base_b = geom_b;
    let proj_b = geom_b - n * dot(geom_b, n);
    let proj_b_len2 = dot(proj_b, proj_b);
    if (proj_b_len2 > 1e-8) {
      base_b = proj_b * inverseSqrt(proj_b_len2);
      let raw_t = cross(base_b, n) * t_hand;
      let raw_t_len2 = dot(raw_t, raw_t);
      base_t = select(geom_t, raw_t * inverseSqrt(raw_t_len2), raw_t_len2 > 1e-12);
    } else {
      let fallback_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.99);
      let fb_t = cross(fallback_up, n);
      let fb_t_len2 = dot(fb_t, fb_t);
      base_t = select(vec3<f32>(1.0, 0.0, 0.0), fb_t * inverseSqrt(fb_t_len2), fb_t_len2 > 1e-12);
      let fb_b = cross(n, base_t);
      let fb_b_len2 = dot(fb_b, fb_b);
      base_b = select(vec3<f32>(0.0, 1.0, 0.0), fb_b * inverseSqrt(fb_b_len2), fb_b_len2 > 1e-12);
    }
    let aniso_rot_p = aniso_rot - floor(aniso_rot * (1.0 / 3.14159265) + 0.25) * 3.14159265;
    let ca = cos(aniso_rot_p);
    let sa = sin(aniso_rot_p);
    let _rot_t = base_t * ca + base_b * sa;
    let _rot_b = base_b * ca - base_t * sa;
    let _g_rot_t = geom_t * ca + geom_b * sa;
    let _g_rot_b = geom_b * ca - geom_t * sa;
    aniso_t = select(_rot_b, _rot_t, aniso_signed >= 0.0);
    aniso_b = select(-_rot_t, _rot_b, aniso_signed >= 0.0);
    aniso_geom_b = select(-_g_rot_t, _g_rot_b, aniso_signed >= 0.0);
  }`
    : `  let f0 = mix(vec3<f32>(0.04), base, metallic);`;
  const brdfCall = physical
    ? `eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b)`
    : `eval_pbr_brdf(n, v, l, base, f0, 1.0, roughness, metallic, ndotv)`;
  const channelFilter = extendedLights
    ? `    if ((in.obj_meta.y & light.flags_meta.w) == 0u) {
      continue;
    }
`
    : '';
  const sourceExtentBlock =
    physical && extendedLights
      ? `      let ps = punctual_specular_source(l, to_light, light.source_ext, n, v, roughness * roughness);
      spec_l = ps.l;
      spec_energy = ps.energy;
`
      : '';
  const precompPhysical = physical
    ? `  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
    clamp((f0 - base * metallic) / max(kd_one_minus_m, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)),
    kd_one_minus_m > 1e-3,
  );
`
    : '';
  const dirShadowSetup = localShadows
    ? `  var dir_shadow = 1.0;`
    : `  let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist, in.pos.xy), in.obj_meta.x != 0u);`;
  return /* wgsl */ `  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  // Reverse-Z orthographic projection maps near -> 1 and far -> 0, so +row2(view_proj) points toward the camera.
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 0.001);
${physicalSetup}

${dirShadowSetup}
${precompPhysical}  let shadow_idx = u_view.light_meta.z;

  var direct = vec3<f32>(0.0);${
    physical && extendedLights ? '\n  var contact_applied = false;' : ''
  }
${
  clustered
    ? `  let _cl_active = s_cluster_data[0u] > 0u;
  var _cl_dir_count: u32 = 0u;
  var _cl_dir_offset: u32 = 16u;
  var _cl_idx_offset: u32 = 16u;
  var _cl_range = vec2<u32>(0u, 0u);
  if (_cl_active) {
    _cl_dir_count = s_cluster_data[10u];
    _cl_dir_offset = s_cluster_data[9u];
    _cl_idx_offset = s_cluster_data[8u];
    _cl_range = kernel_cluster_cell_range(in.pos.xy, in.world_pos);
  }
  let _cl_total = _cl_dir_count + _cl_range.y;
  var i_at: u32 = 0u;
  loop {
    var i: u32 = 0u;
    if (_cl_active) {
      if (i_at >= _cl_total) { break; }
      if (i_at < _cl_dir_count) {
        i = s_cluster_data[_cl_dir_offset + i_at];
      } else {
        i = s_cluster_data[_cl_idx_offset + _cl_range.x + (i_at - _cl_dir_count)];
      }
      i_at = i_at + 1u;
    } else {
      if (i_at == 0xffffffffu) { break; }
      let i_node = s_light_tree[i_at];
      let i_node_in = all(in.world_pos >= i_node.box_min) && all(in.world_pos <= i_node.box_max);
      var i_next = select(i_node.skip, i_at + 1u, i_node_in && i_node.light == 0xffffffffu);
      if (i_next <= i_at) {
        i_next = 0xffffffffu;
      }
      i_at = i_next;
      if (!i_node_in || i_node.light == 0xffffffffu) {
        continue;
      }
      i = i_node.light;
    }
    let light = s_lights[i];`
    : kernelLightWalkOpen('i', 'light', 'in.world_pos')
}
${channelFilter}    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    var dir_solar_trans = vec3<f32>(1.0);${rectAreaBranch}
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      if (dot(n, l) <= 0.0) {
        continue;
      }
      spec_l = l;
${dirShadowBranch}${solarModBlock}
      atten = atten * kernel_cloud_shadow(l, in.world_pos);
    } else {
      let to_light = light.position_range.xyz - in.world_pos;
      let raw_dist_sq = dot(to_light, to_light);
      let rng = light.position_range.w;
      if (rng > 0.0 && rng < 1e8 && raw_dist_sq >= rng * rng) {
        continue;
      }
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l = to_light / dist;
      if (dot(n, l) <= 0.0) {
        continue;
      }
      var spot_cos = 1.0;
      let outer_cos = light.color_outer_cos.w;
      if (kind == 2u) {
        let spot_dir = normalize(light.direction_intensity.xyz);
        spot_cos = dot(-l, spot_dir);
        if (spot_cos <= outer_cos) {
          continue;
        }
      }
      spec_l = l;
${sourceExtentBlock}${decayBlock}
      if (kind == 2u) {
        let cos_theta = spot_cos;
${spotBlock}
        atten = atten * cone;
      }
      if (atten <= 0.0) {
        continue;
      }${punctualShadowBlock}
    }
    let light_mod = kernel_light_modulation(i, light, in.world_pos);
    if (!any(light_mod > vec3<f32>(0.0))) {
      continue;
    }${
      physical && extendedLights
        ? `
    if (kind == 3u) {
      direct = direct + rect_color * light_mod;
      continue;
    }`
        : ''
    }
    if (atten > 0.0) {
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * light_mod * dir_solar_trans;
      direct = direct + ${brdfCall} * radiance;
    }
  }`;
}

const KERNEL_SHADOW_CASTER_PROJECT = PIPELINE_WGSL_ASSETS['shared_shaders/028'].replaceAll(
  '__FX_TPL_0__',
  String(DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL),
);

function kernelShadowShader(
  skinned: boolean,
  matrixField: 'light_vp' | 'view_proj' = 'light_vp',
): string {
  const isShadow = matrixField === 'light_vp';
  return PIPELINE_WGSL_ASSETS['shared_shaders/029']
    .replaceAll('__FX_TPL_0__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_1__', String(skinned ? KERNEL_SKIN_BINDING : ''))
    .replaceAll('__FX_TPL_2__', String(isShadow ? KERNEL_SHADOW_CASTER_PROJECT : ''))
    .replaceAll('__FX_TPL_3__', String(isShadow ? '\n  @location(1) normal: vec3<f32>,' : ''))
    .replaceAll('__FX_TPL_4__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_5__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_6__', String(skinned ? 'skin_mat' : 'obj.world'))
    .replaceAll(
      '__FX_TPL_7__',
      String(
        isShadow
          ? 'let world_n = shadow_transform_normal(model_mat, normal);\n  return project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);'
          : 'return u_view.view_proj * world_pos;',
      ),
    );
}

export const WGSL_KERNEL_SHADOW_DEPTH = kernelShadowShader(false, 'light_vp');
export const WGSL_KERNEL_SHADOW_SKINNED = kernelShadowShader(true, 'light_vp');
export const WGSL_KERNEL_DEPTH_PREPASS = kernelShadowShader(false, 'view_proj');
export const WGSL_KERNEL_DEPTH_PREPASS_SKINNED = kernelShadowShader(true, 'view_proj');

function buildFallbackDepthSkinParts(
  skinned: boolean,
  instanced: boolean,
): { readonly skinBind: string; readonly skinIn: string; readonly skinMat: string } {
  if (skinned) {
    return {
      skinBind: PIPELINE_WGSL_ASSETS['shared_shaders/030'],
      skinIn: PIPELINE_WGSL_ASSETS['shared_shaders/031'],
      skinMat: `  var model_mat = u_depth.world;
  let joint_count = min(u_skin.state.x, 255u);
  if (joint_count > 0u) {
    let wsum = weights.x + weights.y + weights.z + weights.w;
    if (wsum > 1e-5) {
      let max_j = joint_count - 1u;
      let blended =
        fb_depth_load_bone(min(u32(max(joints.x, 0.0) + 0.5), max_j)) * weights.x +
        fb_depth_load_bone(min(u32(max(joints.y, 0.0) + 0.5), max_j)) * weights.y +
        fb_depth_load_bone(min(u32(max(joints.z, 0.0) + 0.5), max_j)) * weights.z +
        fb_depth_load_bone(min(u32(max(joints.w, 0.0) + 0.5), max_j)) * weights.w;
      if (u_depth.skin_meta.y > 0.5 || u_skin.state.y != 0u) {
        model_mat = u_depth.world * blended;
      } else {
        model_mat = blended;
      }
    }
  }`,
    };
  }
  if (instanced) {
    return {
      skinBind: PIPELINE_WGSL_ASSETS['shared_shaders/032'],
      skinIn: PIPELINE_WGSL_ASSETS['shared_shaders/033'],
      skinMat: `  let model_mat = u_instances.worlds[inst_idx];`,
    };
  }
  return { skinBind: '', skinIn: '', skinMat: `  let model_mat = u_depth.world;` };
}

function kernelFallbackDepthShader(skinned: boolean, instanced = false, masked = false): string {
  const { skinBind, skinIn, skinMat } = buildFallbackDepthSkinParts(skinned, instanced);
  if (!masked) {
    return PIPELINE_WGSL_ASSETS['shared_shaders/034']
      .replaceAll('__FX_TPL_0__', String(skinBind))
      .replaceAll('__FX_TPL_1__', String(KERNEL_SHADOW_CASTER_PROJECT))
      .replaceAll('__FX_TPL_2__', String(skinIn))
      .replaceAll('__FX_TPL_3__', String(skinMat));
  }
  return PIPELINE_WGSL_ASSETS['shared_shaders/035']
    .replaceAll('__FX_TPL_0__', String(skinBind))
    .replaceAll('__FX_TPL_1__', String(kernelWgslTransformUv('u_depth', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_2__', String(KERNEL_SHADOW_CASTER_PROJECT))
    .replaceAll('__FX_TPL_3__', String(skinIn))
    .replaceAll('__FX_TPL_4__', String(skinMat));
}

export const WGSL_KERNEL_FALLBACK_DEPTH = kernelFallbackDepthShader(false);
export const WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED = kernelFallbackDepthShader(false, true);
export const WGSL_KERNEL_FALLBACK_DEPTH_SKINNED = kernelFallbackDepthShader(true);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED = kernelFallbackDepthShader(false, false, true);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED = kernelFallbackDepthShader(
  true,
  false,
  true,
);

export const WGSL_KERNEL_CONTACT_SHADOW_MASK = PIPELINE_WGSL_ASSETS[
  'shared_shaders/036'
].replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE));

function kernelShadowMaskedShader(skinned: boolean): string {
  return PIPELINE_WGSL_ASSETS['shared_shaders/037']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_MATERIAL_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(skinned ? KERNEL_SKIN_BINDING : ''))
    .replaceAll('__FX_TPL_3__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SHADOW_CASTER_PROJECT))
    .replaceAll('__FX_TPL_5__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_6__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_7__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_8__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_9__', String(skinned ? 'skin_mat' : 'obj.world'));
}

export const WGSL_KERNEL_SHADOW_MASKED = kernelShadowMaskedShader(false);
export const WGSL_KERNEL_SHADOW_MASKED_SKINNED = kernelShadowMaskedShader(true);

export interface Kernel4BglCustomShadowCasterOptions {
  readonly skinned: boolean;
  readonly extraVec4Count: number;
  readonly extraGroup1BindingsWgsl?: string;
  readonly helperWgsl?: string;
  readonly vsDeformWgsl?: string;
}

export function buildKernel4BglCustomShadowCasterWgsl(
  options: Kernel4BglCustomShadowCasterOptions,
): string {
  const { skinned, extraVec4Count, extraGroup1BindingsWgsl, helperWgsl, vsDeformWgsl } = options;
  const matStruct =
    extraVec4Count > 0
      ? PIPELINE_WGSL_ASSETS['shared_shaders/038'].replaceAll(
          '__FX_TPL_0__',
          String(extraVec4Count),
        )
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const extraB =
    extraGroup1BindingsWgsl !== undefined && extraGroup1BindingsWgsl.length > 0
      ? `\n${extraGroup1BindingsWgsl}`
      : '';
  const helpers = helperWgsl !== undefined && helperWgsl.length > 0 ? `${helperWgsl}\n` : '';
  const deformBlock =
    vsDeformWgsl !== undefined && vsDeformWgsl.length > 0
      ? `  var local_pos = pos;\n  var local_n = normal;\n${vsDeformWgsl}\n`
      : `  let local_pos = pos;\n`;
  return PIPELINE_WGSL_ASSETS['shared_shaders/039']
    .replaceAll('__FX_TPL_0__', String(matStruct))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(extraB))
    .replaceAll('__FX_TPL_3__', String(skinned ? KERNEL_SKIN_BINDING : ''))
    .replaceAll('__FX_TPL_4__', String(helpers))
    .replaceAll('__FX_TPL_5__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_6__', String(KERNEL_SHADOW_CASTER_PROJECT))
    .replaceAll('__FX_TPL_7__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_8__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_9__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_10__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_11__', String(skinned ? 'skin_mat' : 'obj.world'))
    .replaceAll('__FX_TPL_12__', String(deformBlock));
}

export const WGSL_KERNEL_SKYBOX = PIPELINE_WGSL_ASSETS['shared_shaders/040'].replaceAll(
  '__FX_TPL_0__',
  String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE),
);

/** The portable shader requests mip zero inside its non-uniform edge branch. */
export function kernelFxaaShader(fixedMip: boolean): string {
  const sample = (uv: string) =>
    fixedMip
      ? `textureSampleLevel(t_ldr, s_ldr, ${uv}, 0.0)`
      : `textureSample(t_ldr, s_ldr, ${uv})`;
  return PIPELINE_WGSL_ASSETS['shared_shaders/041']
    .replaceAll('__FX_TPL_0__', String(fixedMip ? '' : ' // x=1/w, y=1/h'))
    .replaceAll('__FX_TPL_1__', String(KERNEL_FULLSCREEN_TRIANGLE))
    .replaceAll('__FX_TPL_2__', String(sample('in.uv + dir * (1.0 / 3.0 - 0.5)')))
    .replaceAll('__FX_TPL_3__', String(sample('in.uv + dir * (2.0 / 3.0 - 0.5)')))
    .replaceAll('__FX_TPL_4__', String(sample('in.uv + dir * -0.5')))
    .replaceAll('__FX_TPL_5__', String(sample('in.uv + dir * 0.5')));
}

export function kernelDebugLinesShader(): string {
  return PIPELINE_WGSL_ASSETS['shared_shaders/042'];
}

/** Demand-driven 3-bit WebGL2 Uniform PBR BGL variant flags (base = 11 textures, max all-on = 16/16). */
export const UNIFORM_PBR_FLAG_INLINE_SSR = 1;
export const UNIFORM_PBR_FLAG_PLANAR_REFLECTION = 2;
export const UNIFORM_PBR_FLAG_RECT_AREA_LTC = 4;
export const UNIFORM_PBR_FLAGS_OIT_ALL =
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION | UNIFORM_PBR_FLAG_RECT_AREA_LTC;
export const UNIFORM_PBR_FLAGS_ALL = UNIFORM_PBR_FLAG_INLINE_SSR | UNIFORM_PBR_FLAGS_OIT_ALL;

export {
  buildCompactVsOutStructWgsl,
  buildCompressedSkinningVertexWgsl,
  buildTangentFrame32VertexDecodeWgsl,
  type CompactVsOutConfig,
  computeCompactVsOutVaryingCount,
  KERNEL_VIEW_FLAG_IS_ORTHO,
} from './standard-material-contract.js';
