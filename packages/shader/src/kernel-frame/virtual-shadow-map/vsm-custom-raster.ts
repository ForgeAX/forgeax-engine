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
import { buildVsmSkinWorldPosWgsl } from './vsm-skin-wgsl.js';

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
  if (
    customRec?.options.customMaterialLayout !== undefined &&
    customRec.synthesizedStandardShadow !== true
  ) {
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

function isUnsignedIntVertexFormat(format: GPUVertexFormat): boolean {
  return (
    format === 'uint8x4' ||
    format === 'uint16x4' ||
    format === 'uint32x4' ||
    format === 'uint8x2' ||
    format === 'uint16x2' ||
    format === 'uint32x2' ||
    format === 'uint32'
  );
}

interface FoundSplitAttr {
  readonly streamIdx: number;
  readonly attr: {
    readonly shaderLocation: number;
    readonly offset: number;
    readonly format: GPUVertexFormat;
  };
}

function findSplitAttr(
  streams: NonNullable<CachedMeshRecord['vertexStreams']>,
  shaderLocation: number,
): FoundSplitAttr | undefined {
  for (let i = 0; i < streams.length; i++) {
    const st = streams[i];
    const attr = st?.attributes.find((a) => a.shaderLocation === shaderLocation);
    if (st !== undefined && attr !== undefined) return { streamIdx: i, attr };
  }
  return undefined;
}

function buildSplitSkinnedRasterLayout(
  streams: NonNullable<CachedMeshRecord['vertexStreams']>,
  masked: boolean,
): VsmRasterMeshLayoutSpec | undefined {
  const posStream = streams[0];
  if (posStream === undefined) return undefined;
  const jFound = findSplitAttr(streams, 4);
  const wFound = findSplitAttr(streams, 5);
  if (!jFound || !wFound) return undefined;
  const uvFound = masked ? findSplitAttr(streams, 2) : undefined;
  if (masked && !uvFound) return undefined;

  const posAttr = posStream.attributes.find((a) => a.shaderLocation === 0) ?? {
    shaderLocation: 0,
    offset: 0,
    format: 'float32x3' as const,
  };
  const skinJointsU32 = isUnsignedIntVertexFormat(jFound.attr.format);

  // Group attributes by source vertex stream in ascending stream-index order so
  // `vertexStreamMask` bit positions match `layouts[]` 1-to-1.
  const byStream = new Map<
    number,
    { shaderLocation: number; offset: number; format: GPUVertexFormat }[]
  >();
  const addAttr = (
    streamIdx: number,
    attr: { shaderLocation: number; offset: number; format: GPUVertexFormat },
  ) => {
    let list = byStream.get(streamIdx);
    if (list === undefined) {
      list = [];
      byStream.set(streamIdx, list);
    }
    list.push({ shaderLocation: attr.shaderLocation, offset: attr.offset, format: attr.format });
  };
  addAttr(0, posAttr);
  if (uvFound) addAttr(uvFound.streamIdx, uvFound.attr);
  addAttr(jFound.streamIdx, jFound.attr);
  addAttr(wFound.streamIdx, wFound.attr);

  const sortedStreams = [...byStream.keys()].sort((a, b) => a - b);
  let mask = 0;
  const layouts: {
    readonly arrayStride: number;
    readonly stepMode: 'vertex';
    readonly attributes: {
      readonly shaderLocation: number;
      readonly offset: number;
      readonly format: GPUVertexFormat;
    }[];
  }[] = [];
  const keyParts: string[] = [];
  for (const sIdx of sortedStreams) {
    const st = streams[sIdx];
    const attrs = byStream.get(sIdx);
    if (!st || !attrs) return undefined;
    attrs.sort((a, b) => a.shaderLocation - b.shaderLocation);
    mask |= 1 << sIdx;
    layouts.push({ arrayStride: st.arrayStride, stepMode: 'vertex', attributes: attrs });
    const attrSig = attrs.map((a) => `${a.shaderLocation}@${a.offset}:${a.format}`).join(',');
    keyParts.push(`${sIdx}[${st.arrayStride}:${attrSig}]`);
  }
  const u32Tag = skinJointsU32 ? ':u32' : '';
  return {
    key: `sk:${masked ? 'mk' : 'op'}:sp:${mask}${u32Tag}:${keyParts.join('|')}`,
    masked,
    skinned: true,
    ...(skinJointsU32 ? { skinJointsU32: true } : {}),
    vertexLayoutId: masked ? 3 : 2,
    vertexStreamMask: mask,
    layouts,
  };
}

function resolveSkinnedRasterLayout(
  mesh: CachedMeshRecord,
  masked: boolean,
): VsmRasterMeshLayoutSpec | undefined {
  const streams = mesh.vertexStreams;
  if (mesh.hasSplitStreams === true && streams !== undefined && streams.length >= 2) {
    return buildSplitSkinnedRasterLayout(streams, masked);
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
): VsmRasterMeshLayoutSpec | undefined {
  if (skinned) {
    return resolveSkinnedRasterLayout(mesh, masked);
  }
  if (!masked) {
    return resolveOpaqueRasterLayout(mesh);
  }
  if (
    mesh.hasSplitStreams === true &&
    mesh.vertexStreams !== undefined &&
    mesh.vertexStreams.length >= 2
  ) {
    return resolveMaskedSplitRasterLayout(mesh);
  }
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
  readonly skinJointsU32?: boolean | undefined;
  readonly alphaHash?: boolean | undefined;
}): string {
  const skinned = options.skinned;
  const skinJointsU32 = options.skinJointsU32 === true;
  const jointsType = skinJointsU32 ? 'vec4<u32>' : 'vec4<f32>';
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
  @location(1) @interpolate(flat) winIdx: u32,
  @location(2) @interpolate(flat) objAlphaMul: f32,
}

@vertex
fn vs_vsm_raster_custom(
  @builtin(instance_index) instance: u32,
  @location(0) pos: vec3<f32>,
  @location(2) uv: vec2<f32>,
${skinned ? `  @location(4) joints: ${jointsType},\n  @location(5) weights: vec4<f32>,` : ''}
) -> VsmCustomVsOut {
  var out: VsmCustomVsOut;
  let row = u_draw.metaU.x;
  let win_idx = s_regular_windows[u_vsm.counts_meta.y * 5u + u_draw.metaU.w + instance];
  out.winIdx = win_idx;
  out.uv = uv;
  out.objAlphaMul = 1.0;
  if (row >= arrayLength(&s_objects) || win_idx >= arrayLength(&s_windows)) {
    out.pos = vec4<f32>(2.0, 2.0, 0.0, 1.0);
    return out;
  }
  let obj = s_objects[row];
  let win = s_windows[win_idx];
  out.objAlphaMul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
${skinned ? buildVsmSkinWorldPosWgsl(skinJointsU32) : '  let world_pos = obj.world * vec4<f32>(pos, 1.0);'}
  out.pos = vsmProjectToWindowClip(win, world_pos);
  return out;
}

@fragment
fn fs_vsm_raster_custom(in: VsmCustomVsOut) -> @location(0) vec4<f32> {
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
