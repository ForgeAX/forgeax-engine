import { computeAtmosphereHeightFogContribution } from './atmosphere-height-fog.js';
import { writeCascadeScales } from './cascade-projection.js';
import type {
  KernelStandardAtmosphereAerialInput,
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelStandardLightInput,
  KernelSurfaceMaterialInput,
} from './types.js';

export {
  KERNEL_LTC_CORE_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_LUMEN_OPAQUE_GI_BIT,
  KERNEL_VIEW_LUMEN_OPAQUE_REFL_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_GI_BIT,
  KERNEL_VIEW_LUMEN_TRANSLUCENCY_SSR_BIT,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  KERNEL_VIEW_TRANSMISSION_BACKDROP_BIT,
  KERNEL_VIEW_VSM_PROJECTED_SHADOW_BIT,
  type KernelLtcRectAreaOptions,
  type KernelReverseZTypedShadowOptions,
  kernelLtcRectAreaWgsl,
  kernelReverseZTypedShadowWgsl,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
} from '../kernel/ltc-planar-wgsl.js';
export {
  buildCompactVsOutStructWgsl,
  buildCompressedSkinningVertexWgsl,
  buildKernel4BglCustomShadowCasterWgsl,
  buildKernelUnbiasedShadowCullWgsl,
  buildTangentFrame32VertexDecodeWgsl,
  type CompactVsOutConfig,
  computeCompactVsOutVaryingCount,
  debugLineVertexLayout,
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_FULLSCREEN_VERTEX,
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_SKIN_INPUTS,
  KERNEL_SKIN_MATRIX,
  KERNEL_STANDARD_MATERIAL_UNIFORM,
  KERNEL_STANDARD_TRANSMISSION_WGSL,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VIEW_FLAG_IS_ORTHO,
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_IBL_MULTISCATTER,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PBR_BRDF_STANDARD,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  type Kernel4BglCustomShadowCasterOptions,
  type KernelForwardScreenMode,
  type KernelPbrDirectLightingOptions,
  type KernelPbrLightingOptions,
  kernelDebugLinesShader,
  kernelFxaaShader,
  kernelLightWalkOpen,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  kernelSceneLightModulationWgsl,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslInlineSsrHelper,
  kernelWgslTransformUv,
  skinnedVertexLayout,
  standardVertexLayout,
  UNIFORM_PBR_FLAG_INLINE_SSR,
  UNIFORM_PBR_FLAG_NO_LOCAL,
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION,
  UNIFORM_PBR_FLAG_RECT_AREA_LTC,
  UNIFORM_PBR_FLAGS_ALL,
  UNIFORM_PBR_FLAGS_OIT_ALL,
  WGSL_KERNEL_CONTACT_SHADOW_MASK,
  WGSL_KERNEL_DEPTH_PREPASS,
  WGSL_KERNEL_DEPTH_PREPASS_SKINNED,
  WGSL_KERNEL_FALLBACK_DEPTH,
  WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
  WGSL_KERNEL_FALLBACK_DEPTH_MASKED,
  WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED,
  WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_MASKED_SKINNED,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SHADOW_TILE_CLEAR,
  WGSL_KERNEL_SKYBOX,
} from '../kernel/shared-pbr-wgsl.js';

export function fogModeToCode(mode: KernelStandardFogInput['mode'] | undefined): number {
  if (mode === 'exp') return 1;
  if (mode === 'exp2') return 2;
  return mode === 'linear' ? 3 : 0;
}

// Keep shared and compact UBO layouts on the same input domains. Texture
// products, transformed normals and other per-pixel quantities stay in WGSL.
export function materialIor(value: number | undefined): number {
  return Math.max(1, value ?? 1.5);
}

/** The default dielectric is 4% at normal incidence. Preserve the f32 IOR contract. */
export function dielectricReflectance(ior: number): number {
  const ratio =
    ior === 1.5 ? Math.fround(0.2) : Math.fround(Math.fround(ior - 1) / Math.fround(ior + 1));
  return Math.fround(ratio * ratio);
}

export function unitWeight(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function environmentScale(value: number | undefined): number {
  return Math.max(0, value ?? 1);
}

export function materialMipBias(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.min(15.99, Math.max(-16, value)) : 0;
}

export function writeFogUniform(
  out: Float32Array,
  offset: number,
  fog?: KernelStandardFogInput,
  translation?: readonly [number, number, number],
  aerial?: KernelStandardAtmosphereAerialInput,
): void {
  out[offset] = fog?.color[0] ?? 0;
  out[offset + 1] = fog?.color[1] ?? 0;
  out[offset + 2] = fog?.color[2] ?? 0;
  // UE 5.9 HeightFogCommon.ush (`ComputeInscatteringColor` + directional ground solar):
  // when physical Atmosphere affects height fog, add sky+solar inscattering across all active
  // fog modes (`exp`, `exp2`, `linear`) to match `atmosphere-compose.wgsl` on opaque & sky pixels.
  if (fog !== undefined && fog.mode !== 'none' && aerial !== undefined) {
    const skyFog = computeAtmosphereHeightFogContribution(aerial);
    out[offset] = (fog.color[0] ?? 0) + skyFog[0];
    out[offset + 1] = (fog.color[1] ?? 0) + skyFog[1];
    out[offset + 2] = (fog.color[2] ?? 0) + skyFog[2];
  }
  out[offset + 3] = fogModeToCode(fog?.mode);
  const falloff = Math.max(0, fog?.heightFalloff ?? 0);
  const shift =
    translation !== undefined && fog?.mode === 'exp' && falloff !== 0
      ? Math.exp(Math.max(-60, Math.min(60, falloff * translation[1])))
      : 1;
  out[offset + 4] = Math.max(0, fog?.density ?? 0.02) * shift;
  out[offset + 5] = falloff;
  const near = Math.fround(fog?.near ?? 10);
  out[offset + 6] = near;
  // A fixed epsilon rounds back to the same f32 at long view distances.
  const step = Math.max(Math.fround(0.001), Math.abs(near) * 2 ** -23);
  // Only linear fog uses a far plane. Exponential height fog instead
  // carries its independent cutoff in this lane for forward and OIT.
  out[offset + 7] =
    fog?.mode === 'exp'
      ? Math.max(0, fog.cutoffDistance ?? 0)
      : Math.max(fog?.far ?? 100, near + step);
  out[offset + 8] = unitWeight(fog?.maxOpacity ?? 1);
}

export const VIEW_ATMOSPHERE_OFFSET = 420;
export const VIEW_SHADOW_PCSS_OFFSET = 476;

/** CPU writer for the shared prefix of both ViewUniform shader layouts. */
export class KernelViewUniform {
  /** Shared with the uniform receiver. The sky carries outer-space radiance. */
  readonly atmosphere: Float32Array;
  get atmosphereSunIndex(): number {
    return this.f32[VIEW_SHADOW_PCSS_OFFSET + 3] ?? -1;
  }

  readonly f32: Float32Array;
  readonly u32: Uint32Array;
  readonly bytes: Uint8Array;

  constructor(byteLength = 2048) {
    const buffer = new ArrayBuffer(byteLength);
    this.f32 = new Float32Array(buffer);
    this.atmosphere = this.f32.subarray(VIEW_ATMOSPHERE_OFFSET, VIEW_ATMOSPHERE_OFFSET + 28);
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

  atlasGrid(cols: number, rows: number, invW: number, invH: number, typedCascades = 0): void {
    const f = this.f32;
    const cSafe = Math.max(1, cols);
    const rSafe = Math.max(1, rows);
    const wScale = 1 / cSafe;
    const hScale = 1 / rSafe;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      // A depth-array layer needs no atlas rectangle. Encode its three row lengths
      // and negative depth span here. Read the admitted VP, including cached maps.
      if (c < typedCascades) {
        writeCascadeScales(f, 16 + c * 16, base);
        f[base + 3] = -1 / (f[base + 2] ?? 1);
        continue;
      }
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
    f[107] = Math.max(0, intensity);
    f[108] = ground[0];
    f[109] = ground[1];
    f[110] = ground[2];
    f[111] = bias;
    const len = Math.hypot(direction[0], direction[1], direction[2]);
    const valid = len > 1e-4 && Number.isFinite(len);
    f[129] = valid ? direction[0] / len : 0;
    f[130] = valid ? direction[1] / len : 1;
    f[131] = valid ? direction[2] / len : 0;
  }

  lights(count: number, shadow: boolean, shadowIndex: number, cascadeCount: number): void {
    this.u32[112] = count;
    this.u32[113] = shadow ? 1 : 0;
    this.u32[114] = shadowIndex;
    this.u32[115] = cascadeCount;
  }

  fog(
    fog?: KernelStandardFogInput,
    translation?: readonly [number, number, number],
    aerial?: KernelStandardAtmosphereAerialInput,
  ): void {
    writeFogUniform(this.f32, 120, fog, translation, aerial);
  }
}

function packIridescence24Bit(input: KernelSurfaceMaterialInput): number {
  // Encode iridescenceIor across [1.0, 3.0] (covering soap/oil 1.3-1.5 and metal oxides 2.2-2.6).
  const iorByte =
    Math.round(Math.min(1, Math.max(0, ((input.iridescenceIor ?? 1.3) - 1.0) * 0.5)) * 255) & 0xff;
  const maxByte =
    Math.round(Math.min(2040, Math.max(0, input.iridescenceThicknessMax ?? 400)) / 8) & 0xff;
  const minByte =
    Math.round(Math.min(2040, Math.max(0, input.iridescenceThicknessMin ?? 100)) / 8) & 0xff;
  return (iorByte | (maxByte << 8) | (minByte << 16)) >>> 0;
}

export function resolveDefaultSheen(
  input: Pick<KernelSurfaceMaterialInput, 'sheen' | 'sheenColor'>,
): number {
  if (input.sheen !== undefined) return unitWeight(input.sheen);
  const sc = input.sheenColor;
  return sc !== undefined && (sc[0] > 0 || sc[1] > 0 || sc[2] > 0) ? 1 : 0;
}

function writeKernelPhysicalLobesUniform(
  out: Float32Array,
  input: KernelSurfaceMaterialInput,
): void {
  out[24] = input.clearcoat ?? 0;
  out[25] = input.clearcoatRoughness ?? 0;
  out[26] = input.sheenRoughness ?? 1;
  out[27] = materialIor(input.ior);
  const sc = input.sheenColor;
  out[28] = sc ? sc[0] : 0;
  out[29] = sc ? sc[1] : 0;
  out[30] = sc ? sc[2] : 0;
  out[31] = input.transmission ?? 0;
}

function writeKernelSpecularUniform(out: Float32Array, input: KernelSurfaceMaterialInput): void {
  const spc = input.specularColor;
  out[36] = Math.max(0, spc?.[0] ?? 1);
  out[37] = Math.max(0, spc?.[1] ?? 1);
  out[38] = Math.max(0, spc?.[2] ?? 1);
  out[39] = input.iridescence ?? (input.shadingModel === 'iridescence' ? 1 : 0);
}

function writeKernelPhysicalUniform(out: Float32Array, input: KernelSurfaceMaterialInput): void {
  out[15] = resolveDefaultSheen(input);
  if (out.length < 32) return;
  writeKernelPhysicalLobesUniform(out, input);
  if (out.length < 36) return;
  out[32] = input.anisotropyStrength ?? input.anisotropy ?? 0;
  out[33] = input.anisotropyRotation ?? 0;
  out[34] = Math.max(0, input.specularIntensity ?? 1);
  out[35] = input.bumpScale ?? 0;
  if (out.length < 40) return;
  writeKernelSpecularUniform(out, input);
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
  out[71] =
    input.dispersion !== undefined && Number.isFinite(input.dispersion)
      ? Math.max(0, input.dispersion)
      : 0;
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
  out[11] = unitWeight(input.occlusionStrength ?? 1);
  out[12] = input.normalScale ?? 1;
  out[13] = input.normalScaleY ?? input.normalScale ?? 1;
  out[14] = environmentScale(input.envMapIntensity);
  writeKernelPhysicalUniform(out, input);
}
