// Skinned & custom shadow caster layout resolution and Tier 1 / Tier 2 VSM raster helpers.
// Keeps `vsm-controller.ts` concise while supporting skinned meshes and custom shadow materials
// directly in Virtual Shadow Maps without falling back to CSM.

import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import {
  RENDER_STATE_CULL_BACK,
  RENDER_STATE_CULL_FRONT,
  RENDER_STATE_CULL_NONE,
} from '../kernel-primitives.js';
import type { CachedCustomShaderRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import type { KernelStandardMaterialInput } from '../types.js';
import type { VsmRasterMeshLayoutSpec } from './vsm-controller.js';
import { resolveOpaqueRasterLayout } from './vsm-opaque-layout.js';
import {
  VSM_RASTER_DRAW_UNIFORM_BYTES,
  VSM_RASTER_SHARED_GROUP0_BGL,
  WGSL_VSM_RASTER_EPILOGUE,
  WGSL_VSM_RASTER_HEADER,
} from './vsm-raster-projection-wgsl.js';

const GPU_STAGE_VERTEX = 0x1;
const GPU_STAGE_FRAGMENT = 0x2;
const GPU_STAGE_VF = GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT;
const CULL_BITS_MASK = 0x3 << 3;

/** Applies optional `shadowCullMode` onto VSM raster state bits (preserving frontFaceCw). */
export function resolveVsmShadowCullStateBits(
  baseBits: number,
  matInput: KernelStandardMaterialInput,
): number {
  const cull = matInput.shadowCullMode;
  if (cull === undefined) return baseBits;
  const cleared = baseBits & ~CULL_BITS_MASK;
  if (cull === 'front') return (cleared | RENDER_STATE_CULL_FRONT) >>> 0;
  if (cull === 'none') return (cleared | RENDER_STATE_CULL_NONE) >>> 0;
  return (cleared | RENDER_STATE_CULL_BACK) >>> 0;
}

/**
 * Tier 1 fast-path check: returns `true` when a material's `customShadowShaderKey` only exists
 * for `shadowCullMode` or standard packed vertex streams without custom vertex deformation,
 * displacement, alpha-hash, alphaMap, clipShadows, or custom WGSL discard.
 */
export function canUseStandardVsmRasterForCustomShadow(
  matInput: KernelStandardMaterialInput,
  customRec: CachedCustomShaderRecord | undefined,
): boolean {
  if (
    matInput.surfaceModuleWgsl !== undefined ||
    matInput.displacementTextureKey !== undefined ||
    matInput.alphaTextureKey !== undefined ||
    matInput.alphaHash === true ||
    matInput.clipShadows === true
  ) {
    return false;
  }
  if (customRec?.options.customMaterialLayout !== undefined) {
    return false;
  }
  return true;
}

// Match the original template conversion on the first read only for non-scalar inputs.
function splitKeyValue(value: unknown, initial?: number | string): number | string {
  if (typeof value === 'number' || typeof value === 'string') return value;
  return initial ?? `${value}`;
}

function resolveMaskedSplitRasterLayout(
  mesh: CachedMeshRecord,
): VsmRasterMeshLayoutSpec | undefined {
  const streams = mesh.vertexStreams;
  if (mesh.hasSplitStreams !== true || streams === undefined || streams.length < 2) {
    return undefined;
  }
  const posStream = streams[0];
  if (posStream === undefined) return undefined;
  const posAttr = posStream.attributes.find((a) => a.shaderLocation === 0) ?? {
    shaderLocation: 0,
    offset: 0,
    format: 'float32x3' as const,
  };
  for (let sIdx = 1; sIdx < streams.length; sIdx++) {
    const st = streams[sIdx];
    const uvAttr = st?.attributes.find((a) => a.shaderLocation === 2);
    if (st === undefined || uvAttr === undefined) continue;
    const mask = (1 << 0) | (1 << sIdx);
    // Preserve the original key reads and coercions before reading the bound attributes.
    const firstPositionStride = splitKeyValue(posStream.arrayStride);
    const firstPositionOffset = splitKeyValue(posAttr.offset);
    const firstUvStride = splitKeyValue(st.arrayStride);
    const firstUvOffset = splitKeyValue(uvAttr.offset);
    const firstUvFormat = splitKeyValue(uvAttr.format);

    const positionStride = posStream.arrayStride;
    const positionOffset = posAttr.offset;
    const positionFormat = posAttr.format;
    const uvStride = st.arrayStride;
    const uvOffset = uvAttr.offset;
    const uvFormat = uvAttr.format;

    const pStride = splitKeyValue(positionStride, firstPositionStride);
    const pOffset = splitKeyValue(positionOffset, firstPositionOffset);
    const uStride = splitKeyValue(uvStride, firstUvStride);
    const uOffset = splitKeyValue(uvOffset, firstUvOffset);
    const uFormat = splitKeyValue(uvFormat, firstUvFormat);
    const suffix =
      positionFormat === 'float32x3' || typeof positionFormat !== 'string'
        ? ''
        : `:${positionFormat}`;
    return {
      key: `mk:sp:${mask}:${pStride}:${pOffset}:${uStride}:${uOffset}:${uFormat}${suffix}`,
      masked: true,
      skinned: false,
      vertexLayoutId: 1,
      vertexStreamMask: mask,
      layouts: [
        {
          arrayStride: positionStride,
          stepMode: 'vertex',
          attributes: [{ shaderLocation: 0, offset: positionOffset, format: positionFormat }],
        },
        {
          arrayStride: uvStride,
          stepMode: 'vertex',
          attributes: [{ shaderLocation: 2, offset: uvOffset, format: uvFormat }],
        },
      ],
    };
  }
  return undefined;
}

function findSplitSkinAndUvStreams(
  streams: NonNullable<CachedMeshRecord['vertexStreams']>,
  masked: boolean,
): { readonly skinIdx: number; readonly uvIdx: number } {
  let skinIdx = -1;
  let uvIdx = -1;
  for (let i = 1; i < streams.length; i++) {
    const st = streams[i];
    if (!st) continue;
    if (skinIdx < 0 && st.attributes.some((a) => a.shaderLocation === 4)) skinIdx = i;
    if (masked && uvIdx < 0 && st.attributes.some((a) => a.shaderLocation === 2)) uvIdx = i;
  }
  return { skinIdx, uvIdx };
}

function buildSplitSkinnedRasterLayout(
  streams: NonNullable<CachedMeshRecord['vertexStreams']>,
  masked: boolean,
): VsmRasterMeshLayoutSpec | undefined {
  const posStream = streams[0];
  if (posStream === undefined) return undefined;
  const { skinIdx, uvIdx } = findSplitSkinAndUvStreams(streams, masked);
  if (skinIdx < 1) return undefined;
  const skinStream = streams[skinIdx];
  const jAttr = skinStream?.attributes.find((a) => a.shaderLocation === 4);
  const wAttr = skinStream?.attributes.find((a) => a.shaderLocation === 5);
  if (!skinStream || !jAttr || !wAttr) return undefined;

  const posAttr = posStream.attributes.find((a) => a.shaderLocation === 0) ?? {
    shaderLocation: 0,
    offset: 0,
    format: 'float32x3' as const,
  };
  let mask = (1 << 0) | (1 << skinIdx);
  const layouts: {
    readonly arrayStride: number;
    readonly stepMode: 'vertex';
    readonly attributes: {
      readonly shaderLocation: number;
      readonly offset: number;
      readonly format: GPUVertexFormat;
    }[];
  }[] = [
    {
      arrayStride: posStream.arrayStride,
      stepMode: 'vertex',
      attributes: [{ shaderLocation: 0, offset: posAttr.offset, format: posAttr.format }],
    },
  ];
  const skinAttrs = [
    { shaderLocation: 4, offset: jAttr.offset, format: jAttr.format },
    { shaderLocation: 5, offset: wAttr.offset, format: wAttr.format },
  ];
  const uvStream = masked && uvIdx >= 1 && uvIdx !== skinIdx ? streams[uvIdx] : undefined;
  const separateUvAttr = uvStream?.attributes.find((a) => a.shaderLocation === 2);
  if (uvStream && separateUvAttr) {
    mask |= 1 << uvIdx;
    const uvLayout = {
      arrayStride: uvStream.arrayStride,
      stepMode: 'vertex' as const,
      attributes: [
        { shaderLocation: 2, offset: separateUvAttr.offset, format: separateUvAttr.format },
      ],
    };
    const skinLayout = {
      arrayStride: skinStream.arrayStride,
      stepMode: 'vertex' as const,
      attributes: skinAttrs,
    };
    layouts.push(...(uvIdx < skinIdx ? [uvLayout, skinLayout] : [skinLayout, uvLayout]));
    return {
      key: `sk:mk:sp:${mask}:${posStream.arrayStride}:${skinStream.arrayStride}:${uvStream.arrayStride}`,
      masked: true,
      skinned: true,
      vertexLayoutId: 3,
      vertexStreamMask: mask,
      layouts,
    };
  }
  if (masked && uvIdx === skinIdx) {
    const uvAttr = skinStream.attributes.find((a) => a.shaderLocation === 2);
    if (uvAttr) {
      skinAttrs.unshift({ shaderLocation: 2, offset: uvAttr.offset, format: uvAttr.format });
    }
  }
  layouts.push({
    arrayStride: skinStream.arrayStride,
    stepMode: 'vertex',
    attributes: skinAttrs,
  });
  return {
    key: `sk:${masked ? 'mk' : 'op'}:sp:${mask}:${posStream.arrayStride}:${skinStream.arrayStride}`,
    masked,
    skinned: true,
    vertexLayoutId: masked ? 3 : 2,
    vertexStreamMask: mask,
    layouts,
  };
}

function resolveSkinnedRasterLayout(
  mesh: CachedMeshRecord,
  masked: boolean,
): VsmRasterMeshLayoutSpec {
  const streams = mesh.vertexStreams;
  if (mesh.hasSplitStreams === true && streams !== undefined && streams.length >= 2) {
    const split = buildSplitSkinnedRasterLayout(streams, masked);
    if (split !== undefined) return split;
  }
  const stride = Math.max(80, mesh.vertexStrideBytes ?? 80);
  const attrs: {
    readonly shaderLocation: number;
    readonly offset: number;
    readonly format: GPUVertexFormat;
  }[] = [{ shaderLocation: 0, offset: 0, format: 'float32x3' }];
  if (masked) attrs.push({ shaderLocation: 2, offset: 24, format: 'float32x2' });
  attrs.push(
    { shaderLocation: 4, offset: 48, format: 'float32x4' },
    { shaderLocation: 5, offset: 64, format: 'float32x4' },
  );
  return {
    key: `sk:${masked ? 'mk' : 'op'}:in:${stride}`,
    masked,
    skinned: true,
    vertexLayoutId: masked ? 3 : 2,
    maxVertexStreamCount: 1,
    layouts: [{ arrayStride: stride, stepMode: 'vertex', attributes: attrs }],
  };
}

export function resolveVsmMeshRasterLayout(
  mesh: CachedMeshRecord,
  masked: boolean,
  skinned: boolean,
): VsmRasterMeshLayoutSpec {
  if (skinned) {
    return resolveSkinnedRasterLayout(mesh, masked);
  }
  if (!masked) {
    return resolveOpaqueRasterLayout(mesh);
  }
  const splitSpec = resolveMaskedSplitRasterLayout(mesh);
  if (splitSpec !== undefined) return splitSpec;
  const stride = Math.max(20, mesh.vertexStrideBytes ?? 48);
  const uvOffset = stride >= 32 ? 24 : 12;
  return {
    key: `mk:in:${stride}:${uvOffset}`,
    masked: true,
    skinned: false,
    vertexLayoutId: 0,
    maxVertexStreamCount: 1,
    layouts: [
      {
        arrayStride: stride,
        stepMode: 'vertex',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 2, offset: uvOffset, format: 'float32x2' },
        ],
      },
    ],
  };
}

export const VSM_RASTER_CUSTOM_GROUP2_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_VF,
    buffer: {
      type: 'uniform',
      hasDynamicOffset: true,
      size: VSM_RASTER_DRAW_UNIFORM_BYTES,
    },
  },
];

export const VSM_RASTER_CUSTOM_SKINNED_GROUP2_BGL: readonly KernelBindGroupLayoutEntry[] = [
  ...VSM_RASTER_CUSTOM_GROUP2_BGL,
  { binding: 1, visibility: GPU_STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
];

export const VSM_RASTER_DEFAULT_MATERIAL_GROUP1_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_VF, buffer: { type: 'uniform' } },
  {
    binding: 1,
    visibility: GPU_STAGE_FRAGMENT,
    texture: { sampleType: 'float', viewDimension: '2d' },
  },
  { binding: 2, visibility: GPU_STAGE_FRAGMENT, sampler: { type: 'filtering' } },
];

/**
 * Tier 2 VSM custom shadow adapter: wraps a material's Group 1 bindings (`u_mat`, `t_albedo`,
 * `s_albedo`, optional `alphaMap`/displacement bindings) into a 3-BGL VSM raster shader
 * (`@group(0)` = VSM shared, `@group(1)` = material slots, `@group(2)` = dynamic draw UBO + optional skinning).
 * Storage buffer count stays `<= 7/8` (6 in Group 0 + 0..1 in Group 2).
 */
export function buildVsmCustomMaskedAdapterWgsl(options: {
  readonly skinned: boolean;
  readonly alphaHash?: boolean | undefined;
}): string {
  const skinned = options.skinned;
  const alphaHash = options.alphaHash === true;
  return /* wgsl */ `${WGSL_VSM_RASTER_HEADER}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_page_table: array<u32>;
@group(0) @binding(4) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

struct VsmCustomMatUniform {
  baseColor: vec4<f32>,
  emissiveRough: vec4<f32>,
  matMeta: vec4<f32>,
  uvOffset: vec4<f32>,
}
@group(1) @binding(0) var<uniform> u_mat: VsmCustomMatUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;

@group(2) @binding(0) var<uniform> u_draw: VsmRasterDrawUniform;
${skinned ? '@group(2) @binding(1) var<storage, read> s_skin_joints: array<mat4x4<f32>>;' : ''}

struct VsmCustomVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) worldPos: vec3<f32>,
  @location(2) @interpolate(flat) winIdx: u32,
  @location(3) @interpolate(flat) objAlphaMul: f32,
}

@vertex
fn vs_vsm_raster_custom(
  @builtin(instance_index) instance: u32,
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
${skinned ? '  @location(4) joints: vec4<f32>,\n  @location(5) weights: vec4<f32>,' : ''}
) -> VsmCustomVsOut {
  var out: VsmCustomVsOut;
  let row = u_draw.metaU.x;
  let win_idx = s_regular_windows[u_draw.metaU.w + instance];
  out.winIdx = win_idx;
  out.uv = uv;
  out.worldPos = pos;
  out.objAlphaMul = 1.0;
  if (row >= arrayLength(&s_objects) || win_idx >= arrayLength(&s_windows)) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    return out;
  }
  let obj = s_objects[row];
  let win = s_windows[win_idx];
  out.objAlphaMul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
${
  skinned
    ? /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      let blended_aff = mat4x4<f32>(
        vec4<f32>(blended[0].xyz, 0.0), vec4<f32>(blended[1].xyz, 0.0),
        vec4<f32>(blended[2].xyz, 0.0), vec4<f32>(blended[3].xyz, 1.0));
      skin_mat = obj.world * blended_aff;
    } else {
      let translation = obj.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - translation * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - translation * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - translation * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + translation * (1.0 - blended[3].w), 1.0));
    }
  }
  let world_pos = skin_mat * vec4<f32>(pos, 1.0);
`
    : '  let world_pos = obj.world * vec4<f32>(pos, 1.0);'
}
  out.worldPos = world_pos.xyz;
  out.pos = vsmProjectToWindowClip(win, world_pos);
  return out;
}

@fragment
fn fs_vsm_raster_custom(in: VsmCustomVsOut) -> @location(0) vec4<f32> {
  let biased_z = vsmApplyGeometricCasterBias(
    in.pos.z,
    in.worldPos,
    vsmRasterCasterMetaForWindow(in.winIdx),
    u_vsm.light_dir_pad,
  );
  let m = u_draw.uvScaleAndRot;
  let mat_uv = vec2<f32>(
    m.x * in.uv.x + m.z * in.uv.y + u_draw.alphaAndUvOffset.z,
    m.y * in.uv.x + m.w * in.uv.y + u_draw.alphaAndUvOffset.w,
  );
  let flip_y = (u_draw.metaU.z & 2u) != 0u;
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), flip_y);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  let alpha = saturate(tex_a * u_mat.baseColor.a * in.objAlphaMul);
${
  alphaHash
    ? `  let hash_t = fract(52.9829189 * fract(dot(in.pos.xy, vec2<f32>(0.06711056, 0.00583715))));
  if (alpha < hash_t) { return vec4<f32>(0.0); }`
    : `  if ((u_draw.metaU.z & 1u) != 0u && alpha <= u_draw.alphaAndUvOffset.x) { return vec4<f32>(0.0); }`
}
${WGSL_VSM_RASTER_EPILOGUE}
}
`;
}

export function buildVsmCustomBindGroupLayouts(
  skinned: boolean,
): readonly (readonly KernelBindGroupLayoutEntry[])[] {
  return [
    VSM_RASTER_SHARED_GROUP0_BGL,
    VSM_RASTER_DEFAULT_MATERIAL_GROUP1_BGL,
    skinned ? VSM_RASTER_CUSTOM_SKINNED_GROUP2_BGL : VSM_RASTER_CUSTOM_GROUP2_BGL,
  ];
}
