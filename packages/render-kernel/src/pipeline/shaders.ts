// Cross-backend WGSL shader sources for the built-in KernelStandardPipeline.
// Supports Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn, and
// Browser WebGL2 WASM closure (uniform-buffer PBR fallback + identical Skybox/Bloom/Tonemap/FXAA).

import {
  ALPHA_HASH_WGSL,
  BLOOM_FILTER_WGSL,
  buildStandardOutputKernelWgsl,
  SINGLE_LAYER_MEDIUM_MSAA_PAIRED_WGSL,
  SPECULAR_AA_WGSL,
  STANDARD_GBUFFER_WGSL,
} from '@forgeax/engine-shader';
import {
  debugLineVertexLayout,
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_FULLSCREEN_VERTEX,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_STANDARD_MATERIAL_UNIFORM,
  KERNEL_STANDARD_TRANSMISSION_WGSL,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PBR_BRDF,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelDebugLinesShader,
  kernelFxaaShader,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelPbrVertex,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslInlineSsrHelper,
  kernelWgslTransformUv,
  skinnedVertexLayout,
  standardVertexLayout,
} from './shared-shaders.js';

export {
  buildKernel4BglCustomShadowCasterWgsl,
  KERNEL_WGSL_IBL_MULTISCATTER,
  type Kernel4BglCustomShadowCasterOptions,
  WGSL_KERNEL_CONTACT_SHADOW_MASK,
  WGSL_KERNEL_DEPTH_PREPASS,
  WGSL_KERNEL_DEPTH_PREPASS_SKINNED,
  WGSL_KERNEL_FALLBACK_DEPTH,
  WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED,
  WGSL_KERNEL_FALLBACK_DEPTH_SKINNED,
  WGSL_KERNEL_SHADOW_DEPTH,
  WGSL_KERNEL_SHADOW_MASKED,
  WGSL_KERNEL_SHADOW_MASKED_SKINNED,
  WGSL_KERNEL_SHADOW_SKINNED,
  WGSL_KERNEL_SHADOW_TILE_CLEAR,
  WGSL_KERNEL_SKYBOX,
} from './shared-shaders.js';

export const KERNEL_VERTEX_LAYOUT_STANDARD = standardVertexLayout();

export const KERNEL_VERTEX_LAYOUT_SKINNED = skinnedVertexLayout();

export const KERNEL_VERTEX_LAYOUT_DEBUG_LINES = debugLineVertexLayout();

const PBR_LIGHTING = kernelPbrLighting('textureSampleCompareLevel');
const DIRECT_LIGHTING = kernelPbrDirectLighting(true, true, true, true);

export interface Kernel4BglCustomVarying {
  readonly name: string;
  readonly type: string;
  readonly interpolate?: string;
}

export interface Kernel4BglCustomSurfaceOptions {
  readonly skinned: boolean;
  readonly extraVec4Count: number;
  /**
   * Optional custom `@group(1)` WGSL resource declarations (`@binding(1..N)`) replacing the
   * fixed 5-texture PBR slots (`t_albedo`, `s_albedo`, `t_normal`, `t_metallic_roughness`,
   * `t_emissive`, `t_occlusion`). `@group(1) @binding(0) var<uniform> u_mat` is always preserved.
   */
  readonly customGroup1BindingsWgsl?: string;
  /**
   * Optional extra `@group(1)` WGSL resource declarations (`@binding(7..N)`) appended after the
   * standard 5-texture PBR slots (e.g. extra textures, vertex textures, or read-only storage buffers).
   */
  readonly extraGroup1BindingsWgsl?: string;
  readonly helperWgsl?: string;
  readonly vsDeformWgsl?: string;
  /** Optional WGSL snippet appended right before `return out;` in `vs_main` to override `out.pos` / `out.uv` (e.g. fullscreen clip-space custom vertex shaders). */
  readonly vsClipOverrideWgsl?: string;
  readonly extraVaryings?: readonly Kernel4BglCustomVarying[];
  readonly vsExtraVaryingsWgsl?: string;
  readonly fsSurfaceWgsl: string;
  /** Optional WGSL snippet overriding `f0_dielectric`, `spec_f90`, `f0`, `anisotropy`, `aniso_t`, `aniso_b` right before direct/IBL lighting. */
  readonly fsSpecularOverrideWgsl?: string;
  /** Optional WGSL snippet evaluated once right before the direct lighting loop (e.g. hoisted screen-space derivatives of loop-invariant inputs so gradient ops stay outside dynamic loops). */
  readonly fsDirectLightingPreLoopWgsl?: string;
  /** Optional WGSL snippet evaluated inside each active light iteration (`if (atten > 0.0)`) to add custom direct lighting contributions. */
  readonly fsDirectLightingDeltaWgsl?: string;
  /** Optional WGSL snippet modulating `indirect_diffuse` and `indirect_specular` after skylight + IBL accumulation. */
  readonly fsIndirectLightingWgsl?: string;
  /** Optional WGSL snippet modulating `sheen_direct`, `sheen_indirect`, and `outgoing_lit` during `LightingModel.finish()`. */
  readonly fsFinishLightingWgsl?: string;
  readonly unlit?: boolean;
  readonly passLocalPos?: boolean;
  readonly passVertexIndex?: boolean;
  /** When true, binds a per-material cubemap at `@group(1) @binding(7)` (`t_mat_env_cube`) with metadata in `u_mat.extra[0]` (`[intensity, maxMip, isPmrem, 0]`). */
  readonly useMaterialEnvCube?: boolean;
  /**
   * When true, `obj.params1.x` and `obj.params1.y` are owned by the custom surface
   * (e.g. Three.js TSL local 0-based `instanceIndex` and per-object `reference()` scalar)
   * rather than the built-in ECS `lod_fade` / `light_channels` slots.
   */
  readonly customObjectParamsXY?: boolean;
  /**
   * Optional starting `u_mat.extra[slot..slot+2]` vec4 index carrying a per-material `lightsNode`
   * subset override: `extra[s] = sky_color_intensity`, `extra[s+1] = (ground_rgb, f32(0x3f800000|mask23))`,
   * `extra[s+2] = (hemi_dir_xyz, 0)`.
   */
  readonly lightsOverrideExtraSlot?: number | undefined;
  /** Optional per-slot standard PBR texture skip flags (e.g. when TSL hijacks standard `@group(1)` texture slots). */
  readonly skipStdSamples?:
    | {
        readonly albedo?: boolean | undefined;
        readonly normal?: boolean | undefined;
        readonly mr?: boolean | undefined;
        readonly occlusion?: boolean | undefined;
      }
    | undefined;
  /** When true, declares `@builtin(frag_depth) depth: f32` and `var frag_depth_out: f32 = in.pos.z;` in custom G-Buffer output. */
  readonly fsWritesFragDepth?: boolean | undefined;
  readonly vertexEntryPoint?: string | undefined;
  readonly fragmentEntryPoint?: string | undefined;
}

export function applyCustomGroup1Wgsl(
  bindingsWgsl: string,
  custom?: Kernel4BglCustomSurfaceOptions,
): string {
  if (custom?.customGroup1BindingsWgsl !== undefined) {
    return bindingsWgsl.replace(
      `@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;`,
      custom.customGroup1BindingsWgsl,
    );
  }
  if (custom?.extraGroup1BindingsWgsl !== undefined && custom.extraGroup1BindingsWgsl.length > 0) {
    return bindingsWgsl.replace(
      '@group(1) @binding(6) var t_occlusion: texture_2d<f32>;',
      `@group(1) @binding(6) var t_occlusion: texture_2d<f32>;\n${custom.extraGroup1BindingsWgsl}`,
    );
  }
  return bindingsWgsl;
}

interface ParsedVaryingLane {
  readonly scalar: 'f32' | 'u32' | 'i32';
  readonly width: 1 | 2 | 3 | 4;
}

interface PackedVaryingBin {
  readonly name: string;
  readonly scalar: 'f32' | 'u32' | 'i32';
  readonly interpolate?: string;
  used: number;
  readonly items: { readonly varying: Kernel4BglCustomVarying; readonly swizzle: string }[];
}

function parseVaryingLane(type: string): ParsedVaryingLane | undefined {
  const t = type.trim();
  if (t === 'f32' || t === 'u32' || t === 'i32') return { scalar: t, width: 1 };
  const m = /^vec([234])<(f32|u32|i32)>$/.exec(t);
  if (m === null) return undefined;
  return {
    scalar: m[2] as 'f32' | 'u32' | 'i32',
    width: Number(m[1]) as 2 | 3 | 4,
  };
}

function formatPackedVaryingType(scalar: 'f32' | 'u32' | 'i32', width: number): string {
  return width <= 1 ? scalar : `vec${width}<${scalar}>`;
}

function rewriteVaryingFieldRefs(
  wgsl: string | undefined,
  prefix: 'in' | 'out',
  replacements: ReadonlyMap<string, string>,
): string | undefined {
  if (wgsl === undefined || replacements.size === 0) return wgsl;
  let result = wgsl;
  for (const [name, replacement] of replacements) {
    result = result.replace(new RegExp(`\\b${prefix}\\.${name}\\b`, 'g'), replacement);
  }
  return result;
}

function buildPackedVaryingBins(
  packable: { readonly varying: Kernel4BglCustomVarying; readonly lane: ParsedVaryingLane }[],
): PackedVaryingBin[] {
  const sorted = [...packable].sort((a, b) => b.lane.width - a.lane.width);
  const bins: PackedVaryingBin[] = [];
  const swizzleChars = 'xyzw';
  for (const item of sorted) {
    const interp = item.varying.interpolate ?? '';
    let target = bins.find(
      (b) =>
        b.scalar === item.lane.scalar &&
        (b.interpolate ?? '') === interp &&
        b.used + item.lane.width <= 4,
    );
    if (target === undefined) {
      target = {
        name: `_pk_v${bins.length}`,
        scalar: item.lane.scalar,
        ...(item.varying.interpolate !== undefined
          ? { interpolate: item.varying.interpolate }
          : {}),
        used: 0,
        items: [],
      };
      bins.push(target);
    }
    const swizzle = swizzleChars.slice(target.used, target.used + item.lane.width);
    target.used += item.lane.width;
    target.items.push({ varying: item.varying, swizzle });
  }
  return bins;
}

function collectPackedVaryingPlan(
  passthrough: readonly Kernel4BglCustomVarying[],
  bins: readonly PackedVaryingBin[],
) {
  const packedVaryings: Kernel4BglCustomVarying[] = [...passthrough];
  const vsDecls: string[] = [];
  const vsAssigns: string[] = [];
  const outRewrites = new Map<string, string>();
  const inRewrites = new Map<string, string>();
  for (const bin of bins) {
    if (bin.items.length === 1) {
      packedVaryings.push((bin.items[0] as { readonly varying: Kernel4BglCustomVarying }).varying);
      continue;
    }
    const binType = formatPackedVaryingType(bin.scalar, bin.used);
    packedVaryings.push({
      name: bin.name,
      type: binType,
      ...(bin.interpolate !== undefined ? { interpolate: bin.interpolate } : {}),
    });
    const args: string[] = [];
    for (const entry of bin.items) {
      const localName = `_ev_${entry.varying.name}`;
      vsDecls.push(`  var ${localName}: ${entry.varying.type};`);
      outRewrites.set(entry.varying.name, localName);
      inRewrites.set(entry.varying.name, `in.${bin.name}.${entry.swizzle}`);
      args.push(localName);
    }
    vsAssigns.push(`  out.${bin.name} = ${binType}(${args.join(', ')});`);
  }
  return { packedVaryings, vsDecls, vsAssigns, outRewrites, inRewrites };
}

/**
 * Packs compatible custom inter-stage varyings into `vec4` slots grouped by scalar type and
 * interpolation mode so complex TSL surface shaders stay within the WebGPU Core
 * `maxInterStageShaderVariables = 16` (`@location(0..15)`) budget.
 */
function packCustomSurfaceOptions<T extends Kernel4BglCustomSurfaceOptions>(
  custom: T | undefined,
): T | undefined {
  const varyings = custom?.extraVaryings;
  if (custom === undefined || varyings === undefined || varyings.length <= 1) return custom;
  const packable: {
    readonly varying: Kernel4BglCustomVarying;
    readonly lane: ParsedVaryingLane;
  }[] = [];
  const passthrough: Kernel4BglCustomVarying[] = [];
  for (const v of varyings) {
    const lane = parseVaryingLane(v.type);
    if (lane !== undefined && lane.width < 4) packable.push({ varying: v, lane });
    else passthrough.push(v);
  }
  if (packable.length <= 1) return custom;

  const bins = buildPackedVaryingBins(packable);
  if (bins.length >= packable.length) return custom;

  const { packedVaryings, vsDecls, vsAssigns, outRewrites, inRewrites } = collectPackedVaryingPlan(
    passthrough,
    bins,
  );
  if (outRewrites.size === 0) return custom;

  const rewrittenVs = rewriteVaryingFieldRefs(custom.vsExtraVaryingsWgsl, 'out', outRewrites);
  const vsExtraVaryingsWgsl =
    rewrittenVs !== undefined
      ? `${vsDecls.join('\n')}\n${rewrittenVs}\n${vsAssigns.join('\n')}`
      : undefined;
  const fsShadow = (custom as T & { readonly fsShadowWgsl?: string }).fsShadowWgsl;
  const rewriteIn = (src: string | undefined) => rewriteVaryingFieldRefs(src, 'in', inRewrites);
  return {
    ...custom,
    extraVaryings: packedVaryings,
    ...(vsExtraVaryingsWgsl !== undefined ? { vsExtraVaryingsWgsl } : {}),
    fsSurfaceWgsl: rewriteIn(custom.fsSurfaceWgsl) ?? '',
    ...(custom.fsSpecularOverrideWgsl !== undefined
      ? { fsSpecularOverrideWgsl: rewriteIn(custom.fsSpecularOverrideWgsl) }
      : {}),
    ...(custom.fsDirectLightingPreLoopWgsl !== undefined
      ? { fsDirectLightingPreLoopWgsl: rewriteIn(custom.fsDirectLightingPreLoopWgsl) }
      : {}),
    ...(custom.fsDirectLightingDeltaWgsl !== undefined
      ? { fsDirectLightingDeltaWgsl: rewriteIn(custom.fsDirectLightingDeltaWgsl) }
      : {}),
    ...(custom.fsIndirectLightingWgsl !== undefined
      ? { fsIndirectLightingWgsl: rewriteIn(custom.fsIndirectLightingWgsl) }
      : {}),
    ...(custom.fsFinishLightingWgsl !== undefined
      ? { fsFinishLightingWgsl: rewriteIn(custom.fsFinishLightingWgsl) }
      : {}),
    ...(fsShadow !== undefined ? { fsShadowWgsl: rewriteIn(fsShadow) } : {}),
  };
}

export function buildStandardVertexWgsl(
  skinned: boolean,
  custom?: Kernel4BglCustomSurfaceOptions,
): string {
  let vs = kernelPbrVertex(skinned, true, custom?.passVertexIndex === true);
  if (custom?.vsDeformWgsl !== undefined && custom.vsDeformWgsl.length > 0) {
    const matExpr = skinned ? 'skin_mat' : 'obj.world';
    vs = vs
      .replace(
        `  let wp = ${matExpr} * vec4<f32>(pos, 1.0);`,
        `  var local_pos = pos;\n  var local_n = normal;\n${custom.vsDeformWgsl}\n  let wp = ${matExpr} * vec4<f32>(local_pos, 1.0);`,
      )
      .replace(
        '  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;',
        '  let wn = (cross(c1, c2) * local_n.x + cross(c2, c0) * local_n.y + cross(c0, c1) * local_n.z) * det_sign;',
      );
  }
  const localExpr =
    custom?.vsDeformWgsl !== undefined && custom.vsDeformWgsl.length > 0 ? 'local_pos' : 'pos';
  // Pack per-object flat flags (recv_shadow, light_channels, lod_fade, obj_idx) into one vec4<u32> slot
  // so built-in VsOut uses 10 locations (0..9), leaving 6 full locations (10..15) under WebGPU's 16 limit.
  const extraOutFields: string[] = [
    '  @location(7) local_pos: vec3<f32>,',
    '  @location(8) @interpolate(flat) obj_meta: vec4<u32>,',
    '  @location(9) v_alpha: f32,',
  ];
  const customXY = custom?.customObjectParamsXY === true;
  const lightChannelsExpr = customXY ? '0xffffffffu' : '~bitcast<u32>(obj.params1.y)';
  const lodFadeBitsExpr = customXY ? '0u' : 'bitcast<u32>(obj.params1.x)';
  const extraOutAssigns: string[] = [
    `  out.local_pos = ${localExpr};`,
    `  out.obj_meta = vec4<u32>(select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5), ${lightChannelsExpr}, ${lodFadeBitsExpr}, s_instance_rows[inst]);`,
    '  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);',
  ];
  let nextLoc = 10;
  if (custom?.extraVaryings !== undefined && custom.extraVaryings.length > 0) {
    for (let i = 0; i < custom.extraVaryings.length; i++) {
      const v = custom.extraVaryings[i] as Kernel4BglCustomVarying;
      const interp = v.interpolate !== undefined ? ` @interpolate(${v.interpolate})` : '';
      extraOutFields.push(`  @location(${nextLoc++})${interp} ${v.name}: ${v.type},`);
    }
  }
  if (custom?.vsExtraVaryingsWgsl !== undefined && custom.vsExtraVaryingsWgsl.length > 0) {
    extraOutAssigns.push(custom.vsExtraVaryingsWgsl);
  }
  if (custom?.vsClipOverrideWgsl !== undefined && custom.vsClipOverrideWgsl.length > 0) {
    extraOutAssigns.push(custom.vsClipOverrideWgsl);
  }
  vs = vs
    .replace(
      '  @location(6) world_b: vec3<f32>,\n};',
      `  @location(6) world_b: vec3<f32>,\n${extraOutFields.join('\n')}\n};`,
    )
    .replace('  return out;\n}', `${extraOutAssigns.join('\n')}\n  return out;\n}`);
  return vs;
}

export const KERNEL_WGSL_SPECULAR_AA = SPECULAR_AA_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

export const KERNEL_WGSL_STANDARD_GBUFFER = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

export const KERNEL_WGSL_ALPHA_HASH = ALPHA_HASH_WGSL;

export const KERNEL_WGSL_LOD_COVERAGE = /* wgsl */ `
fn applyLodCoverage(position: vec2<f32>, fade: f32) {
  if (fade != 0.0 && abs(fade) < 1.0) {
    let lod_noise = fract(52.9829189 * fract(dot(floor(position), vec2<f32>(0.06711056, 0.00583715))));
    if (fade > 0.0 && lod_noise < fade) { discard; }
    if (fade < 0.0 && lod_noise >= -fade) { discard; }
  }
}
`;

function composeDirectLightingWgsl(custom?: Kernel4BglCustomSurfaceOptions): string {
  let directLightingWgsl = DIRECT_LIGHTING;
  const hasFinishHook =
    custom?.fsFinishLightingWgsl !== undefined && custom.fsFinishLightingWgsl.length > 0;
  if (custom?.fsSpecularOverrideWgsl !== undefined && custom.fsSpecularOverrideWgsl.length > 0) {
    directLightingWgsl = directLightingWgsl
      .replace('  let f0_dielectric =', '  var f0_dielectric =')
      .replace('  let spec_f90 =', '  var spec_f90 =')
      .replace('  let f0 =', '  var f0 =')
      .replace('  let clearcoat =', '  var clearcoat =')
      .replace('  let cc_rough =', '  var cc_rough =')
      .replace('  let sheen =', '  var sheen =')
      .replace('  let sheen_rough =', '  var sheen_rough =')
      .replace('  let sheen_color =', '  var sheen_color =')
      .replace('  let anisotropy =', '  var anisotropy =')
      .replace('  var dir_shadow =', `${custom.fsSpecularOverrideWgsl}\n  var dir_shadow =`);
  }
  if (hasFinishHook) {
    directLightingWgsl = directLightingWgsl
      .replace(
        '  var direct = vec3<f32>(0.0);',
        '  var direct = vec3<f32>(0.0);\n  var sheen_direct = vec3<f32>(0.0);',
      )
      .replace(
        '      direct = direct + eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b) * radiance;',
        `      let _sheen_e_dir = select(1.0, clamp(1.0 - sheen * max(sheen_color.r, max(sheen_color.g, sheen_color.b)) * max(ibl_sheen_brdf(ndotv, sheen_rough), ibl_sheen_brdf(max(dot(n, l), 0.0), sheen_rough)), 0.0, 1.0), sheen > 0.0);
      direct = direct + eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, 0.0, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b) * (radiance * _sheen_e_dir);
      if (sheen > 0.0) {
        sheen_direct = sheen_direct + eval_direct_sheen(n, v, l, ndotv, sheen, sheen_color, sheen_rough) * radiance;
      }`,
      );
  }
  if (
    custom?.fsDirectLightingPreLoopWgsl !== undefined &&
    custom.fsDirectLightingPreLoopWgsl.length > 0
  ) {
    const preLoopAnchor = directLightingWgsl.includes('  let _cl_active = s_cluster_data[0u] > 0u;')
      ? '  let _cl_active = s_cluster_data[0u] > 0u;'
      : '  var i_next: u32 = 0u;';
    directLightingWgsl = directLightingWgsl.replace(
      preLoopAnchor,
      `${custom.fsDirectLightingPreLoopWgsl}\n${preLoopAnchor}`,
    );
  }
  if (
    custom?.fsDirectLightingDeltaWgsl !== undefined &&
    custom.fsDirectLightingDeltaWgsl.length > 0
  ) {
    const anchor = hasFinishHook
      ? '      if (sheen > 0.0) {\n        sheen_direct = sheen_direct + eval_direct_sheen(n, v, l, ndotv, sheen, sheen_color, sheen_rough) * radiance;\n      }'
      : '      direct = direct + eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b) * radiance;';
    directLightingWgsl = directLightingWgsl.replace(
      anchor,
      `${anchor}\n${custom.fsDirectLightingDeltaWgsl}`,
    );
  }
  if (custom?.lightsOverrideExtraSlot !== undefined) {
    directLightingWgsl = directLightingWgsl.replace(
      'in.obj_meta.y',
      `(bitcast<u32>(u_mat.extra[${custom.lightsOverrideExtraSlot + 1}].w) & 0x007fffffu)`,
    );
  }
  return directLightingWgsl;
}

function standardPbrFragmentAlphaWgsl(noDiscard: boolean): string {
  if (noDiscard) {
    return /* wgsl */ `
  let is_transparent = false;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_no_blending) {
    alpha = 1.0;
  }`;
  }
  return /* wgsl */ `
  let alpha_fw = fwidth(alpha);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.61803398875);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
    if (!is_front && u_view.clip_meta.z > 0.5) {
      let d0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w;
      let d1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w;
      let use_cp0 = has_cp0 && (!has_cp1 || d0 <= d1);
      n = -normalize(select(u_view.clip_plane1.xyz, u_view.clip_plane.xyz, use_cp0));
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  // UE 5.8.1 BasePassPixelShader.usf (MATERIALBLENDING_MASKED_USING_COVERAGE):
  // alpha-to-coverage requires an MSAA target; single-sampled masked materials use standard alphaTest discard.
  let is_a2c = (mat_flags & 512u) != 0u && (u_view.view_flags.x & 128u) != 0u;
  if ((mat_flags & 2u) != 0u) {
    if (is_a2c) {
      alpha = smoothstep(alpha_cutoff, alpha_cutoff + max(alpha_fw, 1e-4), alpha);
      if (alpha <= 0.0) {
        discard;
      }
    } else if (alpha <= alpha_cutoff) {
      discard;
    }
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_no_blending = (mat_flags & 2048u) != 0u;
  if (!is_transparent && !is_a2c && !is_no_blending) {
    alpha = 1.0;
  }`;
}

function standardPbrShader(
  skinned: boolean,
  rawCustom?: Kernel4BglCustomSurfaceOptions,
  noDiscard = false,
): string {
  const custom = packCustomSurfaceOptions(rawCustom);
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(skinned, custom?.extraVec4Count),
    custom,
  );
  const helpers =
    custom?.helperWgsl !== undefined && custom.helperWgsl.length > 0
      ? `${custom.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(skinned, custom);
  const surfaceHook =
    custom?.fsSurfaceWgsl !== undefined && custom.fsSurfaceWgsl.length > 0
      ? `\n${custom.fsSurfaceWgsl}\n`
      : '';
  const hasFinishHook =
    custom?.fsFinishLightingWgsl !== undefined && custom.fsFinishLightingWgsl.length > 0;
  const directLightingWgsl = composeDirectLightingWgsl(custom);
  const hasIndirectHook =
    custom?.fsIndirectLightingWgsl !== undefined && custom.fsIndirectLightingWgsl.length > 0;
  const isUnlitOnly = custom?.unlit === true;
  const unlitCond = isUnlitOnly ? 'true' : '(mat_flags & 8u) != 0u';
  const useMatEnv = custom?.useMaterialEnvCube === true;
  const envTexIdent = useMatEnv ? 't_mat_env_cube' : 't_env_cube';
  const envMetaExpr = useMatEnv ? 'u_mat.extra[0]' : 'u_view.env_meta';
  const loSlot = custom?.lightsOverrideExtraSlot;
  const skyColorIntExpr =
    loSlot !== undefined ? `u_mat.extra[${loSlot}]` : 'u_view.sky_color_intensity';
  const groundColorExpr =
    loSlot !== undefined ? `u_mat.extra[${loSlot + 1}].rgb` : 'u_view.ground_color_bias.rgb';
  const hemiDirExpr =
    loSlot !== undefined ? `u_mat.extra[${loSlot + 2}].xyz` : 'u_view.fog_params2.yzw';
  const skyIrrOnlyExpr = loSlot !== undefined ? 'true' : '((u_view.view_flags.x & 256u) != 0u)';
  const pbrPreamble = isUnlitOnly
    ? `${KERNEL_CLUSTER_LOOKUP_WGSL}\n`
    : `${PBR_LIGHTING}\n${KERNEL_CLUSTER_LOOKUP_WGSL}\n${KERNEL_REFLECTION_PROBE_ARRAY_WGSL}\n${KERNEL_STANDARD_TRANSMISSION_WGSL}\n`;
  const iblCompPreamble = isUnlitOnly ? '' : `${KERNEL_WGSL_IBL_ENERGY_COMP}\n`;
  const vsName = custom?.vertexEntryPoint ?? 'vs_main';
  const fsName = custom?.fragmentEntryPoint ?? 'fs_main';
  const namedVsWgsl =
    vsName === 'vs_main' ? vsWgsl : vsWgsl.replace('fn vs_main(', `fn ${vsName}(`);
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(2) @binding(17) var t_hzb: texture_2d<f32>;
@group(2) @binding(18) var t_ssr_history: texture_2d<f32>;
@group(2) @binding(19) var t_ssao_mask: texture_2d<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${helpers}${namedVsWgsl}

${iblCompPreamble}${pbrPreamble}${kernelWgslInlineSsrHelper('s_env_cube')}${kernelWgslApplyFog('u_view', 'apply_view_fog', true)}
${noDiscard ? '' : kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')}

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}

${KERNEL_WGSL_PERTURB_NORMAL_ARB}
${KERNEL_WGSL_DIRECT_OUTPUT_ENCODE}

${KERNEL_WGSL_HDR_GUARD}

${noDiscard ? '' : KERNEL_WGSL_ALPHA_HASH}

${KERNEL_WGSL_SPECULAR_AA}

${KERNEL_MATERIAL_CLIP_HELPER}

${noDiscard ? '' : KERNEL_WGSL_LOD_COVERAGE}

${KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES}

@fragment
fn ${fsName}(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }
  // UE 5.8.1 BasePassPixelShader.usf (GeometricSpecularAA) & forgeax_pbr::specular_aa:
  // specular AA uses geometric normal spread with half weight from @forgeax/engine-shader,
  // zeroed on flat-shaded faces where screen-space derivatives across triangles are discontinuous.
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.045), normal_spread), 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  if ((u_view.view_flags.x & 1024u) != 0u) {
    // UE Default Lit GBuffer A-D quantization (10-bit normal + 8-bit base/roughness/metallic/AO).
    let qn_u = round(clamp(n * 0.5 + vec3<f32>(0.5), vec3<f32>(0.0), vec3<f32>(1.0)) * 1023.0);
    n = normalize(qn_u * (2.0 / 1023.0) - vec3<f32>(1.0));
    base = round(clamp(base, vec3<f32>(0.0), vec3<f32>(1.0)) * 255.0) * (1.0 / 255.0);
    roughness = max(round(roughness * 255.0) * (1.0 / 255.0), 0.045);
    metallic = round(metallic * 255.0) * (1.0 / 255.0);
    ao = round(ao * 255.0) * (1.0 / 255.0);
  }
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;${surfaceHook}${standardPbrFragmentAlphaWgsl(noDiscard)}
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;${
    isUnlitOnly
      ? `
  let unlit_raw = base * u_view.camera_pos_exposure.w;
${
  noDiscard
    ? '  let unlit_air = unlit_raw;'
    : `  var unlit_air = unlit_raw;
  if (is_transparent) {
    unlit_air = apply_transparent_aerial(unlit_raw, in.world_pos, is_additive);
  }`
}
  var unlit_hdr = unlit_air;
  if (!skip_fog) {
    unlit_hdr = apply_view_fog(unlit_air, in.world_pos, is_additive);
  }
  let unlit_enc = kernel_encode_direct_output(kernel_sanitize_signed_hdr(unlit_hdr), u_view.direct_output_params);
  let unlit_out = select(unlit_enc, unlit_enc * alpha, is_premul);
  return vec4<f32>(unlit_out, alpha);
}
`
      : `
  let is_unlit = ${unlitCond};
  var lit_raw = base * u_view.camera_pos_exposure.w;
  if (!is_unlit) {

${directLightingWgsl}

  if (u_view.ssr_proj_meta.w > 0.5 && !is_transparent) {
    let ssao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
    let ssao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), ssao_dims - vec2<i32>(1));
    ao = ao * textureLoad(t_ssao_mask, ssao_px, 0).r;
  }
  var ssr_hit = vec4<f32>(0.0);
  if (u_view.ssr_params.x > 0.5 && !is_transparent && roughness < u_view.ssr_params.w) {
    let ssr_r = normalize(reflect(-v, n));
    let raw_ssr = kernel_trace_inline_ssr(
      in.world_pos,
      n,
      ssr_r,
      roughness,
      u_view.view_proj,
      u_view.ssr_prev_view_proj,
      u_view.ssr_params,
      u_view.ssr_proj_meta,
    );
    ssr_hit = vec4<f32>(raw_ssr.rgb / max(u_view.camera_pos_exposure.w, 1e-4), raw_ssr.a);
  }
  let base_diff = base * (1.0 - transmission);
  let hemi_dir = ${hemiDirExpr};
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(${groundColorExpr}, ${skyColorIntExpr}.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = ${envMetaExpr}.x > 0.0;
  let sky_i = max(${skyColorIntExpr}.w, 0.0);
  let _probe_eval = eval_view_light_probes(in.world_pos, n);
  let probe_blend = _probe_eval.w;
  let probe_irr = _probe_eval.rgb;
  let base_hemi_irr = mix(hemi * sky_i, probe_irr, probe_blend);
  let hemi_kd = eval_dielectric_diffuse_kd(f0_dielectric, spec_f90, roughness, metallic, ndotv);
  var ambient = base_diff * hemi_kd * base_hemi_irr * ao;
  var env_irr_out = base_hemi_irr;${
    hasIndirectHook
      ? '\n  var indirect_diffuse = ambient;\n  var indirect_specular = vec3<f32>(0.0);'
      : ''
  }
  let sky_irradiance_only = ${skyIrrOnlyExpr};
  let r2 = roughness * roughness;
  var ibl_n = n;
  // UE 5.8.1 ModifyGGXAnisotropicNormalRoughness / Filament KHR_materials_anisotropy:
  // Bend the IBL reflection normal around the unit geometric anisotropic bitangent (aniso_geom_b)
  // with the fourth-power roughness falloff (1 - anisotropy * (1 - roughness))^4.
  if (has_env && anisotropy > 0.001) {
    let aniso_tangent = cross(aniso_geom_b, v);
    let bent_n_raw = cross(aniso_tangent, aniso_geom_b);
    let bent_n_len2 = dot(bent_n_raw, bent_n_raw);
    let bent_n = select(n, bent_n_raw * inverseSqrt(bent_n_len2), bent_n_len2 > 1e-8);
    let aniso_keep = clamp(1.0 - anisotropy * (1.0 - roughness), 0.0, 1.0);
    let aniso_keep2 = aniso_keep * aniso_keep;
    let ibl_n_raw = mix(bent_n, n, aniso_keep2 * aniso_keep2);
    let ibl_n_len2 = dot(ibl_n_raw, ibl_n_raw);
    ibl_n = select(n, ibl_n_raw * inverseSqrt(ibl_n_len2), ibl_n_len2 > 1e-8);
  }
  // Off-specular peak direction for GGX IBL (UE 5.8.1 GetOffSpecularPeakReflectionDir).
  let off_s_base = clamp(1.0 - r2, 0.0, 1.0);
  let off_lerp = select(
    off_s_base * (sqrt(off_s_base) + r2),
    clamp(1.0 - r2 * r2, 0.0, 1.0),
    has_env && anisotropy > 0.001,
  );
  let r_dir = normalize(mix(ibl_n, reflect(-v, ibl_n), off_lerp));
  let cc_r = max(cc_rough, 0.045);
  let cc_r2 = cc_r * cc_r;
  let cc_off_s = clamp(1.0 - cc_r2, 0.0, 1.0);
  let cc_r_dir = normalize(mix(n, reflect(-v, n), cc_off_s * (sqrt(cc_off_s) + cc_r2)));
  let want_cc_ibl = clearcoat > 0.0 && (has_env || !sky_irradiance_only);
  var _rp_base = vec4<f32>(0.0);
  var _rp_cc = vec4<f32>(0.0);${
    useMatEnv
      ? ''
      : `
  for (var rp_pass: u32 = 0u; rp_pass < 2u; rp_pass = rp_pass + 1u) {
    if (rp_pass == 1u && !want_cc_ibl) {
      break;
    }
    let rp_dir_in = select(cc_r_dir, r_dir, rp_pass == 0u);
    let rp_r_in = select(cc_r, roughness, rp_pass == 0u);
    let rp_val = eval_scene_reflection_probes(in.world_pos, rp_dir_in, rp_r_in);
    if (rp_pass == 0u) {
      _rp_base = rp_val;
    } else {
      _rp_cc = rp_val;
    }
  }`
  }
  var env_cc = vec3<f32>(0.0);
  if (has_env) {
    let ibl_scale = ${envMetaExpr}.x * max(u_mat.normal_extra.z, 0.0);
    let is_pmrem = ${envMetaExpr}.z > 0.5;
    let spec_max_mip = select(${envMetaExpr}.y, max(${envMetaExpr}.y - 1.0, 0.0), is_pmrem);
    // UE 5.8.1 ComputeReflectionCaptureMipFromRoughness quadratic curve t = r * (1.7 - 0.7 * r)
    // (exact inverse of env-pmrem.ts r = (1.7 - sqrt(2.89 - 2.8 * t)) / 1.4).
    let r_clamped = clamp(roughness, 0.0, 1.0);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    var env_rad = textureSampleLevel(${envTexIdent}, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale;
    if (_rp_base.a > 0.0) {
      env_rad = mix(env_rad, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
    }
    if (ssr_hit.a > 0.0) {
      env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a);
    }
    var env_irr_raw = textureSampleLevel(${envTexIdent}, s_env_cube, n_rot, ${envMetaExpr}.y).rgb * ibl_scale;
    if (u_view.env_sky_sh[6].w > 0.5) {
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(
        dot(u_view.env_sky_sh[0], _sh_lin),
        dot(u_view.env_sky_sh[1], _sh_lin),
        dot(u_view.env_sky_sh[2], _sh_lin),
      );
      let _sh_b = vec3<f32>(
        dot(u_view.env_sky_sh[3], _sh_quad),
        dot(u_view.env_sky_sh[4], _sh_quad),
        dot(u_view.env_sky_sh[5], _sh_quad),
      );
      env_irr_raw = max(_sh_a + _sh_b + u_view.env_sky_sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale;
    }
    let env_irr = mix(env_irr_raw, probe_irr, probe_blend);
    env_irr_out = env_irr;
${
  hasIndirectHook
    ? `    let _dfg = env_approximate_dfg(roughness, ndotv);
    let _ems = clamp(1.0 - _dfg.x - _dfg.y, 0.0, 1.0);
    let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * spec_f90);
    let _favg_d = f0_dielectric + (vec3<f32>(1.0) - f0_dielectric) * (1.0 / 21.0);
    let _multi_d = _single_d * _favg_d * _ems / max(vec3<f32>(1.0) - _ems * _favg_d, vec3<f32>(1e-6));
    let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
    let _favg_m = base + (vec3<f32>(1.0) - base) * (1.0 / 21.0);
    let _multi_m = _single_m * _favg_m * _ems / max(vec3<f32>(1.0) - _ems * _favg_m, vec3<f32>(1e-6));
    let _single = mix(_single_d, _single_m, metallic);
    let _multi = mix(_multi_d, _multi_m, metallic);
    let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao, 0.0, 1.0);
    indirect_specular = env_rad * _single * _spec_ao + env_irr * _multi * ao;
    let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
    indirect_diffuse = indirect_diffuse + base_diff * _kd * env_irr * ao;
${custom.fsIndirectLightingWgsl}
    ambient = indirect_diffuse + indirect_specular;`
    : `    ambient = ambient + eval_ibl_multiscatter(base_diff, base, f0_dielectric, spec_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, 1.0);`
}
    if (want_cc_ibl) {
      let cc_r_c = clamp(cc_r, 0.0, 1.0);
      let cc_mip = clamp(cc_r_c * (1.7 - 0.7 * cc_r_c) * spec_max_mip, 0.0, spec_max_mip);
      let _cct = 2.0 * cross(_eqi, cc_r_dir);
      let cc_r_rot = cc_r_dir + _er.w * _cct + cross(_eqi, _cct);
      env_cc = textureSampleLevel(${envTexIdent}, s_env_cube, cc_r_rot, cc_mip).rgb * ibl_scale;
    }
  } else {
    let solid_scale = sky_i;
    let solid_irr = base_hemi_irr;
    var solid_rad = mix(${skyColorIntExpr}.rgb * solid_scale, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
    if (ssr_hit.a > 0.0) {
      solid_rad = mix(solid_rad, ssr_hit.rgb, ssr_hit.a);
    }
${
  hasIndirectHook
    ? `    if ((solid_scale > 0.0 || probe_blend > 0.0 || _rp_base.a > 0.0 || ssr_hit.a > 0.0) && !sky_irradiance_only) {
      let _r2 = roughness * roughness;
      let _dfg = env_approximate_dfg(roughness, ndotv);
      let _ems = clamp(1.0 - _dfg.x - _dfg.y, 0.0, 1.0);
      let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * spec_f90);
      let _favg_d = f0_dielectric + (vec3<f32>(1.0) - f0_dielectric) * (1.0 / 21.0);
      let _multi_d = _single_d * _favg_d * _ems / max(vec3<f32>(1.0) - _ems * _favg_d, vec3<f32>(1e-6));
      let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
      let _favg_m = base + (vec3<f32>(1.0) - base) * (1.0 / 21.0);
      let _multi_m = _single_m * _favg_m * _ems / max(vec3<f32>(1.0) - _ems * _favg_m, vec3<f32>(1e-6));
      let _single = mix(_single_d, _single_m, metallic);
      let _multi = mix(_multi_d, _multi_m, metallic);
      let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), _r2) - 1.0 + ao, 0.0, 1.0);
      indirect_specular = solid_rad * _single * _spec_ao + solid_irr * _multi * ao;
      let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
      indirect_diffuse = base_diff * _kd * solid_irr * ao;
    } else {
      indirect_diffuse = ambient;
      indirect_specular = vec3<f32>(0.0);
    }
    ${custom.fsIndirectLightingWgsl}
    ambient = indirect_diffuse + indirect_specular;`
    : `    if ((solid_scale > 0.0 || probe_blend > 0.0 || _rp_base.a > 0.0 || ssr_hit.a > 0.0) && !sky_irradiance_only) {
      ambient = eval_ibl_multiscatter(base_diff, base, f0_dielectric, spec_f90, roughness, metallic, ndotv, ao, solid_rad, solid_irr, 1.0);
    }`
}
    env_cc = ${skyColorIntExpr}.rgb * solid_scale;
  }
  if (want_cc_ibl) {
    // UE 5.8.1 ShadingModels.ush / ReflectionEnvironmentPixelShader.usf:
    // integrate clearcoat IBL with roughness-attenuated EnvBRDFApprox(0.04, cc_rough, NoV)
    // instead of unfiltered Schlick (1 - NoV)^5 which over-brightens grazing rims.
    let cc_dfg = env_approximate_dfg(cc_r, ndotv);
    let f_cc_v = 0.04 * cc_dfg.x + cc_dfg.y;
    if (_rp_cc.a > 0.0) {
      env_cc = mix(env_cc, _rp_cc.rgb * max(u_mat.normal_extra.z, 0.0), _rp_cc.a);
    }
    let cc_spec_ao = clamp(pow(max(ndotv + ao, 0.0), cc_r2) - 1.0 + ao, 0.0, 1.0);
    ambient = ambient * (1.0 - clearcoat * f_cc_v) + env_cc * (clearcoat * f_cc_v) * cc_spec_ao;
  }
  var sheen_indirect = vec3<f32>(0.0);
  if (sheen > 0.0) {
    let sheen_albedo = ibl_sheen_brdf(ndotv, sheen_rough);
    let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
    let sheen_energy_comp = clamp(1.0 - sheen * sheen_max * sheen_albedo, 0.0, 1.0);
    ambient = ambient * sheen_energy_comp;
    let sheen_irr = select(base_hemi_irr, env_irr_out + select(vec3<f32>(0.0), hemi * sky_i * (1.0 - probe_blend), ${skyIrrOnlyExpr}), has_env);
    sheen_indirect = sheen_irr * sheen_color * sheen * sheen_albedo * ao;
  }
  var emissive_out = emissive;
  if (clearcoat > 0.0) {
    let cc_dfg_e = env_approximate_dfg(max(cc_rough, 0.045), ndotv);
    let f_cc_e = 0.04 * cc_dfg_e.x + cc_dfg_e.y;
    emissive_out = emissive_out * (1.0 - clearcoat * f_cc_e);
  }
${
  hasFinishHook
    ? `  var outgoing_lit = ambient + direct;
${custom.fsFinishLightingWgsl}
  lit_raw = (outgoing_lit + sheen_direct + sheen_indirect + emissive_out) * u_view.camera_pos_exposure.w;`
    : `  lit_raw = (ambient + sheen_indirect + direct + emissive_out) * u_view.camera_pos_exposure.w;`
}
  if (transmission > 0.0) {
    let trans_eff = clamp(transmission * u_mat.transmission0.z, 0.0, 1.0);
    if (trans_eff > 0.0) {
      let bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0, 1.0));
      let screen_uv = clamp(in.pos.xy / bg_dim, vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0));
      let trans_unflipped_n = select(-n, n, eff_front);
      let view_dot = dot(trans_unflipped_n, v);
      let dielec_f0_s = clamp(ior_r * ior_r, 0.0, 1.0);
      let ray = standardRefraction(
        trans_unflipped_n, v, view_dot, ior, dielec_f0_s, roughness, trans_eff, metallic,
      );
      let obj_w = s_objects[in.obj_meta.w].world;
      let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
      let world_thickness = standardTransmissionThickness(
        obj_to_world, ray.direction, max(u_mat.transmission0.x, 0.0), max(u_mat.transmission0.w, 0.0),
      );
      let backdrop_mips = textureNumLevels(t_scene_backdrop);
      let backdrop_max_lod = max(f32(backdrop_mips) - 1.0, 0.0);
      let transmitted_backdrop = sampleStandardTransmissionBackdrop(
        t_scene_backdrop, s_env_cube, screen_uv, in.world_pos, u_view.view_proj,
        ray, world_thickness, roughness, backdrop_max_lod,
      );
      let beer = standardBeerAttenuation(
        clamp(u_mat.transmission1.rgb, vec3<f32>(0.0), vec3<f32>(1.0)),
        max(u_mat.transmission0.y, 0.0),
        world_thickness,
      );
      let trans_energy = select(
        ray.energy,
        trans_eff * (1.0 - metallic),
        dielec_f0_s <= 1e-6 && ray.lengthSquared > 1e-6,
      );
      let transmitted = max(transmitted_backdrop, vec3<f32>(0.0)) * trans_energy * base * beer;
      lit_raw = lit_raw + transmitted;
      let bg_alpha = textureSampleLevel(t_scene_backdrop, s_env_cube, screen_uv, 0.0).a;
      let trans_factor = (base.r + base.g + base.b) / 3.0;
      let backdrop_a = 1.0 - (1.0 - bg_alpha) * trans_factor;
      alpha = clamp(alpha * mix(1.0, backdrop_a, trans_eff), 0.0, 1.0);
    }
  }
  }
${
  noDiscard
    ? '  let lit_air = lit_raw;'
    : `  var lit_air = lit_raw;
  if (is_transparent) {
    lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  }`
}
  var hdr = lit_air;
  if (!skip_fog) {
    hdr = apply_view_fog(lit_air, in.world_pos, is_additive);
  }
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  let lit_enc = kernel_encode_direct_output(lit_safe, u_view.direct_output_params);
  let lit_out = select(lit_enc, lit_enc * alpha, is_premul);
  return vec4<f32>(lit_out, alpha);
}
`
  }`;
}

export const WGSL_KERNEL_4BGL_PBR = standardPbrShader(false, {
  skinned: false,
  extraVec4Count: 0,
  fsSurfaceWgsl: '',
  vertexEntryPoint: 'vs_scene_index',
  fragmentEntryPoint: 'fs_opaque',
});
export const WGSL_KERNEL_4BGL_PBR_SKINNED = standardPbrShader(true, {
  skinned: true,
  extraVec4Count: 0,
  fsSurfaceWgsl: '',
  fragmentEntryPoint: 'fs_opaque',
});
export const WGSL_KERNEL_4BGL_PBR_OPAQUE = standardPbrShader(
  false,
  {
    skinned: false,
    extraVec4Count: 0,
    fsSurfaceWgsl: '',
    vertexEntryPoint: 'vs_scene_index',
    fragmentEntryPoint: 'fs_opaque',
  },
  true,
);
export const WGSL_KERNEL_4BGL_PBR_OPAQUE_SKINNED = standardPbrShader(
  true,
  {
    skinned: true,
    extraVec4Count: 0,
    fsSurfaceWgsl: '',
    fragmentEntryPoint: 'fs_opaque',
  },
  true,
);
export const WGSL_KERNEL_4BGL_PBR_FORWARD_SUN_SHADOW = standardPbrShader(false, {
  skinned: false,
  extraVec4Count: 0,
  fsSurfaceWgsl: '',
  vertexEntryPoint: 'vs_scene_index',
  fragmentEntryPoint: 'fs_forward_sun_shadow',
});

export const WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${kernelPbrBindings(false)}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${buildStandardVertexWgsl(false)}
${KERNEL_WGSL_LOD_COVERAGE}

@fragment
fn fs_temporal(in: VsOut) -> @location(0) vec4<f32> {
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  let view_pos = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  let view_depth = max(-view_pos.z, 0.0);
  return vec4<f32>(0.0, 0.0, log2(1.0 + view_depth), 0.0);
}
`;

function gbufferShader(skinned: boolean): string {
  return /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${kernelPbrBindings(skinned)}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${buildStandardVertexWgsl(skinned)}

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}

${KERNEL_WGSL_PERTURB_NORMAL_ARB}
${KERNEL_WGSL_DIRECT_OUTPUT_ENCODE}

${KERNEL_WGSL_SPECULAR_AA}

${KERNEL_WGSL_ALPHA_HASH}

${KERNEL_MATERIAL_CLIP_HELPER}

${KERNEL_WGSL_LOD_COVERAGE}

struct GBufferOut {
  @location(0) normal_out: vec4<f32>,
  @location(1) diffuse_out: vec4<f32>,
  @location(2) metal_rough_out: vec4<f32>,
  @location(3) roughness_out: vec4<f32>,
};

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> GBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.61803398875);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  // UE 5.8.1 BasePassPixelShader.usf (GeometricSpecularAA) & forgeax_pbr::specular_aa.
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  if (!is_front && u_view.clip_meta.z > 0.5 && (has_cp0 || has_cp1)) {
    let d0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w;
    let d1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w;
    let use_cp0 = has_cp0 && (!has_cp1 || d0 <= d1);
    n = -normalize(select(u_view.clip_plane1.xyz, u_view.clip_plane.xyz, use_cp0));
  }
  let roughness = clamp(specularAntiAliasedRoughness(u_mat.pbr_params.x * mr_tex.g, normal_spread), 0.045, 1.0);
  let metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  let vn_raw = (u_view.view_mat * vec4<f32>(n, 0.0)).xyz;
  let vn_len = length(vn_raw);
  let vn = select(vec3<f32>(0.0, 0.0, 1.0), vn_raw / vn_len, vn_len > 1e-6);
  let n_mode = u32(max(u_view.env_meta.w, 0.0) + 0.5);
  var n_encoded = vn;
  if (n_mode == 1u) {
    n_encoded = vn * 0.5 + vec3<f32>(0.5);
  } else if (n_mode == 2u) {
    n_encoded = n;
  }
  var out: GBufferOut;
  out.normal_out = vec4<f32>(n_encoded, 1.0);
  out.diffuse_out = vec4<f32>(clamp(base, vec3<f32>(0.0), vec3<f32>(1.0)), alpha);
  let q_roughness = round(roughness * 255.0) / 255.0;
  let gb_ior = max(u_mat.physical0.w, 1.0);
  let gb_ior_r = (gb_ior - 1.0) / (gb_ior + 1.0);
  let gb_spec_i = max(u_mat.physical2.z, 0.0);
  let gb_f0_s = min(gb_ior_r * gb_ior_r, 1.0) * clamp(gb_spec_i, 0.0, 2.0);
  out.metal_rough_out = vec4<f32>(metallic, q_roughness, ao, clamp(gb_f0_s / 0.16, 0.0, 1.0));
  out.roughness_out = vec4<f32>(q_roughness, q_roughness, q_roughness, clamp(gb_spec_i, 0.0, 1.0));
  return out;
}
`;
}

export const WGSL_KERNEL_4BGL_GBUFFER = gbufferShader(false);
export const WGSL_KERNEL_4BGL_GBUFFER_SKINNED = gbufferShader(true);

/**
 * Composes a custom 4-BGL surface WGSL program sharing the exact View/Scene/Instance bindings,
 * 48-light Cook-Torrance GGX lighting, shadow PCF, HDR IBL, and fog of `WGSL_KERNEL_4BGL_PBR`.
 */
export function buildKernel4BglCustomSurfaceWgsl(options: Kernel4BglCustomSurfaceOptions): string {
  return standardPbrShader(options.skinned, options);
}

/**
 * Composes a 4-BGL G-Buffer MRT WGSL program (`normal`, `diffuse`, `metal_rough`, `roughness`)
 * reusing the exact `@group(1)` bindings, vertex deformation (`positionNode`), and fragment TSL
 * surface evaluation (`colorNode`, `normalNode`, `roughnessNode`, `metalnessNode`, `alphaTestNode`)
 * of a custom 4-BGL surface shader so `standard-gbuffer` writes true TSL surface channels instead
 * of sampling hijacked standard texture slots.
 */
export function buildKernel4BglCustomGBufferWgsl(
  rawOptions: Kernel4BglCustomSurfaceOptions,
): string {
  const options = packCustomSurfaceOptions(rawOptions) ?? rawOptions;
  const skinned = options.skinned === true;
  const customGroup1 = options.customGroup1BindingsWgsl !== undefined;
  const skipStd = options.skipStdSamples;
  const skipAlbedo = customGroup1 || skipStd?.albedo === true;
  const skipNormal = customGroup1 || skipStd?.normal === true;
  const skipMr = customGroup1 || skipStd?.mr === true;
  const skipOcclusion = customGroup1 || skipStd?.occlusion === true;
  const skipLodFade = options.customObjectParamsXY === true;
  const writesFragDepth = options.fsWritesFragDepth === true;
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(skinned, options.extraVec4Count),
    options,
  );
  const helpers =
    options.helperWgsl !== undefined && options.helperWgsl.length > 0
      ? `${options.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(skinned, options);
  const albedoSampleWgsl = skipAlbedo
    ? '  let tex = vec4<f32>(1.0);'
    : `  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);`;
  const mrSampleWgsl = skipMr
    ? '  let mr_tex = vec4<f32>(1.0);'
    : '  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);';
  const occSampleWgsl = skipOcclusion
    ? '  let occ_tex = 1.0;\n  let eff_tex_a = tex.a;'
    : `  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);`;
  const stdNormalWgsl = skipNormal
    ? ''
    : `
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }`;
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${helpers}${vsWgsl}
${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${skipNormal ? '' : `${KERNEL_WGSL_PERTURB_NORMAL_ARB}\n`}${KERNEL_WGSL_SPECULAR_AA}
${KERNEL_WGSL_ALPHA_HASH}
${KERNEL_MATERIAL_CLIP_HELPER}
${skipLodFade ? '' : `${KERNEL_WGSL_LOD_COVERAGE}\n`}
struct GBufferOut {
  @location(0) normal_out: vec4<f32>,
  @location(1) diffuse_out: vec4<f32>,
  @location(2) metal_rough_out: vec4<f32>,
  @location(3) roughness_out: vec4<f32>,${writesFragDepth ? '\n  @builtin(frag_depth) depth: f32,' : ''}
};

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> GBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
${albedoSampleWgsl}
${mrSampleWgsl}
${occSampleWgsl}
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;${stdNormalWgsl}
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.61803398875);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  var roughness = clamp(specularAntiAliasedRoughness(u_mat.pbr_params.x * mr_tex.g, normal_spread), 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb;${writesFragDepth ? '\n  var frag_depth_out: f32 = in.pos.z;' : ''}
${options.fsSurfaceWgsl}
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }${skipLodFade ? '' : '\n  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));'}
  if ((mat_flags & 2u) != 0u && alpha <= alpha_cutoff) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  let _unused_emissive_ref = emissive.x * 0.0;
  let vn_raw = (u_view.view_mat * vec4<f32>(n, 0.0)).xyz;
  let vn_len = length(vn_raw);
  let vn = select(vec3<f32>(0.0, 0.0, 1.0), vn_raw / vn_len, vn_len > 1e-6);
  let n_mode = u32(max(u_view.env_meta.w, 0.0) + 0.5);
  var n_encoded = vn;
  if (n_mode == 1u) {
    n_encoded = vn * 0.5 + vec3<f32>(0.5);
  } else if (n_mode == 2u) {
    n_encoded = n;
  }
  var out: GBufferOut;
  out.normal_out = vec4<f32>(n_encoded, 1.0 + _unused_emissive_ref);
  out.diffuse_out = vec4<f32>(clamp(base, vec3<f32>(0.0), vec3<f32>(1.0)), alpha);
  let q_roughness = round(roughness * 255.0) / 255.0;
  let gb_ior = max(u_mat.physical0.w, 1.0);
  let gb_ior_r = (gb_ior - 1.0) / (gb_ior + 1.0);
  let gb_f0_s = min(gb_ior_r * gb_ior_r, 1.0) * clamp(specular_intensity, 0.0, 2.0);
  out.metal_rough_out = vec4<f32>(metallic, q_roughness, ao, clamp(gb_f0_s / 0.16, 0.0, 1.0));
  out.roughness_out = vec4<f32>(q_roughness, q_roughness, q_roughness, clamp(specular_intensity, 0.0, 1.0));${writesFragDepth ? '\n  out.depth = frag_depth_out;' : ''}
  return out;
}
`;
}

/**
 * Composes a 4-BGL depth-only shadow shader reusing the exact `@group(1)` material uniform,
 * custom textures/storage buffers, vertex deformation (`positionNode`), and optional fragment
 * alpha-test (`alphaTestNode` / `alphaTest`) of a custom 4-BGL surface shader.
 */
export function buildKernel4BglCustomShadowWgsl(
  rawOptions: Kernel4BglCustomSurfaceOptions & {
    readonly alphaTest?: boolean;
    readonly fsShadowWgsl?: string;
  },
): string {
  const options = packCustomSurfaceOptions(rawOptions) ?? rawOptions;
  const bindings = applyCustomGroup1Wgsl(
    kernelPbrBindings(options.skinned, options.extraVec4Count),
    options,
  );
  const helpers =
    options.helperWgsl !== undefined && options.helperWgsl.length > 0
      ? `${options.helperWgsl}\n`
      : '';
  const vsWgsl = buildStandardVertexWgsl(options.skinned, options)
    .replace('fn vs_main(', 'fn vs_shadow(')
    .replace('out.pos = u_view.view_proj * wp;', 'out.pos = u_view.cascade_vp[0] * wp;');
  const shadowBody = options.fsShadowWgsl ?? options.fsSurfaceWgsl;
  const fsBlock =
    options.alphaTest === true
      ? /* wgsl */ `
@fragment
fn fs_shadow(in: VsOut, @builtin(front_facing) is_front: bool) {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex = textureSample(t_occlusion, s_albedo, mat_uv).r;
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  var alpha = clamp(tex.a * u_mat.albedo.a * in.tint.a, 0.0, 1.0);
  var alpha_cutoff = u_mat.pbr_params.z;
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  var roughness = clamp(u_mat.pbr_params.x * mr_tex.g, 0.045, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));
  var emissive = u_mat.emissive_occ.rgb * emissive_tex;
  let _unused_shadow_refs = vec4<f32>(n.x + roughness + metallic + specular_intensity + ao + emissive.x + n_sample_raw.x + dpos_dx.x + dpos_dy.x + duv_dx.x + duv_dy.x, 0.0, 0.0, 0.0);
  if (_unused_shadow_refs.w > 1e30) { discard; }
${shadowBody}
  if (alpha <= alpha_cutoff) {
    discard;
  }
}`
      : '';
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${helpers}${vsWgsl}
${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${fsBlock}
`;
}

/** Uniform-buffer 3D PBR shader requiring zero storage buffers (runs identically on WebGL2 WASM & GLES 3.2 without vertex SSBOs). */
function uniformPbrShader(skinned: boolean, instanced = false): string {
  const skinBinding = skinned
    ? `
@group(0) @binding(11) var t_bones: texture_2d<f32>;

fn fb_load_bone(idx: u32) -> mat4x4<f32> {
  let tx = i32((idx & 63u) * 4u);
  let ty = i32(idx >> 6u);
  return mat4x4<f32>(
    textureLoad(t_bones, vec2<i32>(tx, ty), 0),
    textureLoad(t_bones, vec2<i32>(tx + 1, ty), 0),
    textureLoad(t_bones, vec2<i32>(tx + 2, ty), 0),
    textureLoad(t_bones, vec2<i32>(tx + 3, ty), 0),
  );
}`
    : instanced
      ? `
struct FallbackInstancePage {
  worlds: array<mat4x4<f32>, 128>,
};
@group(0) @binding(11) var<uniform> u_page: FallbackInstancePage;`
      : '';
  const skinInputs = skinned
    ? `
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,`
    : instanced
      ? `
  @builtin(instance_index) inst: u32,`
      : '';
  const skinTransform = skinned
    ? `  var model_mat = u_draw.world;
  let slot_raw = u32(max(u_draw.uv_xform1.z, 0.0) + 0.5);
  if (slot_raw > 0u) {
    let wsum = weights.x + weights.y + weights.z + weights.w;
    if (wsum > 1e-5) {
      let base_j = slot_raw - 1u;
      let blended =
        fb_load_bone(base_j + u32(max(joints.x, 0.0) + 0.5)) * weights.x +
        fb_load_bone(base_j + u32(max(joints.y, 0.0) + 0.5)) * weights.y +
        fb_load_bone(base_j + u32(max(joints.z, 0.0) + 0.5)) * weights.z +
        fb_load_bone(base_j + u32(max(joints.w, 0.0) + 0.5)) * weights.w;
      if (u_draw.uv_xform1.w > 0.5) {
        model_mat = u_draw.world * blended;
      } else {
        model_mat = blended;
      }
    }
  }`
    : instanced
      ? `  let model_mat = u_page.worlds[min(inst, 127u)];`
      : `  let model_mat = u_draw.world;`;
  return /* wgsl */ `
const PI: f32 = 3.14159265359;
struct DrawUniform {
  world: mat4x4<f32>,
  albedo: vec4<f32>,
  emissive_occ: vec4<f32>,
  pbr_params: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  light_meta: vec4<u32>,
};
struct FallbackLight {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  meta_inner_decay: vec4<f32>,
};
struct FallbackSceneUniform {
  view_proj: mat4x4<f32>,
  camera_pos_exposure: vec4<f32>,
  sky_color_intensity: vec4<f32>,
  ground_color_light_count: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
  fog_params2: vec4<f32>,
  clip_plane: vec4<f32>,
  cascade_vp: array<mat4x4<f32>, 4>,
  cascade_atlas_rect: array<vec4<f32>, 4>,
  cascade_splits: vec4<f32>,
  // x = texelX, y = texelY, z = depthBias, w = normalBias
  shadow_meta: vec4<f32>,
  // x = cascadeCount (0..4), y = shadowIntensity, z = filterProfile, w = hasContactMask (0|1)
  shadow_params: vec4<f32>,
  lights: array<FallbackLight, 32>,
  light_channels: array<vec4<u32>, 32>,
  atmo_aerial: array<vec4<f32>, 7>,
  view_mat: mat4x4<f32>,
  cluster_grid: vec4<u32>,
  cluster_near_far_log_vp: vec4<f32>,
  cluster_tex_meta: vec4<u32>,
  direct_output_params: vec4<f32>,
  ssr_prev_view_proj: mat4x4<f32>,
  ssr_params: vec4<f32>,
  ssr_proj_meta: vec4<f32>,
  shadow_pcss_params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_draw: DrawUniform;
@group(0) @binding(1) var t_albedo: texture_2d<f32>;
@group(0) @binding(2) var s_albedo: sampler;
@group(0) @binding(3) var<uniform> u_scene: FallbackSceneUniform;
@group(0) @binding(4) var t_normal: texture_2d<f32>;
@group(0) @binding(5) var t_metallic_roughness: texture_2d<f32>;
@group(0) @binding(6) var t_emissive: texture_2d<f32>;
@group(0) @binding(7) var t_occlusion: texture_2d<f32>;
@group(0) @binding(8) var t_shadow: texture_depth_2d;
@group(0) @binding(9) var s_shadow: sampler_comparison;
@group(0) @binding(10) var t_contact_mask: texture_2d<f32>;${skinBinding}
@group(0) @binding(12) var t_env_cube: texture_cube<f32>;
@group(0) @binding(13) var t_cluster_data: texture_2d<u32>;
@group(0) @binding(14) var t_hzb: texture_2d<f32>;
@group(0) @binding(15) var t_ssao_mask: texture_2d<f32>;
@group(0) @binding(28) var t_ssr_history: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) v_color: vec3<f32>,
  @location(5) world_b: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinInputs}
) -> VsOut {
${skinTransform}
  let wp = model_mat * vec4<f32>(pos, 1.0);
  var o: VsOut;
  o.pos = u_scene.view_proj * wp;
  o.world_pos = wp.xyz;
  let c0 = model_mat[0].xyz;
  let c1 = model_mat[1].xyz;
  let c2 = model_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  o.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
  o.uv = uv;
  let has_vcolor = tangent.w > 1.5;
  o.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (model_mat * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    o.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    o.world_b = cross(o.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    o.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    o.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }
  return o;
}

${kernelWgslTransformUv('u_draw', 'fb_transform_uv')}

${KERNEL_WGSL_PERTURB_NORMAL_ARB}
${KERNEL_WGSL_DIRECT_OUTPUT_ENCODE}

${KERNEL_WGSL_HDR_GUARD}

${kernelWgslApplyFog('u_scene', 'fb_apply_fog')}
${kernelWgslApplyTransparentAerial('u_scene', 'fb_apply_transparent_aerial')}

${KERNEL_WGSL_IBL_ENERGY_COMP}

${KERNEL_WGSL_PBR_BRDF}

fn fb_load_cluster_texel(texel: u32) -> vec4<u32> {
  let width = max(textureDimensions(t_cluster_data).x, 1u);
  return textureLoad(t_cluster_data, vec2<i32>(i32(texel % width), i32(texel / width)), 0);
}

fn fb_load_cluster_word(word: u32) -> u32 {
  return fb_load_cluster_texel(word >> 2u)[word & 3u];
}

fn fb_load_cluster_light(index: u32) -> FallbackLight {
  let first = index * 5u;
  return FallbackLight(
    bitcast<vec4<f32>>(fb_load_cluster_texel(first)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 1u)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 2u)),
    bitcast<vec4<f32>>(fb_load_cluster_texel(first + 3u)),
  );
}

fn fb_load_cluster_light_meta(index: u32) -> vec2<u32> {
  return fb_load_cluster_texel(index * 5u + 4u).xy;
}

fn fb_cluster_cell_range(pixel: vec2<f32>, world_pos: vec3<f32>) -> vec2<u32> {
  let _unused_pixel = pixel;
  let gx = u_scene.cluster_grid.x;
  let gy = u_scene.cluster_grid.y;
  let gz = u_scene.cluster_grid.z;
  let near_z = u_scene.cluster_near_far_log_vp.x;
  let log_far = u_scene.cluster_near_far_log_vp.z;
  let clip = u_scene.view_proj * vec4<f32>(world_pos, 1.0);
  let inv_w = 1.0 / max(abs(clip.w), 1e-6);
  let ndc_x = clamp(clip.x * inv_w, -1.0, 1.0);
  let ndc_y = clamp(clip.y * inv_w, -1.0, 1.0);
  let view_z = (u_scene.view_mat * vec4<f32>(world_pos, 1.0)).z;
  let cx = clamp(u32(max(floor((ndc_x * 0.5 + 0.5) * f32(gx)), 0.0)), 0u, gx - 1u);
  let cy = clamp(u32(max(floor((ndc_y * 0.5 + 0.5) * f32(gy)), 0.0)), 0u, gy - 1u);
  var cz: u32 = 0u;
  if (view_z < -near_z && log_far > 0.0) {
    let raw_slice = floor(log(-view_z / near_z) / log_far * f32(gz));
    cz = min(u32(max(raw_slice, 0.0)), gz - 1u);
  }
  let cell = cz * gy * gx + cy * gx + cx;
  let grid_base = u_scene.cluster_tex_meta.x + cell * 2u;
  return vec2<u32>(fb_load_cluster_word(grid_base), fb_load_cluster_word(grid_base + 1u));
}

fn fb_calc_receiver_plane_gradient(m: mat4x4<f32>, n: vec3<f32>) -> vec2<f32> {
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let sx = length(r0);
  let sy = length(r1);
  let sz = length(r2);
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6)) {
    return vec2<f32>(0.0);
  }
  let nz = dot(r2, n) / sz;
  let num = vec2<f32>(
    -2.0 * dot(r0, n) * sz / (sx * sx),
    2.0 * dot(r1, n) * sz / (sy * sy),
  );
  let denom = max(abs(nz), length(vec3<f32>(num, nz)) * 0.0872665);
  if (!(denom > 1e-6)) {
    return vec2<f32>(0.0);
  }
  return num * select(-1.0, 1.0, nz >= 0.0) / denom;
}

var<private> FB_SHADOW_PCSS_DISK: array<vec2<f32>, 32> = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

fn fb_shadow_compare(
  uv: vec2<f32>,
  ref_d: f32,
  atlas_dims: vec2<f32>,
  tile_lo_px: vec2<f32>,
  tile_hi_px: vec2<f32>,
) -> f32 {
  let pos = uv * atlas_dims - vec2<f32>(0.5);
  let base_p = floor(pos);
  let phase_p = fract(pos);
  let lo_p = clamp(base_p, tile_lo_px, tile_hi_px);
  let hi_p = clamp(base_p + vec2<f32>(1.0), tile_lo_px, tile_hi_px);
  let s00 = textureLoad(t_shadow, vec2<i32>(lo_p), 0);
  let s10 = textureLoad(t_shadow, vec2<i32>(i32(hi_p.x), i32(lo_p.y)), 0);
  let s01 = textureLoad(t_shadow, vec2<i32>(i32(lo_p.x), i32(hi_p.y)), 0);
  let s11 = textureLoad(t_shadow, vec2<i32>(hi_p), 0);
  let l00 = select(0.0, 1.0, ref_d < s00 || s00 >= 1.0);
  let l10 = select(0.0, 1.0, ref_d < s10 || s10 >= 1.0);
  let l01 = select(0.0, 1.0, ref_d < s01 || s01 >= 1.0);
  let l11 = select(0.0, 1.0, ref_d < s11 || s11 >= 1.0);
  return mix(mix(l00, l10, phase_p.x), mix(l01, l11, phase_p.x), phase_p.y);
}

fn fb_shadow_dir_pcss(
  origin_px: vec2<f32>,
  cascade_idx: u32,
  biased_depth: f32,
  grad_px: vec2<f32>,
  tile_lo_px: vec2<f32>,
  tile_hi_px: vec2<f32>,
  world_texel: f32,
  depth_span: f32,
  profile: u32,
) -> f32 {
  let base_texel = vec2<i32>(floor(origin_px));
  let hash = u32(max(base_texel.x, 0)) * 1664525u + u32(max(base_texel.y, 0)) * 1013904223u + (cascade_idx + 1u) * 374761393u;
  let angle = f32(hash % 6283u) * 0.001;
  let cs = cos(angle);
  let sn = sin(angle);
  let raw_radius = select(2.0, 3.0, profile == 5u);
  let raw_taps = select(8u, 16u, profile == 5u);
  let compare_taps = select(16u, 32u, profile == 5u);
  let tile_lo_i = vec2<i32>(tile_lo_px);
  let tile_hi_i = vec2<i32>(tile_hi_px);
  let lo_i = min(tile_lo_i + vec2<i32>(1), tile_hi_i);
  let hi_i = max(lo_i, tile_hi_i - vec2<i32>(1));
  var blocker_depth = 0.0;
  var blocker_count = 0u;
  var compare_radius = 0.5;
  var lit_sum = 0.0;
  for (var s = 0u; s < raw_taps + compare_taps; s = s + 1u) {
    if (s == raw_taps) {
      if (blocker_count == 0u) {
        return 1.0;
      }
      let avg_blocker = blocker_depth / f32(blocker_count);
      let world_dist = max(0.0, biased_depth - avg_blocker) * depth_span;
      let tan_radius = select(0.00872665, u_scene.shadow_pcss_params.x, u_scene.shadow_pcss_params.x > 0.0);
      let max_penumbra = select(4.0, u_scene.shadow_pcss_params.y, u_scene.shadow_pcss_params.y > 0.0);
      let penumbra = clamp(world_dist * tan_radius / max(world_texel, 1e-6), 0.0, max_penumbra);
      compare_radius = max(0.5, penumbra);
    }
    let is_raw = s < raw_taps;
    let idx = select(s - raw_taps, s, is_raw);
    let rad = select(compare_radius, raw_radius, is_raw);
    let pt = FB_SHADOW_PCSS_DISK[idx];
    let off = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * rad;
    let tap_i = clamp(base_texel + vec2<i32>(round(off)), lo_i, hi_i);
    let tap_center = vec2<f32>(tap_i) + vec2<f32>(0.5);
    let plane_dz = dot(grad_px, tap_center - origin_px);
    let stored_d = textureLoad(t_shadow, tap_i, 0);
    if (is_raw) {
      let corr_d = stored_d - min(0.0, plane_dz);
      if (stored_d >= 0.0 && stored_d < 1.0 && corr_d < biased_depth) {
        blocker_depth = blocker_depth + corr_d;
        blocker_count = blocker_count + 1u;
      }
    } else {
      let tap_ref = clamp(biased_depth + min(0.0, plane_dz), 0.0, 1.0);
      lit_sum = lit_sum + select(0.0, 1.0, tap_ref < stored_d || stored_d >= 1.0);
    }
  }
  return lit_sum / f32(compare_taps);
}

fn fb_sample_dir_cascade(cascade_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>) -> vec2<f32> {
  let m_sh = u_scene.cascade_vp[cascade_idx];
  let normal_bias = u_scene.shadow_meta.w;
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * normal_bias, 1.0);
  let sh_ndc = sh_clip.xyz / max(sh_clip.w, 1e-5);
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 && tile_uv.y >= 0.002 && tile_uv.y <= 0.998 && sh_ndc.z >= 0.0 && sh_ndc.z <= 1.0;
  if (!in_bounds) {
    return vec2<f32>(1.0, 0.0);
  }
  let rect = u_scene.cascade_atlas_rect[cascade_idx];
  let texel = u_scene.shadow_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let suv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let filter_flags = u32(max(u_scene.shadow_params.z, 0.0) + 0.5);
  let filter_profile = filter_flags & 0xfu;
  let use_plane_grad = (filter_flags & 16u) == 0u;
  let grad = select(vec2<f32>(0.0), fb_calc_receiver_plane_gradient(m_sh, geom_n), use_plane_grad);
  let inv_rect = vec2<f32>(1.0) / max(rect.zw, vec2<f32>(1e-5));
  let tile_texel = texel * inv_rect;
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sz_sh = length(r2_sh);
  let abs_nz_sh = abs(dot(r2_sh, geom_n)) / max(sz_sh, 1e-6);
  let slope_sep = 2.0 * max(abs(grad.x) * tile_texel.x, abs(grad.y) * tile_texel.y);
  let normal_sep = select(
    0.0,
    normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && normal_bias > 0.0,
  );
  let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);
  let ref_d = clamp(sh_ndc.z - u_scene.shadow_meta.z - receiver_slope_bias, 0.0, 1.0);
  let atlas_dims = vec2<f32>(textureDimensions(t_shadow, 0));
  let tile_origin_px = floor(rect.xy * atlas_dims + vec2<f32>(0.5));
  let tile_size_px = max(floor(rect.zw * atlas_dims + vec2<f32>(0.5)), vec2<f32>(1.0));
  let tile_lo_px = tile_origin_px;
  let tile_hi_px = tile_origin_px + tile_size_px - vec2<f32>(1.0);
  if (filter_profile == 4u || filter_profile == 5u) {
    let grad_px = grad / tile_size_px;
    let origin_px = suv * atlas_dims;
    let r0_sh = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
    let sx_sh = max(length(r0_sh), 1e-6);
    let world_texel = (2.0 / sx_sh) / tile_size_px.x;
    let depth_span = 1.0 / max(sz_sh, 1e-6);
    let lit_pcss = fb_shadow_dir_pcss(
      origin_px,
      cascade_idx,
      ref_d,
      grad_px,
      tile_lo_px,
      tile_hi_px,
      world_texel,
      depth_span,
      filter_profile,
    );
    return vec2<f32>(lit_pcss, 1.0);
  }
  let tap_count = select(5u, 1u, filter_profile == 1u);
  var lit = 0.0;
  for (var tap = 0u; tap < tap_count; tap = tap + 1u) {
    var tap_uv = suv;
    if (tap == 1u) {
      tap_uv = clamp(suv + vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 2u) {
      tap_uv = clamp(suv - vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 3u) {
      tap_uv = clamp(suv + vec2<f32>(0.0, texel.y), min_uv, max_uv);
    } else if (tap == 4u) {
      tap_uv = clamp(suv - vec2<f32>(0.0, texel.y), min_uv, max_uv);
    }
    let tap_ref = select(
      ref_d,
      clamp(ref_d + min(0.0, dot(grad, (tap_uv - suv) * inv_rect)), 0.0, 1.0),
      tap > 0u,
    );
    lit = lit + fb_shadow_compare(tap_uv, tap_ref, atlas_dims, tile_lo_px, tile_hi_px);
  }
  lit = lit * select(0.2, 1.0, filter_profile == 1u);
  return vec2<f32>(lit, 1.0);
}

fn fb_sample_spot_shadow(slot_idx: u32, world_pos: vec3<f32>, geom_n: vec3<f32>) -> f32 {
  let m_sh = u_scene.cascade_vp[slot_idx];
  let sh_clip = m_sh * vec4<f32>(world_pos + geom_n * max(u_scene.shadow_meta.w, 0.02), 1.0);
  if (sh_clip.w <= 1e-5) {
    return 1.0;
  }
  let sh_ndc = sh_clip.xyz / sh_clip.w;
  let tile_uv = vec2<f32>(sh_ndc.x * 0.5 + 0.5, 0.5 - sh_ndc.y * 0.5);
  if (tile_uv.x < 0.002 || tile_uv.x > 0.998 || tile_uv.y < 0.002 || tile_uv.y > 0.998 || sh_ndc.z < 0.0 || sh_ndc.z > 1.0) {
    return 1.0;
  }
  let rect = u_scene.cascade_atlas_rect[slot_idx];
  let texel = u_scene.shadow_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let suv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let ref_d = clamp(sh_ndc.z - max(u_scene.shadow_meta.z, 0.0005), 0.0, 1.0);
  let atlas_dims = vec2<f32>(textureDimensions(t_shadow, 0));
  let tile_origin_px = floor(rect.xy * atlas_dims + vec2<f32>(0.5));
  let tile_size_px = max(floor(rect.zw * atlas_dims + vec2<f32>(0.5)), vec2<f32>(1.0));
  let tile_lo_px = tile_origin_px;
  let tile_hi_px = tile_origin_px + tile_size_px - vec2<f32>(1.0);
  let spot_taps = select(5u, 1u, u_scene.shadow_meta.x < 0.0);
  var lit = 0.0;
  for (var tap = 0u; tap < spot_taps; tap = tap + 1u) {
    var tap_uv = suv;
    if (tap == 1u) {
      tap_uv = clamp(suv + vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 2u) {
      tap_uv = clamp(suv - vec2<f32>(texel.x, 0.0), min_uv, max_uv);
    } else if (tap == 3u) {
      tap_uv = clamp(suv + vec2<f32>(0.0, texel.y), min_uv, max_uv);
    } else if (tap == 4u) {
      tap_uv = clamp(suv - vec2<f32>(0.0, texel.y), min_uv, max_uv);
    }
    lit = lit + fb_shadow_compare(tap_uv, ref_d, atlas_dims, tile_lo_px, tile_hi_px);
  }
  return lit * 0.2;
}

fn fb_sample_dir_shadow(world_pos: vec3<f32>, geom_n: vec3<f32>) -> f32 {
  let cascade_count = max(1u, min(u32(u_scene.shadow_params.x + 0.5), 4u));
  let cam_dist = length(world_pos - u_scene.camera_pos_exposure.xyz);
  var chosen: u32 = cascade_count - 1u;
  if (cascade_count > 1u) {
    if (cam_dist <= u_scene.cascade_splits.x) {
      chosen = 0u;
    } else if (cascade_count > 2u && cam_dist <= u_scene.cascade_splits.y) {
      chosen = 1u;
    } else if (cascade_count > 3u && cam_dist <= u_scene.cascade_splits.z) {
      chosen = 2u;
    }
  }
  let max_attempts = min(2u, cascade_count - chosen);
  for (var attempt = 0u; attempt < max_attempts; attempt = attempt + 1u) {
    let s = fb_sample_dir_cascade(chosen + attempt, world_pos, geom_n);
    if (s.y > 0.5) {
      return s.x;
    }
  }
  return 1.0;
}

${kernelWgslInlineSsrHelper('s_albedo')}
@fragment
fn fs_opaque(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let mat_uv = fb_transform_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  if (dot(u_scene.clip_plane.xyz, u_scene.clip_plane.xyz) > 0.0 &&
      dot(in.world_pos, u_scene.clip_plane.xyz) + u_scene.clip_plane.w < 0.0) {
    discard;
  }
  let mat_flags = u32(max(u_draw.pbr_params.w, 0.0) + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let base = tex.rgb * u_draw.albedo.rgb * v_col;
  let alpha = clamp(eff_tex_a * u_draw.albedo.a, 0.0, 1.0);
  if ((mat_flags & 2u) != 0u && alpha <= u_draw.pbr_params.z) {
    discard;
  }
  let is_transparent = (mat_flags & 1u) != 0u;
  let is_premul = (mat_flags & 1024u) != 0u;
  let is_additive = (mat_flags & 8192u) != 0u;
  let skip_fog = (mat_flags & 64u) != 0u;
  let is_unlit = (mat_flags & 8u) != 0u;
  var lit_raw = base * u_scene.camera_pos_exposure.w;
  if (!is_unlit) {

  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_draw.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  }

  let roughness = clamp(u_draw.pbr_params.x * mr_tex.g, 0.045, 1.0);
  let metallic = clamp(u_draw.pbr_params.y * mr_tex.b, 0.0, 1.0);
  var ao = mix(1.0, occ_tex, clamp(u_draw.emissive_occ.w, 0.0, 1.0));
  if (u_scene.ssr_proj_meta.w > 0.5 && !is_transparent) {
    let ssao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
    let ssao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), ssao_dims - vec2<i32>(1));
    ao = ao * textureLoad(t_ssao_mask, ssao_px, 0).r;
  }
  let emissive = u_draw.emissive_occ.rgb * emissive_tex;

  let v_raw = u_scene.camera_pos_exposure.xyz - in.world_pos;
  let v_len = length(v_raw);
  let v_persp = select(vec3<f32>(0.0, 0.0, 1.0), v_raw / v_len, v_len > 1e-5);
  let vp_row3 = vec3<f32>(u_scene.view_proj[0].w, u_scene.view_proj[1].w, u_scene.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  // Reverse-Z orthographic projection maps near -> 1 and far -> 0, so +row2(view_proj) points toward the camera.
  let ortho_raw = vec3<f32>(u_scene.view_proj[0].z, u_scene.view_proj[1].z, u_scene.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 1e-4);
  let spec_int = f32(u_draw.light_meta.y) * 0.001;
  let f0_dielectric = vec3<f32>(0.04) * spec_int;
  let spec_f90 = clamp(spec_int, 0.0, 1.0);
  let f0 = mix(f0_dielectric, base, metallic);

  let recv_shadow = u_draw.normal_extra.w > 0.5;
  var fb_dir_shadow = 1.0;
  if (recv_shadow && u_scene.shadow_params.x > 0.5) {
    fb_dir_shadow = fb_sample_dir_shadow(in.world_pos, geom_n);
  }
  var fb_contact_vis = 1.0;
  if (recv_shadow && !is_transparent && u_scene.shadow_params.w > 0.5) {
    let cm_dims = vec2<i32>(textureDimensions(t_contact_mask, 0));
    let cm_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cm_dims - vec2<i32>(1));
    fb_contact_vis = textureLoad(t_contact_mask, cm_px, 0).r;
  }

  var direct = vec3<f32>(0.0);
  var primary_dir_done = false;
  let fb_cl_active = u_scene.cluster_grid.x > 0u;
  var fb_cl_dir_count: u32 = 0u;
  var fb_cl_range = vec2<u32>(0u, 0u);
  if (fb_cl_active) {
    fb_cl_dir_count = u_scene.cluster_grid.w;
    fb_cl_range = fb_cluster_cell_range(in.pos.xy, in.world_pos);
  }
  let light_count = min(u32(max(u_scene.ground_color_light_count.w, 0.0) + 0.5), 32u);
  let fb_total_iters = select(light_count, fb_cl_dir_count + fb_cl_range.y, fb_cl_active);
  for (var li = 0u; li < fb_total_iters; li = li + 1u) {
    var lt: FallbackLight;
    var lt_channels: u32 = 0xffffffffu;
    var lt_spot_slot_plus_one: u32 = 0u;
    if (fb_cl_active) {
      var cl_idx: u32 = 0u;
      if (li < fb_cl_dir_count) {
        cl_idx = fb_load_cluster_word(u_scene.cluster_tex_meta.z + li);
      } else {
        cl_idx = fb_load_cluster_word(u_scene.cluster_tex_meta.y + fb_cl_range.x + (li - fb_cl_dir_count));
      }
      let cl_meta = fb_load_cluster_light_meta(cl_idx);
      lt_channels = cl_meta.x;
      lt_spot_slot_plus_one = cl_meta.y;
      if ((lt_channels & u_draw.light_meta.x) == 0u) {
        continue;
      }
      lt = fb_load_cluster_light(cl_idx);
    } else {
      lt_channels = u_scene.light_channels[li].x;
      lt_spot_slot_plus_one = u_scene.light_channels[li].y;
      if ((lt_channels & u_draw.light_meta.x) == 0u) {
        continue;
      }
      lt = u_scene.lights[li];
    }
    let kind = u32(max(lt.meta_inner_decay.x, 0.0) + 0.5);
    var l_dir = vec3<f32>(0.0, 1.0, 0.0);
    var atten = 1.0;
    if (kind == 0u) {
      let ld_len = length(lt.direction_intensity.xyz);
      l_dir = select(vec3<f32>(0.0, 1.0, 0.0), -lt.direction_intensity.xyz / ld_len, ld_len > 1e-5);
      if (!primary_dir_done) {
        primary_dir_done = true;
        if (u_scene.shadow_params.x > 0.5 && recv_shadow) {
          atten = atten * mix(1.0, fb_dir_shadow, clamp(u_scene.shadow_params.y, 0.0, 1.0));
        }
        atten = atten * fb_contact_vis;
      }
    } else {
      let to_l = lt.position_range.xyz - in.world_pos;
      let raw_dist_sq = dot(to_l, to_l);
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l_dir = to_l / dist;
      let decay = lt.meta_inner_decay.z;
      let rng = lt.position_range.w;
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
      if (kind == 2u) {
        let sd_len = length(lt.direction_intensity.xyz);
        let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), lt.direction_intensity.xyz / sd_len, sd_len > 1e-5);
        let cos_a = dot(-l_dir, spot_dir);
        let outer_c = lt.color_outer_cos.w;
        let inner_c = max(lt.meta_inner_decay.y, outer_c + 0.001);
        atten = atten * smoothstep(outer_c, inner_c, cos_a);
        let spot_slot_plus_one = lt_spot_slot_plus_one;
        if (spot_slot_plus_one > 0u && recv_shadow) {
          let sp_vis = fb_sample_spot_shadow(spot_slot_plus_one - 1u, in.world_pos, geom_n);
          atten = atten * mix(1.0, sp_vis, clamp(lt.meta_inner_decay.w, 0.0, 1.0));
        }
      }
    }
    let radiance = lt.color_outer_cos.rgb * lt.direction_intensity.w * atten;
    direct = direct + eval_pbr_brdf(n, v, l_dir, base, f0, 1.0, roughness, metallic, ndotv) * radiance;
  }

  let hemi = mix(u_scene.ground_color_light_count.rgb, u_scene.sky_color_intensity.rgb, n.y * 0.5 + 0.5);
  let r2 = roughness * roughness;
  let off_smooth = clamp(1.0 - r2, 0.0, 1.0);
  let off_lerp = off_smooth * (sqrt(off_smooth) + r2);
  let r_dir = normalize(mix(n, reflect(-v, n), off_lerp));
  let sky_i = u_scene.sky_color_intensity.w;
  var env_rad = u_scene.sky_color_intensity.rgb * sky_i;
  var env_irr = hemi * sky_i;
  if (u_scene.fog_params2.y > 0.5) {
    let max_mip = max(u_scene.fog_params2.z, 0.0);
    let is_pmrem = u_scene.fog_params2.y > 1.5;
    let spec_max_mip = select(max_mip, max(max_mip - 1.0, 0.0), is_pmrem);
    let r_clamped = clamp(roughness, 0.0, 1.0);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let ibl_scale = max(u_scene.fog_params2.w, 0.0) * max(u_draw.normal_extra.z, 0.0);
    env_rad = textureSampleLevel(t_env_cube, s_albedo, r_dir, spec_mip).rgb * ibl_scale;
    env_irr = textureSampleLevel(t_env_cube, s_albedo, n, max_mip).rgb * ibl_scale;
  }
  if (u_scene.ssr_params.x > 0.5 && !is_transparent && roughness < u_scene.ssr_params.w) {
    let ssr_r = normalize(reflect(-v, n));
    let ssr_hit = kernel_trace_inline_ssr(
      in.world_pos,
      n,
      ssr_r,
      roughness,
      u_scene.view_proj,
      u_scene.ssr_prev_view_proj,
      u_scene.ssr_params,
      u_scene.ssr_proj_meta,
    );
    if (ssr_hit.a > 0.0) {
      let ssr_rad = ssr_hit.rgb / max(u_scene.camera_pos_exposure.w, 1e-4);
      env_rad = mix(env_rad, ssr_rad, ssr_hit.a);
    }
  }
  let ambient = eval_ibl_multiscatter(base, base, f0_dielectric, spec_f90, roughness, metallic, ndotv, ao, env_rad, env_irr, 1.0);
  lit_raw = (ambient + direct + emissive) * u_scene.camera_pos_exposure.w;
  }

  var lit_air = lit_raw;
  if (is_transparent) {
    lit_air = fb_apply_transparent_aerial(lit_raw, in.world_pos, is_additive);
  }
  var hdr = lit_air;
  if (!skip_fog) {
    hdr = fb_apply_fog(lit_air, in.world_pos, is_additive);
  }
  let lit_safe = select(kernel_sanitize_hdr(hdr), kernel_sanitize_signed_hdr(hdr), is_unlit);
  let lit_enc = kernel_encode_direct_output(lit_safe, u_scene.direct_output_params);
  let lit_out = select(lit_enc, lit_enc * alpha, is_premul);
  return vec4<f32>(lit_out, alpha);
}
`;
}

export const WGSL_KERNEL_UNIFORM_PBR = uniformPbrShader(false);
export const WGSL_KERNEL_UNIFORM_PBR_INSTANCED = uniformPbrShader(false, true);
export const WGSL_KERNEL_UNIFORM_PBR_SKINNED = uniformPbrShader(true);

// Canonical #5410 Bloom stages built on @forgeax/engine-shader `bloom-filter.wgsl`
// (`bloomGaussian` + `bloomAttachmentColor` round-to-nearest-even for `rg11b10ufloat`).
export const WGSL_KERNEL_BLOOM_EXTRACT_H = /* wgsl */ `
struct BloomUniform {
  // x = threshold, y = intensity, z = radius, w = packed (1.0 when target is rg11b10ufloat)
  params: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
${BLOOM_FILTER_WGSL}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let texel = max(textureSampleLevel(t_src, s_src, in.uv, 0.0).rgb, vec3<f32>(0.0));
  let thresh = u_bloom.params.x;
  let packed = u_bloom.params.w > 0.5;
  if (thresh < 0.0) { return vec4<f32>(bloomAttachmentColor(texel, packed), 1.0); }
  let lum = min(dot(texel, vec3<f32>(0.2126, 0.7152, 0.0722)), 65504.0);
  let alpha = smoothstep(thresh, thresh + 0.01, lum);
  return vec4<f32>(bloomAttachmentColor(texel * alpha, packed), 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_BLUR_H = /* wgsl */ `
struct BloomHorizontalParams {
  level: f32,
  pad0: f32,
  pad1: f32,
  packed: f32,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_params: BloomHorizontalParams;
${KERNEL_FULLSCREEN_TRIANGLE}
${BLOOM_FILTER_WGSL}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let step = vec2<f32>(1.0 / f32(textureDimensions(t_src).x), 0.0);
  let color = bloomGaussian(t_src, s_src, in.uv, step, u32(u_params.level + 0.5));
  return vec4<f32>(bloomAttachmentColor(color, u_params.packed > 0.5), 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_BLUR_V = /* wgsl */ `
struct BloomVerticalParams {
  level: f32,
  weight: f32,
  coarserWeight: f32,
  packed: f32,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var t_coarser: texture_2d<f32>;
@group(0) @binding(2) var s_src: sampler;
@group(0) @binding(3) var<uniform> u_params: BloomVerticalParams;
${KERNEL_FULLSCREEN_TRIANGLE}
${BLOOM_FILTER_WGSL}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let step = vec2<f32>(0.0, 1.0 / f32(textureDimensions(t_src).y));
  var color = bloomGaussian(t_src, s_src, in.uv, step, u32(u_params.level + 0.5)) * u_params.weight;
  if (u_params.coarserWeight > 0.0) {
    color += textureSampleLevel(t_coarser, s_src, in.uv, 0.0).rgb * u_params.coarserWeight;
  }
  return vec4<f32>(bloomAttachmentColor(color, u_params.packed > 0.5), 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_COMPOSITE = /* wgsl */ `
struct BloomUniform {
  // x = threshold, y = intensity, z = radius, w = packed
  params: vec4<f32>,
};
@group(0) @binding(0) var t_bloom: texture_2d<f32>;
@group(0) @binding(1) var s_bloom: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  // v0 holds the normalized coarse-to-fine accumulation ((1/3) * sum_i w_i * mip_i).
  let glow = textureSampleLevel(t_bloom, s_bloom, in.uv, 0.0).rgb;
  return vec4<f32>(glow * (u_bloom.params.y * 3.0), 1.0);
}
`;
/** Multi-curve Output Transform composed directly from `@forgeax/engine-shader` `tone-mapping.wgsl`, `output-encoding.wgsl`, `color-lut.wgsl`, and `standard-output-v2.wgsl`. */
export const WGSL_KERNEL_TONEMAP_OUTPUT = buildStandardOutputKernelWgsl({
  withColorLut: false,
  linearLdr: false,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'uniform',
});
export const WGSL_KERNEL_TONEMAP_OUTPUT_LUT = buildStandardOutputKernelWgsl({
  withColorLut: true,
  linearLdr: false,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'uniform',
});
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR = buildStandardOutputKernelWgsl({
  withColorLut: false,
  linearLdr: true,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'uniform',
});
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT = buildStandardOutputKernelWgsl({
  withColorLut: true,
  linearLdr: true,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'uniform',
});
export const WGSL_KERNEL_TONEMAP_OUTPUT_AE_TEX = buildStandardOutputKernelWgsl({
  withColorLut: false,
  linearLdr: false,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'texture',
});
export const WGSL_KERNEL_TONEMAP_OUTPUT_LUT_AE_TEX = buildStandardOutputKernelWgsl({
  withColorLut: true,
  linearLdr: false,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'texture',
});
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR_AE_TEX = buildStandardOutputKernelWgsl({
  withColorLut: false,
  linearLdr: true,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'texture',
});
export const WGSL_KERNEL_TONEMAP_LINEAR_LDR_LUT_AE_TEX = buildStandardOutputKernelWgsl({
  withColorLut: true,
  linearLdr: true,
  entryPoint: 'fs_grade',
  aeCandidateKind: 'texture',
});

export const WGSL_KERNEL_FXAA = kernelFxaaShader(true);

export const WGSL_KERNEL_DEBUG_LINES = kernelDebugLinesShader();

export const WGSL_KERNEL_UI_OVERLAY = /* wgsl */ `
@group(0) @binding(0) var t_ui: texture_2d<f32>;
@group(0) @binding(1) var s_ui: sampler;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(t_ui, s_ui, in.uv);
  let rgb = select(vec3<f32>(0.0), clamp(c.rgb / max(c.a, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)), c.a > 0.0001);
  return vec4<f32>(rgb, c.a);
}
`;

export const WGSL_KERNEL_UI_OVERLAY_STRAIGHT = /* wgsl */ `
@group(0) @binding(0) var t_ui: texture_2d<f32>;
@group(0) @binding(1) var s_ui: sampler;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(t_ui, s_ui, in.uv);
}
`;

export const WGSL_KERNEL_UI_LAYER_OVERLAY = /* wgsl */ `
struct UiLayerUniform {
  // (x0, y0, width, height) in normalized [0..1] viewport coordinates (top-left origin).
  rect_norm: vec4<f32>,
  // (rect_width_px, rect_height_px, border_radius_px, opacity)
  params: vec4<f32>,
};
@group(0) @binding(0) var t_layer: texture_2d<f32>;
@group(0) @binding(1) var s_layer: sampler;
@group(0) @binding(2) var<uniform> u_layer: UiLayerUniform;
${KERNEL_FULLSCREEN_OUTPUT}
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  let r = u_layer.rect_norm;
  var uvs = array<vec2<f32>, 3>(vec2(0.0, 0.0), vec2(2.0, 0.0), vec2(0.0, 2.0));
  let uv = uvs[idx];
  let px = r.x + uv.x * r.z;
  let py = r.y + uv.y * r.w;
  var o: VsOut;
  o.pos = vec4<f32>(px * 2.0 - 1.0, 1.0 - py * 2.0, 0.0, 1.0);
  o.uv = uv;
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (in.uv.x < 0.0 || in.uv.x > 1.0 || in.uv.y < 0.0 || in.uv.y > 1.0) {
    discard;
  }
  let c = textureSample(t_layer, s_layer, in.uv);
  var alpha = c.a * u_layer.params.w;
  let radius = u_layer.params.z;
  if (radius > 0.0) {
    let half_size = u_layer.params.xy * 0.5;
    let p = (in.uv - vec2<f32>(0.5)) * u_layer.params.xy;
    let r = min(radius, min(half_size.x, half_size.y));
    let q = abs(p) - (half_size - vec2<f32>(r));
    let dist = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r;
    let mask = clamp(0.5 - dist, 0.0, 1.0);
    alpha = alpha * mask;
  }
  if (alpha <= 0.0001) {
    discard;
  }
  let rgb = select(vec3<f32>(0.0), c.rgb / c.a, c.a > 0.0001);
  return vec4<f32>(rgb, alpha);
}
`;

export const WGSL_KERNEL_4BGL_UNLIT_PRIMITIVE = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_STANDARD_MATERIAL_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
${KERNEL_MATERIAL_CLIP_HELPER}
${KERNEL_WGSL_LOD_COVERAGE}

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) v_color: vec4<f32>,
  @location(4) @interpolate(flat) lod_fade: f32,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal_or_color: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let has_vcolor = tangent.w < -0.5;
  out.v_color = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), vec4<f32>(normal_or_color, tangent.x), has_vcolor);
  let has_tint = obj.params0.w > 0.0;
  let tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  out.color = tint;
  out.uv = uv;
  out.lod_fade = obj.params1.x;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  let mat_uv = vec2<f32>(
    u_mat.uv_xform0.x * in.uv.x + u_mat.uv_xform0.z * in.uv.y + u_mat.uv_xform1.x,
    u_mat.uv_xform0.y * in.uv.x + u_mat.uv_xform0.w * in.uv.y + u_mat.uv_xform1.y,
  );
  let tex = textureSample(t_albedo, s_albedo, mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let v_col = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let rgb = tex.rgb * u_mat.albedo.rgb * in.color.rgb * v_col.rgb * u_view.camera_pos_exposure.w;
  let alpha = clamp(tex.a * u_mat.albedo.a * in.color.a * v_col.a, 0.0, 1.0);
  applyLodCoverage(in.pos.xy, in.lod_fade);
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  return vec4<f32>(rgb, alpha);
}
`;

export const WGSL_KERNEL_4BGL_NORMAL = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let wn = (obj.world * vec4<f32>(normal, 0.0)).xyz;
  let vn = (u_view.view_mat * vec4<f32>(wn, 0.0)).xyz;
  let n_len = length(vn);
  out.world_n = select(vec3<f32>(0.0, 0.0, 1.0), vn / n_len, n_len > 1e-6);
  return out;
}

@fragment
fn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  let face_sign = select(-1.0, 1.0, is_front);
  let n = normalize(in.world_n) * face_sign * 0.5 + vec3<f32>(0.5);
  return vec4<f32>(n, 1.0);
}
`;

export const WGSL_KERNEL_4BGL_DEPTH = /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];
  let wp = obj.world * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  let d = clamp(in.pos.z, 0.0, 1.0);
  return vec4<f32>(d, d, d, 1.0);
}
`;

export const WGSL_KERNEL_ENV_BACKGROUND = /* wgsl */ `
struct BgUniform {
  params: vec4<f32>,
  direct_params: vec4<f32>,
};
@group(0) @binding(0) var t_bg: texture_2d<f32>;
@group(0) @binding(1) var s_bg: sampler;
@group(0) @binding(2) var<uniform> u_bg: BgUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
${KERNEL_WGSL_DIRECT_OUTPUT_ENCODE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let hdr = textureSample(t_bg, s_bg, in.uv).rgb * u_bg.params.x * select(1.0, u_bg.direct_params.z, u_bg.direct_params.x > 0.5);
  return vec4<f32>(kernel_encode_direct_output(hdr, u_bg.direct_params), 1.0);
}
`;

// UE 5.8.1 SkyAtmosphere.usf (GetScreenWorldDir): reconstruct world view ray per pixel from
// inverse view-projection, apply environment rotation R^T, and sample cubemap with explicit blur LOD.
export const WGSL_KERNEL_ENV_BACKGROUND_CUBE = /* wgsl */ `
struct BgCubeUniform {
  inv_view_proj: mat4x4<f32>,
  rot_row0: vec4<f32>,
  rot_row1: vec4<f32>,
  rot_row2: vec4<f32>,
  params: vec4<f32>, // [intensity, blur_lod, 0, 0]
  direct_params: vec4<f32>, // [mode+1, encodeSrgb, exposure, 0]
};
@group(0) @binding(0) var t_bg_cube: texture_cube<f32>;
@group(0) @binding(1) var s_bg: sampler;
@group(0) @binding(2) var<uniform> u_bg: BgCubeUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) ndc: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.ndc = p[idx];
  return o;
}
${KERNEL_WGSL_HDR_GUARD}
${KERNEL_WGSL_DIRECT_OUTPUT_ENCODE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let near_w = u_bg.inv_view_proj * vec4<f32>(in.ndc, 1.0, 1.0);
  let far_w = u_bg.inv_view_proj * vec4<f32>(in.ndc, 0.0, 1.0);
  let raw_dir = far_w.xyz / select(far_w.w, 1e-5, abs(far_w.w) < 1e-5)
              - near_w.xyz / select(near_w.w, 1e-5, abs(near_w.w) < 1e-5);
  let dir_len2 = dot(raw_dir, raw_dir);
  let dir = raw_dir * inverseSqrt(max(dir_len2, 1e-12));
  let rot_d = vec3<f32>(
    dot(u_bg.rot_row0.xyz, dir),
    dot(u_bg.rot_row1.xyz, dir),
    dot(u_bg.rot_row2.xyz, dir),
  );
  let rot_len2 = dot(rot_d, rot_d);
  let sample_dir = rot_d * inverseSqrt(max(rot_len2, 1e-12));
  let col = textureSampleLevel(t_bg_cube, s_bg, sample_dir, u_bg.params.y).rgb * u_bg.params.x;
  let hdr = kernel_sanitize_hdr(col) * select(1.0, u_bg.direct_params.z, u_bg.direct_params.x > 0.5);
  return vec4<f32>(kernel_encode_direct_output(hdr, u_bg.direct_params), 1.0);
}
`;

export const KERNEL_SSAO_COS_SIN_TURNS_WGSL = /* wgsl */ `
fn ssao_cos_sin_turns(turns_in: f32) -> vec2<f32> {
  // Pure f32 quadrant-reduced polynomial sin/cos from fractional turns in [0, 1).
  // Avoids cross-backend trig drift (e.g. Lavapipe vs SwiftShader sin/cos) when
  // snapping sample offsets onto integer depth texels.
  let t = fract(turns_in);
  let q4 = t * 4.0;
  let qf = floor(q4 + 0.5);
  let qi = i32(qf) & 3;
  let u = (q4 - qf) * 1.57079633;
  let u2 = u * u;
  let s = u * (1.0 + u2 * (-0.16666667 + u2 * (0.008333333 + u2 * (-0.0001984127))));
  let c = 1.0 + u2 * (-0.5 + u2 * (0.041666668 + u2 * (-0.0013888889 + u2 * 0.000024801587)));
  if (qi == 0) {
    return vec2<f32>(c, s);
  }
  if (qi == 1) {
    return vec2<f32>(-s, c);
  }
  if (qi == 2) {
    return vec2<f32>(-c, -s);
  }
  return vec2<f32>(s, -c);
}
`;

export const WGSL_KERNEL_SSAO_FULL_DEPTH = /* wgsl */ `
struct AoUniform {
  // UE-style InvDeviceZToWorldZTransform + ScreenToViewSpace precomputed on CPU.
  inv_device_z_to_view_z: vec4<f32>,
  screen_to_view: vec4<f32>,
  params: vec4<f32>, // [radius, intensity, inv_w, inv_h]
  extra: vec4<f32>,  // [samples, bias, width, height]
  extra2: vec4<f32>, // [thickness, 0, 0, 0]
};
@group(0) @binding(0) var t_depth: texture_depth_2d;
@group(0) @binding(1) var<uniform> u_ao: AoUniform;

${KERNEL_FULLSCREEN_OUTPUT}

${KERNEL_FULLSCREEN_VERTEX}

fn load_depth_px(px: vec2<i32>, dims: vec2<i32>) -> f32 {
  let c = clamp(px, vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  return textureLoad(t_depth, c, 0);
}

fn view_pos_from_depth(uv: vec2<f32>, d: f32) -> vec3<f32> {
  let zp = u_ao.inv_device_z_to_view_z;
  let is_persp = (abs(zp.z) + abs(zp.w)) > 0.0;
  let denom = zp.z * (1.0 - d) + zp.w * d;
  let persp_z = select(0.0, 1.0 / denom, abs(denom) > 1e-7);
  let z_v = select(zp.x * d + zp.y, persp_z, is_persp);
  let xy_scale = select(1.0, z_v, is_persp);
  let xy = (uv * u_ao.screen_to_view.xy + u_ao.screen_to_view.zw) * xy_scale;
  return vec3<f32>(xy, z_v);
}

${KERNEL_SSAO_COS_SIN_TURNS_WGSL}

@fragment
fn fs_ssao_full_depth(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(max(1, i32(u_ao.extra.z)), max(1, i32(u_ao.extra.w)));
  let dims_f = vec2<f32>(dims);
  let inv_dims = vec2<f32>(1.0) / dims_f;
  let px = clamp(vec2<i32>(in.uv * dims_f), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
  let d0 = load_depth_px(px, dims);
  if (d0 <= 0.0) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let uv0 = (vec2<f32>(px) + 0.5) * inv_dims;
  let is_persp = (abs(u_ao.inv_device_z_to_view_z.z) + abs(u_ao.inv_device_z_to_view_z.w)) > 0.0;
  let p0 = view_pos_from_depth(uv0, d0);
  let radius = max(0.05, u_ao.params.x);
  let view_z = max(abs(p0.z), 0.2);
  let world_height = max(abs(u_ao.screen_to_view.y) * select(1.0, view_z, is_persp), 1e-4);
  let raw_screen_rad_px = (radius * dims_f.y) / world_height;
  if (raw_screen_rad_px < 1.0) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let screen_rad_px = min(raw_screen_rad_px, max(dims_f.y * 0.08, 1.0));
  let du = inv_dims.x;
  let dv = inv_dims.y;
  let p_r = view_pos_from_depth(uv0 + vec2<f32>(du, 0.0), load_depth_px(px + vec2<i32>(1, 0), dims));
  let p_l = view_pos_from_depth(uv0 - vec2<f32>(du, 0.0), load_depth_px(px - vec2<i32>(1, 0), dims));
  let p_d = view_pos_from_depth(uv0 + vec2<f32>(0.0, dv), load_depth_px(px + vec2<i32>(0, 1), dims));
  let p_u = view_pos_from_depth(uv0 - vec2<f32>(0.0, dv), load_depth_px(px - vec2<i32>(0, 1), dims));
  let dx = select(p0 - p_l, p_r - p0, abs(p_r.z - p0.z) < abs(p_l.z - p0.z));
  let dy = select(p0 - p_u, p_d - p0, abs(p_d.z - p0.z) < abs(p_u.z - p0.z));
  let raw_n = cross(dy, dx);
  let n_len = length(raw_n);
  if (n_len < 1e-6) {
    return vec4<f32>(1.0, 1.0, 1.0, 1.0);
  }
  let n = raw_n / n_len;

  let thickness = max(0.05, select(1.5, u_ao.extra2.x, u_ao.extra2.x > 0.0));
  let intensity = clamp(u_ao.params.y, 0.0, 2.0);
  let bias = max(0.005, u_ao.extra.y);
  let sample_count = clamp(i32(u_ao.extra.x + 0.5), 4, 16);
  let noise = fract(52.9829189 * fract(dot(vec2<f32>(px) + 0.5, vec2<f32>(0.06711056, 0.00583715))));

  var occ = 0.0;
  for (var i: i32 = 0; i < sample_count; i = i + 1) {
    let fi = (f32(i) + 0.5) / f32(sample_count);
    let turns = noise + f32(i) * 0.38196601;
    let r_px = 1.0 + (screen_rad_px - 1.0) * sqrt(fi);
    let suv = uv0 + ssao_cos_sin_turns(turns) * r_px * inv_dims;
    if (any(suv < vec2<f32>(0.0)) || any(suv >= vec2<f32>(1.0))) {
      continue;
    }
    let spx = clamp(vec2<i32>(suv * dims_f), vec2<i32>(0, 0), dims - vec2<i32>(1, 1));
    if (all(spx == px)) {
      continue;
    }
    let sd = load_depth_px(spx, dims);
    if (sd <= 0.0) {
      continue;
    }
    let sp = view_pos_from_depth((vec2<f32>(spx) + 0.5) * inv_dims, sd);
    let diff = sp - p0;
    let dist = length(diff);
    if (dist > 1e-4 && dist < radius && abs(diff.z) < thickness) {
      let dir = diff / dist;
      let ndotd = max(dot(n, dir) - bias, 0.0);
      let falloff = 1.0 - (dist / radius);
      occ = occ + ndotd * falloff * falloff;
    }
  }
  let ao = clamp(1.0 - (occ / f32(sample_count)) * intensity * 2.4, 0.15, 1.0);
  return vec4<f32>(ao, ao, ao, 1.0);
}
`;

export const WGSL_KERNEL_HZB_SEED = /* wgsl */ `
@group(0) @binding(0) var t_depth: texture_depth_2d;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_hzb_seed(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_depth, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let d = textureLoad(t_depth, px, 0);
  return vec4<f32>(d, 0.0, 0.0, 1.0);
}
`;

export const WGSL_KERNEL_HZB_REDUCE = /* wgsl */ `
@group(0) @binding(0) var t_src: texture_2d<f32>;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_hzb_reduce(in: VsOut) -> @location(0) vec4<f32> {
  let src_dims = vec2<i32>(textureDimensions(t_src, 0));
  let base = vec2<i32>(in.pos.xy) * 2;
  let max_coord = src_dims - vec2<i32>(1);
  let d00 = textureLoad(t_src, clamp(base, vec2<i32>(0), max_coord), 0).r;
  let d10 = textureLoad(t_src, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), max_coord), 0).r;
  let d01 = textureLoad(t_src, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), max_coord), 0).r;
  let d11 = textureLoad(t_src, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), max_coord), 0).r;
  var d_max = max(max(d00, d10), max(d01, d11));
  if ((src_dims.x & 1) != 0 && base.x + 2 < src_dims.x) {
    let d20 = textureLoad(t_src, clamp(base + vec2<i32>(2, 0), vec2<i32>(0), max_coord), 0).r;
    let d21 = textureLoad(t_src, clamp(base + vec2<i32>(2, 1), vec2<i32>(0), max_coord), 0).r;
    d_max = max(d_max, max(d20, d21));
  }
  if ((src_dims.y & 1) != 0 && base.y + 2 < src_dims.y) {
    let d02 = textureLoad(t_src, clamp(base + vec2<i32>(0, 2), vec2<i32>(0), max_coord), 0).r;
    let d12 = textureLoad(t_src, clamp(base + vec2<i32>(1, 2), vec2<i32>(0), max_coord), 0).r;
    d_max = max(d_max, max(d02, d12));
  }
  return vec4<f32>(d_max, 0.0, 0.0, 1.0);
}
`;

export const WGSL_KERNEL_SSR_HISTORY_COPY = /* wgsl */ `
@group(0) @binding(0) var t_src: texture_2d<f32>;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_ssr_history_copy(in: VsOut) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_src, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dims - vec2<i32>(1));
  return textureLoad(t_src, px, 0);
}
`;

export const WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE = SINGLE_LAYER_MEDIUM_MSAA_PAIRED_WGSL.replace(
  '@group(1) @binding(0) var sourceColor : texture_multisampled_2d<f32>;\n@group(1) @binding(1) var sourceSampler : sampler;\n@group(1) @binding(3) var sourceDepth : texture_depth_multisampled_2d;\n@group(1) @binding(4) var sourceDepthSampler : sampler;',
  '@group(0) @binding(0) var sourceColor : texture_multisampled_2d<f32>;\n@group(0) @binding(1) var sourceDepth : texture_depth_multisampled_2d;',
);

export const WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE_WITH_DEPTH =
  WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE.replace(
    'struct PairedOutput {\n  @location(0) color: vec4<f32>,\n  @location(1) depth: f32,\n}',
    'struct PairedOutput {\n  @location(0) color: vec4<f32>,\n  @location(1) depth: f32,\n  @builtin(frag_depth) fragDepth: f32,\n}',
  ).replace(
    'return PairedOutput(textureLoad(sourceColor, pixel, selected.index), selected.depth);',
    'return PairedOutput(textureLoad(sourceColor, pixel, selected.index), selected.depth, selected.depth);',
  );

export const WGSL_KERNEL_DEPTH_RESOLVE_MSAA = /* wgsl */ `
@group(0) @binding(0) var t_depth_msaa: texture_depth_multisampled_2d;

struct DepthResolveVsOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> DepthResolveVsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: DepthResolveVsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  return o;
}

struct DepthResolveFsOut {
  @location(0) dummy: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

@fragment
fn fs_main(in: DepthResolveVsOut) -> DepthResolveFsOut {
  let dims = vec2<i32>(textureDimensions(t_depth_msaa));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  var nearest = 0.0;
  let numSamples = textureNumSamples(t_depth_msaa);
  for (var s: u32 = 0u; s < numSamples; s = s + 1u) {
    nearest = max(nearest, textureLoad(t_depth_msaa, px, i32(s)));
  }
  return DepthResolveFsOut(vec4<f32>(0.0), nearest);
}
`;

export const WGSL_KERNEL_SHADOW_TILE_EXTRACT = /* wgsl */ `
@group(0) @binding(0) var t_shadow_atlas: texture_depth_2d;

struct ShadowTileVsOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> ShadowTileVsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: ShadowTileVsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  return o;
}

struct ShadowTileFsOut {
  @location(0) dummy: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

@fragment
fn fs_main(in: ShadowTileVsOut) -> ShadowTileFsOut {
  let dims = vec2<i32>(textureDimensions(t_shadow_atlas, 0));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  return ShadowTileFsOut(vec4<f32>(0.0), textureLoad(t_shadow_atlas, px, 0));
}
`;

export const WGSL_KERNEL_PRESENT_BLIT = /* wgsl */ `
@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
${KERNEL_FULLSCREEN_OUTPUT}
${KERNEL_FULLSCREEN_VERTEX}
@fragment
fn fragment(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(picture, s_src, in.uv);
}
`;

function deferredGbufferShader(
  skinned: boolean,
  untextured: boolean,
  withTemporal: boolean,
  compact = false,
  custom?: Kernel4BglCustomSurfaceOptions,
  withCompactSubsurface = false,
): string {
  const compactNoAux = compact && !withTemporal && custom === undefined && !withCompactSubsurface;
  const includeReceiver = !compact || withTemporal || custom !== undefined;
  const bindings =
    custom !== undefined
      ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned, custom.extraVec4Count), custom)
      : untextured
        ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned), {
            skinned,
            extraVec4Count: 0,
            customGroup1BindingsWgsl: '',
            fsSurfaceWgsl: '',
          })
        : kernelPbrBindings(skinned);
  const textureSamplingBlock = untextured
    ? `  let tex = vec4<f32>(1.0);
  let mr_tex = vec4<f32>(1.0);
  let occ_tex = 1.0;
  let eff_tex_a = 1.0;
  let emissive_tex = vec3<f32>(1.0);`
    : `  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex = textureSample(t_albedo, s_albedo, sample_uv);
  let n_sample_raw = textureSample(t_normal, s_albedo, mat_uv).xyz;
  let mr_tex = textureSample(t_metallic_roughness, s_albedo, mat_uv);
  let occ_tex_raw = textureSample(t_occlusion, s_albedo, mat_uv);
  let occ_tex = select(occ_tex_raw.r, 1.0, (mat_flags & 32768u) != 0u);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(occ_tex_raw.r, occ_tex_raw.g, alpha_ch == 1u),
    select(occ_tex_raw.b, occ_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex.a, tex.a * ind_alpha, (mat_flags & 32768u) != 0u);
  let emissive_tex = textureSample(t_emissive, s_albedo, mat_uv).rgb;`;
  const normalPerturbBlock = untextured
    ? ''
    : `  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, mat_uv, duv_dx, duv_dy).r;
  let _bump_hx = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dx, duv_dx, duv_dy).r;
  let _bump_hy = textureSampleGrad(t_normal, s_albedo, mat_uv + duv_dy, duv_dx, duv_dy).r;
  let _bump_n = perturbBumpNormal(in.world_pos, geom_n, u_mat.physical2.w * vec2<f32>(_bump_hx - _bump_h0, _bump_hy - _bump_h0), select(-1.0, 1.0, eff_front));
  if ((mat_flags & 4u) != 0u) {
    n = decode_tangent_normal(n_sample_raw, u_mat.normal_extra.xy, geom_n, in.world_t, in.world_b, dpos_dx, dpos_dy, duv_dx, duv_dy, eff_front);
  } else if ((mat_flags & 16384u) != 0u) {
    n = _bump_n;
  }`;
  return /* wgsl */ `
${KERNEL_STANDARD_VIEW_UNIFORM}
${bindings}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${buildStandardVertexWgsl(skinned, custom)}

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}

${untextured ? '' : KERNEL_WGSL_PERTURB_NORMAL_ARB}

${KERNEL_WGSL_HDR_GUARD}

${kernelWgslApplyFog('u_view', 'apply_view_fog', true)}

${KERNEL_WGSL_SPECULAR_AA}

${KERNEL_WGSL_ALPHA_HASH}

${KERNEL_MATERIAL_CLIP_HELPER}

${KERNEL_WGSL_LOD_COVERAGE}

${KERNEL_WGSL_STANDARD_GBUFFER}
${custom?.helperWgsl !== undefined && custom.helperWgsl.length > 0 ? `\n${custom.helperWgsl}\n` : ''}
fn encodeCompactGeomNormal14(normal: vec3<f32>) -> u32 {
  let n_u = normalize(normal);
  var oct = n_u.xy / max(abs(n_u.x) + abs(n_u.y) + abs(n_u.z), 1e-6);
  if (n_u.z < 0.0) {
    oct = (1.0 - abs(oct.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), oct >= vec2<f32>(0.0));
  }
  let uv = vec2<u32>(round(clamp(oct * 0.5 + 0.5, vec2<f32>(0.0), vec2<f32>(1.0)) * 127.0));
  return (uv.x & 127u) | ((uv.y & 127u) << 7u);
}

struct DeferredGBufferOut {
  @location(0) hdr_emissive: vec4<f32>,
  @location(1) normal_packed: vec2<u32>,
  @location(2) specular_packed: u32,
  @location(3) albedo_packed: u32,${
    compactNoAux ? '' : '\n  @location(4) context_packed: vec2<u32>,'
  }${includeReceiver ? '\n  @location(5) receiver_packed: vec2<u32>,' : ''}${
    withTemporal ? '\n  @location(6) temporal: vec4<f32>,' : ''
  }
};

@fragment
fn ${compact ? 'fs_gbuffer_compact' : 'fs_gbuffer'}(in: VsOut, @builtin(front_facing) is_front: bool) -> DeferredGBufferOut {
  let mat_uv = transform_mat_uv(in.uv);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let duv_dx = dpdx(mat_uv);
  let duv_dy = dpdy(mat_uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
${textureSamplingBlock}
  let v_col = select(vec3<f32>(1.0, 1.0, 1.0), in.v_color, (mat_flags & 32u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  var base = tex.rgb * u_mat.albedo.rgb * in.tint.rgb * v_col;
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.tint.a * v_a, 0.0, 1.0);
  let use_flat = (mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len = length(flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross / flat_len, flat_len > 1e-8);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = in.world_n * inverseSqrt(max(in_n_len2, 1e-12));
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  var n = geom_n;
${normalPerturbBlock}
  let normal_spread = select(geometricNormalSpread(geom_n), 0.0, use_flat);
  let _ah_temporal = select(0.0, 1.0, (u_view.view_flags.x & 512u) != 0u);
  let _ah_rot = fract(f32(u_view.view_flags.x >> 16u) * 0.61803398875);
  alphaHashTemporalSample = vec4<f32>(in.pos.xy, _ah_rot, _ah_temporal);
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
  let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
  if (has_cp0 || has_cp1) {
    let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
    let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
    let clipped = select(
      select(c0 || c1, c0 && c1, u_view.clip_meta.x > 0.5),
      select(c1, c0, has_cp0),
      !(has_cp0 && has_cp1),
    );
    if (clipped) {
      discard;
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, false)) {
    discard;
  }
  applyLodCoverage(in.pos.xy, bitcast<f32>(in.obj_meta.z));
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < alpha_hash_t) {
    discard;
  }
  if (!is_front && u_view.clip_meta.z > 0.5 && (has_cp0 || has_cp1)) {
    let d0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w;
    let d1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w;
    let use_cp0 = has_cp0 && (!has_cp1 || d0 <= d1);
    n = -normalize(select(u_view.clip_plane1.xyz, u_view.clip_plane.xyz, use_cp0));
  }
  let skip_fog = (mat_flags & 64u) != 0u;
  var out: DeferredGBufferOut;
  if ((mat_flags & 8u) != 0u) {
    let unlit_raw = base * u_view.camera_pos_exposure.w;
    let unlit_hdr = select(apply_view_fog(unlit_raw, in.world_pos, false), unlit_raw, skip_fog);
    out.hdr_emissive = vec4<f32>(kernel_sanitize_signed_hdr(unlit_hdr), alpha);
    out.normal_packed = vec2<u32>(0u, 0u);
    out.specular_packed = 0u;
    out.albedo_packed = 0u;${
      compactNoAux ? '' : '\n    out.context_packed = vec2<u32>(0u, 0u);'
    }${includeReceiver ? '\n    out.receiver_packed = vec2<u32>(0u, 0u);' : ''}${
      withTemporal ? '\n    out.temporal = vec4<f32>(0.0, 0.0, 0.0, 1.0);' : ''
    }
    return out;
  }
  var roughness = clamp(specularAntiAliasedRoughness(max(u_mat.pbr_params.x * mr_tex.g, 0.04), normal_spread), 0.04, 1.0);
  var metallic = clamp(u_mat.pbr_params.y * mr_tex.b, 0.0, 1.0);
  let specular_intensity = max(u_mat.physical2.z, 0.0);
  var ao = mix(1.0, occ_tex, clamp(u_mat.emissive_occ.w, 0.0, 1.0));${
    custom !== undefined && custom.fsSurfaceWgsl.length > 0 ? `\n${custom.fsSurfaceWgsl}` : ''
  }
  if ((u_view.view_flags.x & 1024u) != 0u) {
    let qn_u = round(clamp(n * 0.5 + vec3<f32>(0.5), vec3<f32>(0.0), vec3<f32>(1.0)) * 1023.0);
    n = normalize(qn_u * (2.0 / 1023.0) - vec3<f32>(1.0));
    base = round(clamp(base, vec3<f32>(0.0), vec3<f32>(1.0)) * 255.0) * (1.0 / 255.0);
    roughness = max(round(roughness * 255.0) * (1.0 / 255.0), 0.04);
    metallic = round(metallic * 255.0) * (1.0 / 255.0);
    ao = round(ao * 255.0) * (1.0 / 255.0);
  }
  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = max(u_mat.physical3.rgb, vec3<f32>(0.0));
  let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let spec_f90 = clamp(specular_intensity, 0.0, 1.0);
  let emissive = u_mat.emissive_occ.rgb * emissive_tex;
  let clearcoat = clamp(u_mat.physical0.x, 0.0, 1.0);
  var emissive_out = emissive;
  if (clearcoat > 0.0) {
    let to_cam_e = u_view.camera_pos_exposure.xyz - in.world_pos;
    let v_e = to_cam_e / max(length(to_cam_e), 1e-5);
    let ndotv_e = max(dot(n, v_e), 0.001);
    let f_cc_e = 0.04 + 0.96 * pow(clamp(1.0 - ndotv_e, 0.0, 1.0), 5.0);
    emissive_out = emissive_out * (1.0 - clearcoat * f_cc_e);
  }
  let emissive_raw = emissive_out * u_view.camera_pos_exposure.w;
  let emissive_hdr = select(apply_view_fog(emissive_raw, in.world_pos, false), emissive_raw, skip_fog);
  out.hdr_emissive = vec4<f32>(kernel_sanitize_hdr(emissive_hdr), alpha);
  let _np_base = encodeStandardGBufferNormal(n, roughness, ao, false);
  out.normal_packed = ${
    !includeReceiver
      ? withCompactSubsurface
        ? 'vec2<u32>(_np_base.x, _np_base.y | select(0x10000u, 0u, in.obj_meta.x != 0u) | select(0u, 0x20000u, skip_fog) | ((encodeCompactGeomNormal14(geom_n) << 18u) & 0xfffbffffu))'
        : 'vec2<u32>(_np_base.x, _np_base.y | select(0x10000u, 0u, in.obj_meta.x != 0u) | select(0u, 0x20000u, skip_fog) | (encodeCompactGeomNormal14(geom_n) << 18u))'
      : '_np_base'
  };
  out.specular_packed = encodeStandardReflectance(f0_dielectric, spec_f90);
  out.albedo_packed = encodeStandardReflectance(base, metallic);${
    compactNoAux
      ? ''
      : '\n  let probe_row = 0u;\n  let skip_fog_bit = select(0u, 0x100000u, skip_fog);\n  let ctx_word = probe_row | skip_fog_bit | select(STANDARD_GBUFFER_NO_RECEIVE_BIT, 0u, in.obj_meta.x != 0u);\n  let sss_profile = pack4x8unorm(clamp(u_mat.subsurface, vec4<f32>(0.0), vec4<f32>(1.0)));\n  out.context_packed = vec2<u32>(ctx_word, sss_profile);'
  }${
    includeReceiver
      ? '\n  out.receiver_packed = vec2<u32>(encodeStandardReceiverNormal(geom_n), in.obj_meta.y);'
      : ''
  }${withTemporal ? '\n  out.temporal = vec4<f32>(0.0, 0.0, 0.0, 1.0);' : ''}
  return out;
}
`;
}

export const WGSL_KERNEL_DEFERRED_GBUFFER = deferredGbufferShader(false, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED = deferredGbufferShader(true, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED = deferredGbufferShader(false, true, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED = deferredGbufferShader(
  true,
  true,
  false,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_TEMPORAL = deferredGbufferShader(false, false, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_TEMPORAL = deferredGbufferShader(
  true,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_UNTEXTURED_TEMPORAL = deferredGbufferShader(
  false,
  true,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_SKINNED_UNTEXTURED_TEMPORAL = deferredGbufferShader(
  true,
  true,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT = deferredGbufferShader(
  false,
  false,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED = deferredGbufferShader(
  true,
  false,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_UNTEXTURED = deferredGbufferShader(
  false,
  true,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SKINNED_UNTEXTURED = deferredGbufferShader(
  true,
  true,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS = deferredGbufferShader(
  false,
  false,
  false,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED = deferredGbufferShader(
  true,
  false,
  false,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_UNTEXTURED = deferredGbufferShader(
  false,
  true,
  false,
  true,
  undefined,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_COMPACT_SSS_SKINNED_UNTEXTURED = deferredGbufferShader(
  true,
  true,
  false,
  true,
  undefined,
  true,
);

export function buildKernel4BglCustomDeferredGbufferWgsl(
  options: Kernel4BglCustomSurfaceOptions,
): string {
  return deferredGbufferShader(options.skinned, false, false, false, options);
}

function deferredLightingShader(withReflections: boolean, withSubsurface = false): string {
  const entryName = withReflections
    ? withSubsurface
      ? 'fs_standard_deferred_reflections_sss'
      : 'fs_standard_deferred_reflections'
    : withSubsurface
      ? 'fs_standard_deferred_sss'
      : 'fs_standard_deferred';
  const returnType = withReflections
    ? withSubsurface
      ? 'DeferredLightingReflSssOut'
      : 'DeferredLightingReflOut'
    : withSubsurface
      ? 'DeferredLightingSssOut'
      : '@location(0) vec4<f32>';
  const zeroReturn = withReflections
    ? withSubsurface
      ? 'DeferredLightingReflSssOut(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0))'
      : 'DeferredLightingReflOut(vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0))'
    : withSubsurface
      ? 'DeferredLightingSssOut(vec4<f32>(0.0), vec4<f32>(0.0))'
      : 'vec4<f32>(0.0)';
  const outStruct = withReflections
    ? withSubsurface
      ? `struct DeferredLightingReflSssOut {
  @location(0) color: vec4<f32>,
  @location(1) reflection_fallback: vec4<f32>,
  @location(2) specular_response: vec4<f32>,
  @location(3) subsurface_diffuse: vec4<f32>,
};`
      : `struct DeferredLightingReflOut {
  @location(0) color: vec4<f32>,
  @location(1) reflection_fallback: vec4<f32>,
  @location(2) specular_response: vec4<f32>,
};`
    : withSubsurface
      ? `struct DeferredLightingSssOut {
  @location(0) color: vec4<f32>,
  @location(1) subsurface_diffuse: vec4<f32>,
};`
      : '';
  const finalReturn = withSubsurface
    ? withReflections
      ? `  let sss_profile = textureLoad(t_gbuf_context, px, 0).g;
  let sss_active = standardSubsurfaceActive(sss_profile);
  let total_diff_irr = (direct_diff_irr + indirect_diff_irr) * u_view.camera_pos_exposure.w;
  let split_spec_raw = (direct_spec + direct_area) * u_view.camera_pos_exposure.w;
  let full_dd_raw = (base * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area) * u_view.camera_pos_exposure.w;
  let dd_raw = select(full_dd_raw, split_spec_raw, sss_active);
  let lit_diffuse_direct = kernel_sanitize_hdr(select(apply_view_fog(dd_raw, world_pos, true), dd_raw, skip_fog));
  let refl_raw = indirect_specular * u_view.camera_pos_exposure.w;
  let refl_fallback = kernel_sanitize_hdr(select(apply_view_fog(refl_raw, world_pos, true), refl_raw, skip_fog));
  let sss_diff_out = select(vec3<f32>(0.0), kernel_sanitize_hdr(total_diff_irr), sss_active);
  return DeferredLightingReflSssOut(
    vec4<f32>(lit_diffuse_direct, 0.0),
    vec4<f32>(refl_fallback, 1.0),
    vec4<f32>(spec_env_response, roughness),
    vec4<f32>(sss_diff_out, 0.0),
  );`
      : `  let sss_profile = textureLoad(t_gbuf_context, px, 0).g;
  let sss_active = standardSubsurfaceActive(sss_profile);
  let total_diff_irr = (direct_diff_irr + indirect_diff_irr) * u_view.camera_pos_exposure.w;
  let split_spec_raw = (direct_spec + direct_area + indirect_specular) * u_view.camera_pos_exposure.w;
  let full_lit_raw = (base * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area + indirect_specular) * u_view.camera_pos_exposure.w;
  let lit_raw = select(full_lit_raw, split_spec_raw, sss_active);
  let lit_out = kernel_sanitize_hdr(select(apply_view_fog(lit_raw, world_pos, true), lit_raw, skip_fog));
  let sss_diff_out = select(vec3<f32>(0.0), kernel_sanitize_hdr(total_diff_irr), sss_active);
  return DeferredLightingSssOut(
    vec4<f32>(lit_out, 0.0),
    vec4<f32>(sss_diff_out, 0.0),
  );`
    : withReflections
      ? `  let lit_dd_raw = (base * (direct_diff_irr + indirect_diff_irr) + direct_spec + direct_area) * u_view.camera_pos_exposure.w;
  let lit_diffuse_direct = kernel_sanitize_hdr(select(apply_view_fog(lit_dd_raw, world_pos, true), lit_dd_raw, skip_fog));
  let refl_raw = indirect_specular * u_view.camera_pos_exposure.w;
  let refl_fallback = kernel_sanitize_hdr(select(apply_view_fog(refl_raw, world_pos, true), refl_raw, skip_fog));
  return DeferredLightingReflOut(
    vec4<f32>(lit_diffuse_direct, 0.0),
    vec4<f32>(refl_fallback, 1.0),
    vec4<f32>(spec_env_response, roughness),
  );`
      : `  let lit_raw = (base * (direct_diff_irr + indirect_diff_irr) + indirect_specular + direct_spec + direct_area) * u_view.camera_pos_exposure.w;
  let lit_out = kernel_sanitize_hdr(select(apply_view_fog(lit_raw, world_pos, true), lit_raw, skip_fog));
  return vec4<f32>(lit_out, 0.0);`;
  return /* wgsl */ `
const PI: f32 = 3.14159265359;

${KERNEL_STANDARD_VIEW_UNIFORM}
${KERNEL_SCENE_OBJECT}
struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};
struct LightTreeNode {
  box_min: vec3<f32>,
  skip: u32,
  box_max: vec3<f32>,
  light: u32,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var t_gbuf_normal: texture_2d<u32>;
@group(1) @binding(1) var t_gbuf_specular: texture_2d<u32>;
@group(1) @binding(2) var t_gbuf_albedo: texture_2d<u32>;
@group(1) @binding(3) var t_gbuf_context: texture_2d<u32>;
@group(1) @binding(4) var t_gbuf_receiver: texture_2d<u32>;
@group(1) @binding(6) var t_screen_ao: texture_2d<f32>;
@group(1) @binding(7) var s_deferred: sampler;
@group(1) @binding(8) var t_scene_depth: texture_depth_2d;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow: texture_depth_2d;
@group(2) @binding(3) var s_shadow: sampler_comparison;
@group(2) @binding(5) var t_env_cube: texture_cube<f32>;
@group(2) @binding(6) var s_env_cube: sampler;
@group(2) @binding(7) var t_scene_backdrop: texture_2d<f32>;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(16) var<storage, read> s_cluster_data: array<u32>;
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${KERNEL_FULLSCREEN_OUTPUT}

@vertex
fn vs_standard_deferred(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}

${KERNEL_WGSL_IBL_ENERGY_COMP}
${PBR_LIGHTING}
${KERNEL_CLUSTER_LOOKUP_WGSL}
${KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES}
${KERNEL_REFLECTION_PROBE_ARRAY_WGSL}
${KERNEL_WGSL_STANDARD_GBUFFER}
${KERNEL_WGSL_HDR_GUARD}
${kernelWgslApplyFog('u_view', 'apply_view_fog', true)}

${outStruct}

fn decodeCompactGeomNormal14(bits: u32) -> vec3<f32> {
  let oct = vec2<f32>(f32(bits & 127u), f32((bits >> 7u) & 127u)) * (2.0 / 127.0) - 1.0;
  var gn = vec3<f32>(oct, 1.0 - abs(oct.x) - abs(oct.y));
  let fold = max(-gn.z, 0.0);
  gn = vec3<f32>(gn.xy + select(vec2<f32>(fold), vec2<f32>(-fold), gn.xy >= vec2<f32>(0.0)), gn.z);
  return normalize(gn);
}

@fragment
fn ${entryName}(in: VsOut) -> ${returnType} {
  let px = vec2<i32>(in.pos.xy);
  let packed_normal = textureLoad(t_gbuf_normal, px, 0).rg;
  if (!standardGBufferValid(packed_normal)) {
    return ${zeroReturn};
  }
  let depth = textureLoad(t_scene_depth, px, 0);
  if (depth <= 0.0) {
    return ${zeroReturn};
  }
  let dims = vec2<f32>(textureDimensions(t_gbuf_normal, 0));
  let uv_px = in.pos.xy / max(dims, vec2<f32>(1.0));
  let ndc = vec4<f32>(uv_px.x * 2.0 - 1.0, 1.0 - uv_px.y * 2.0, depth, 1.0);
  let world_h = u_view.inv_view_proj * ndc;
  let world_pos = world_h.xyz / max(abs(world_h.w), 1e-6) * select(-1.0, 1.0, world_h.w >= 0.0);

  let nr = decodeStandardGBufferNormal(packed_normal);
  let n = nr.xyz;
  let roughness = max(nr.w, 0.04);
  let mat_ao = standardGBufferOcclusion(packed_normal);
  let ao_dims = textureDimensions(t_screen_ao, 0);
  let screen_ao = select(
    1.0,
    textureLoad(t_screen_ao, clamp(px, vec2<i32>(0), vec2<i32>(ao_dims) - vec2<i32>(1)), 0).r,
    ao_dims.x > 1u || ao_dims.y > 1u,
  );
  let ao = mat_ao * screen_ao;

  let albedo_metallic = decodeStandardReflectance(textureLoad(t_gbuf_albedo, px, 0).r);
  let base = albedo_metallic.rgb;
  let metallic = albedo_metallic.a;
  let refl = decodeStandardGBufferReflectance(albedo_metallic, textureLoad(t_gbuf_specular, px, 0).r, packed_normal);
  let f0_dielectric = refl.dielectricSpecular.rgb;
  let spec_f90 = mix(refl.dielectricSpecular.a, 1.0, metallic);
  let f0 = refl.response.rgb;

  let compact_no_aux = (u_view.view_flags.x & 4096u) != 0u;
  var recv_shadow = true;
  var skip_fog = false;
  var probe_row = 0u;
  var geom_n = n;
  var light_channels = 0xffffffffu;
  if (compact_no_aux) {
    recv_shadow = (packed_normal.y & 0x10000u) == 0u;
    skip_fog = (packed_normal.y & 0x20000u) != 0u;
    probe_row = 0u;
    geom_n = decodeCompactGeomNormal14(packed_normal.y >> 18u);
  } else {
    let ctx = textureLoad(t_gbuf_context, px, 0).r;
    recv_shadow = (ctx & STANDARD_GBUFFER_NO_RECEIVE_BIT) == 0u;
    skip_fog = (ctx & 0x100000u) != 0u;
    probe_row = ctx & 0x0fffffu;
    let recv_raw = textureLoad(t_gbuf_receiver, px, 0).rg;
    geom_n = decodeStandardReceiverNormal(recv_raw.x);
    light_channels = recv_raw.y;
  }

  let to_cam = u_view.camera_pos_exposure.xyz - world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 0.001);

  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
    clamp((f0 - base * metallic) / max(kd_one_minus_m, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)),
    kd_one_minus_m > 1e-3,
  );
  let shadow_idx = u_view.light_meta.z;

  var direct_diff_irr = vec3<f32>(0.0);
  var direct_spec = vec3<f32>(0.0);
  var direct_area = vec3<f32>(0.0);
  var contact_applied = false;
  let _cl_active = s_cluster_data[0u] > 0u;
  var _cl_dir_count: u32 = 0u;
  var _cl_dir_offset: u32 = 16u;
  var _cl_idx_offset: u32 = 16u;
  var _cl_range = vec2<u32>(0u, 0u);
  if (_cl_active) {
    _cl_dir_count = s_cluster_data[10u];
    _cl_dir_offset = s_cluster_data[9u];
    _cl_idx_offset = s_cluster_data[8u];
    _cl_range = kernel_cluster_cell_range(in.pos.xy, world_pos);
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
      let i_node_in = all(world_pos >= i_node.box_min) && all(world_pos <= i_node.box_max);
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
    let light = s_lights[i];
    if (!lightingChannelsMatch(light.flags_meta.w, light_channels)) {
      continue;
    }
    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, world_pos)) {
        continue;
      }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = light.extra;
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
      rect_color = eval_rect_area_light(
        n, v, world_pos, base, f0, spec_f90, roughness, metallic, ndotv,
        light.position_range.xyz, half_w, half_h, lcol,
      );
      if (!any(rect_color > vec3<f32>(0.0))) {
        continue;
      }
    } else if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      spec_l = l;
      if (recv_shadow && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        let is_primary_dir = i == shadow_idx;
        if (is_primary_dir || light.flags_meta.z > 0u) {
          let dir_sh = decode_light_shadow_params(light.extra);
          let dir_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary_dir);
          let d_bias = select(dir_sh.y, u_view.ground_color_bias.w, is_primary_dir);
          let n_bias = select(dir_sh.z, u_view.clip_meta.y, is_primary_dir);
          let d_vis = eval_dir_shadow_unified(
            world_pos,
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
      }
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && recv_shadow) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }
      atten = atten * kernel_cloud_shadow(l, world_pos);
    } else {
      let to_light = light.position_range.xyz - world_pos;
      let raw_dist_sq = dot(to_light, to_light);
      let range = light.position_range.w;
      if (range > 0.0 && range < 1e8 && raw_dist_sq >= range * range) {
        continue;
      }
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l = to_light / dist;
      let ps = punctual_specular_source(l, to_light, light.source_ext, n, v, roughness * roughness);
      spec_l = ps.l;
      spec_energy = ps.energy;
      let extra = light.extra;
      let decay = extra.y;
      let inv_rng_sq = select(0.0, 1.0 / (range * range), range > 0.0 && range < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);
      if (kind == 2u) {
        let sd_len = length(light.direction_intensity.xyz);
        let spot_dir = select(vec3<f32>(0.0, -1.0, 0.0), light.direction_intensity.xyz / sd_len, sd_len > 1e-6);
        let cos_theta = dot(-l, spot_dir);
        let outer_cos = light.color_outer_cos.w;
        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);
        atten = atten * cone;
      }
      if (atten > 0.0 && recv_shadow && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_slot = u32(p_cast.y);
            let p_sh_int = clamp(extra.z, 0.0, 1.0);
            let p_near = max(p_cast.z, 0.02);
            let p_far = max(p_cast.w, p_near + 0.5);
            let p_has_bias = light.direction_intensity.z > 0.5;
            let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
            let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
            let p_sh = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, world_pos, geom_n, p_bias, p_nbias);
            atten = atten * mix(1.0, p_sh, p_sh_int);
          }
        } else if (kind == 2u) {
          let spot_slot = spot_shadow_for(i);
          if (spot_slot >= 0) {
            let sp_sh = decode_light_shadow_params(extra);
            let sp = sample_spot_shadow_pcf(u32(spot_slot), world_pos, geom_n, l, sp_sh.y, sp_sh.z);
            if (sp.y > 0.5) {
              atten = atten * mix(1.0, sp.x, sp_sh.x);
            }
          }
        }
      }
    }
    if (kind == 3u || (atten > 0.0 && light.direction_intensity.w > 0.0)) {
      let light_mod = kernel_light_modulation(i, light, world_pos);
      if (kind == 3u) {
        direct_area = direct_area + rect_color * light_mod;
      } else if (any(light_mod > vec3<f32>(0.0))) {
        let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * light_mod;
        let brdf = eval_pbr_brdf_split(n, v, l, spec_l, spec_energy, f0, spec_f90, roughness, ndotv, ms_comp, kd_f0_d, kd_one_minus_m);
        direct_diff_irr = direct_diff_irr + brdf.diffuse_irr * radiance;
        direct_spec = direct_spec + brdf.specular * radiance;
      }
    }
  }

  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_len = length(hemi_dir);
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), hemi_dir / hemi_len, hemi_len > 1e-4);
  let hemi = mix(u_view.ground_color_bias.rgb, u_view.sky_color_intensity.rgb, dot(n, hemi_up) * 0.5 + 0.5);
  let has_env = u_view.env_meta.x > 0.0;
  let sky_i = max(u_view.sky_color_intensity.w, 0.0);
  let _probe_eval = eval_view_light_probes(world_pos, n);
  let probe_blend = select(0.0, _probe_eval.w, probe_row > 0u);
  let probe_irr = _probe_eval.rgb;
  let base_hemi_irr = mix(hemi * sky_i, probe_irr, probe_blend);
  let _dfg = env_approximate_dfg(roughness, ndotv);
  let _ems = clamp(1.0 - _dfg.x - _dfg.y, 0.0, 1.0);
  let _single_d = f0_dielectric * _dfg.x + vec3<f32>(_dfg.y * spec_f90);
  let _multi_d = environmentMultiScattering(_single_d, _ems, f0_dielectric);
  let _single_m = base * _dfg.x + vec3<f32>(_dfg.y);
  let _multi_m = environmentMultiScattering(_single_m, _ems, base);
  let _single = mix(_single_d, _single_m, metallic);
  let _multi = mix(_multi_d, _multi_m, metallic);
  let _r2 = roughness * roughness;
  let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), _r2) - 1.0 + ao, 0.0, 1.0);
  let _kd = max(vec3<f32>(1.0) - _single_d - _multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
  let spec_env_response = _single * _spec_ao + _multi * ao;

  var indirect_diff_irr = _kd * base_hemi_irr * ao;
  var indirect_specular = vec3<f32>(0.0);
  let _def_off_s = clamp(1.0 - _r2, 0.0, 1.0);
  let r_dir = normalize(mix(n, reflect(-v, n), _def_off_s * (sqrt(_def_off_s) + _r2)));
  let _rp_def = eval_scene_reflection_probes(world_pos, r_dir, roughness);
  if (has_env) {
    let ibl_scale = u_view.env_meta.x;
    let is_pmrem = u_view.env_meta.z > 0.5;
    let spec_max_mip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), is_pmrem);
    let r_clamped = clamp(roughness, 0.0, 1.0);
    let spec_mip = clamp(r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip, 0.0, spec_max_mip);
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_dir_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    let env_rad_sky = textureSampleLevel(t_env_cube, s_env_cube, r_dir_rot, spec_mip).rgb * ibl_scale;
    let env_rad = mix(env_rad_sky, _rp_def.rgb, _rp_def.a);
    var env_irr_raw = textureSampleLevel(t_env_cube, s_env_cube, n_rot, u_view.env_meta.y).rgb * ibl_scale;
    if (u_view.env_sky_sh[6].w > 0.5) {
      let _sh_lin = vec4<f32>(n_rot, 1.0);
      let _sh_quad = n_rot.xyzz * n_rot.yzzx;
      let _sh_diff = n_rot.x * n_rot.x - n_rot.y * n_rot.y;
      let _sh_a = vec3<f32>(
        dot(u_view.env_sky_sh[0], _sh_lin),
        dot(u_view.env_sky_sh[1], _sh_lin),
        dot(u_view.env_sky_sh[2], _sh_lin),
      );
      let _sh_b = vec3<f32>(
        dot(u_view.env_sky_sh[3], _sh_quad),
        dot(u_view.env_sky_sh[4], _sh_quad),
        dot(u_view.env_sky_sh[5], _sh_quad),
      );
      env_irr_raw = max(_sh_a + _sh_b + u_view.env_sky_sh[6].xyz * _sh_diff, vec3<f32>(0.0)) * ibl_scale;
    }
    let env_irr = mix(env_irr_raw, probe_irr, probe_blend);
    indirect_specular = env_rad * _single * _spec_ao + env_irr * _multi * ao;
    indirect_diff_irr = indirect_diff_irr + _kd * env_irr * ao;
  } else {
    let sky_irradiance_only = (u_view.view_flags.x & 256u) != 0u;
    if ((sky_i > 0.0 || probe_blend > 0.0 || _rp_def.a > 0.0) && !sky_irradiance_only) {
      let solid_rad = mix(u_view.sky_color_intensity.rgb * sky_i, _rp_def.rgb, _rp_def.a);
      indirect_specular = solid_rad * _single * _spec_ao + base_hemi_irr * _multi * ao;
    }
  }
${finalReturn}
}
`;
}

export const WGSL_KERNEL_DEFERRED_LIGHTING = deferredLightingShader(false, false);
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS = deferredLightingShader(true, false);
export const WGSL_KERNEL_DEFERRED_LIGHTING_SUBSURFACE = deferredLightingShader(false, true);
export const WGSL_KERNEL_DEFERRED_LIGHTING_REFLECTIONS_SUBSURFACE = deferredLightingShader(
  true,
  true,
);
