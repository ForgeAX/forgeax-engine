import {
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  float32ToHalf,
  groundSolarTransmittance,
  type KernelResourceKey,
  type KernelStandardCameraInput,
  type KernelStandardCustomShaderOptions,
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMaterialInput,
  type KernelStandardSubmeshInput,
  type KernelStandardTextureInput,
  kernelMat4Invert,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
  kernelMat4Perspective,
  SINGLE_WEIGHT_VERTEX_BYTES,
} from '@forgeax/engine-shader/kernel-srp';
import * as T from '@forgeax/engine-types';
import type {
  KernelOwnedAssetApi,
  KernelSamplerDesc,
  RenderKernelExecutionTarget,
} from '../contract.js';
import { TEXTURE_FORMAT_RGBA16_FLOAT } from '../dynamic-texture.js';
import type { TextureId } from '../handles.js';
import { INVALID_SLAB_SLOT, SceneSlabSet, type SlabTransformFlushTarget } from '../native-slab.js';
import type { AtmosphereSkyKernelFeatureOptions } from '../pipeline/features/atmosphere-sky-feature.js';
import {
  classifyOitTransparentDraw,
  type OitTransparentIneligibleReason,
  resolveOitWeightFormat,
} from '../pipeline/features/oit-composite-feature.js';
import type { ProjectedDecalDrawInput } from '../pipeline/features/projected-decal-feature.js';
import { resolveDirectionalShadowFilter } from './contracts/camera-and-components.js';
import {
  clampAmbientOcclusionIntensity,
  DEFAULT_AMBIENT_OCCLUSION_METHOD,
  resolveAmbientOcclusionEffectiveQuality,
  resolveAmbientOcclusionPassCount,
  resolveAmbientOcclusionShaderLevel,
  SSAO_DEFAULT_BIAS,
} from './contracts/ssao-config.js';
import { KernelEcsDeformationSync } from './deformation-passes.js';
import type { EcsEnvFrameBinding } from './env-sync.js';
import {
  entityNumFromRowId,
  instancedRowEntityId,
  isPrimaryEntityRowId,
  KernelRowIdAllocator,
} from './row-id-allocator.js';
import { type KernelResolvedSkin, SKIN_ID_MAT4 } from './skin-palette-manager.js';
import { interleavedUvTail, packUniformSingleWeight } from './vertex-streams.js';
import {
  extractWaveEPhysicalAndSwitchFields,
  extractWaveETextureSlots,
  isMaskedOrHashedMaterial,
  resolveVariantFallbackOcclusionKey,
} from './wave-e-material-extract.js';
export type SubsurfaceProfileEntry = Readonly<
  Record<'id' | 'key' | 'radiusPx' | 'strength', number>
> & { readonly profileRgb: readonly [number, number, number] };
export function computeMeshLocalAabb(
  mesh: T.MeshAsset,
  verts: Float32Array,
  stride: number,
): Float32Array {
  if (mesh.aabb instanceof Float32Array && mesh.aabb.length >= 6) return mesh.aabb.subarray(0, 6);
  const n = Math.floor(verts.length / stride);
  if (n <= 0) return new Float32Array([-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);
  let [x0, y0, z0, x1, y1, z1] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    const [x, y, z] = [
      verts[i * stride] ?? 0,
      verts[i * stride + 1] ?? 0,
      verts[i * stride + 2] ?? 0,
    ];
    [x0, y0, z0] = [Math.min(x0, x), Math.min(y0, y), Math.min(z0, z)];
    [x1, y1, z1] = [Math.max(x1, x), Math.max(y1, y), Math.max(z1, z)];
  }
  return new Float32Array([x0, y0, z0, x1, y1, z1]);
}
export function buildKernelSubmeshes(asset: T.MeshAsset): KernelStandardSubmeshInput[] | undefined {
  return asset.submeshes?.length
    ? asset.submeshes.map((s) =>
        asset.indices?.length
          ? { firstIndex: s.indexOffset, indexCount: s.indexCount, baseVertex: 0, vertexCount: 0 }
          : { firstVertex: s.indexOffset, vertexCount: s.vertexCount ?? s.indexCount },
      )
    : undefined;
}
function normalizeTextureBytesAndFormat(
  rawData: Uint8Array,
  rawFormat: GPUTextureFormat,
  isSrgb: boolean,
): { readonly data: Uint8Array; readonly format: GPUTextureFormat } {
  if (String(rawFormat).startsWith('bgra8unorm')) {
    const sw = new Uint8Array(rawData.byteLength);
    for (let i = 0; i < rawData.byteLength; i += 4) {
      sw[i] = rawData[i + 2] ?? 0;
      sw[i + 1] = rawData[i + 1] ?? 0;
      sw[i + 2] = rawData[i] ?? 0;
      sw[i + 3] = rawData[i + 3] ?? 255;
    }
    return { data: sw, format: isSrgb ? 'rgba8unorm-srgb' : 'rgba8unorm' };
  }
  const format = rawFormat === 'rgba8unorm' && isSrgb ? 'rgba8unorm-srgb' : rawFormat;
  return { data: rawData, format };
}
function resolveTextureShapeDimensions(asset: T.TextureAsset) {
  const sh = asset.shape as {
    viewDimension?: string;
    width?: number;
    height?: number;
    extent?: Record<string, number | undefined>;
  };
  const width = sh.width ?? sh.extent?.width ?? 0;
  const height = sh.height ?? sh.extent?.height ?? 0;
  const isCube = sh.viewDimension === 'cube';
  const is3d = sh.viewDimension === '3d';
  const layers = is3d
    ? Math.max(1, sh.extent?.depth ?? 1)
    : isCube
      ? Math.max(1, sh.extent?.layers ?? 6)
      : sh.viewDimension === '2d-array'
        ? Math.max(1, sh.extent?.layers ?? 1)
        : undefined;
  return { width, height, isCube, is3d, layers };
}
function resolveAlphaCoverageThreshold(
  genMips: boolean,
  isCube: boolean,
  threshold: unknown,
): number | undefined {
  if (!genMips || isCube || typeof threshold !== 'number') return undefined;
  return Number.isFinite(threshold) && threshold > 0 && threshold < 1 ? threshold : undefined;
}
export function decodeKernelTextureAsset(
  key: KernelResourceKey,
  asset: T.TextureAsset,
): KernelStandardTextureInput | undefined {
  const { width, height, isCube, is3d, layers } = resolveTextureShapeDimensions(asset);
  if (width <= 0 || height <= 0 || !asset.data.byteLength) return undefined;
  const { data, format } = normalizeTextureBytesAndFormat(
    asset.data,
    asset.format as GPUTextureFormat,
    asset.colorSpace === 'srgb',
  );
  const mipsObj = asset as {
    readonly mips?: {
      readonly kind?: string;
      readonly levelCount?: number;
      readonly alphaCoverageThreshold?: number;
    };
    readonly mipLevelCount?: number;
  };
  const packedMips =
    mipsObj.mips?.kind === 'packed' ? (mipsObj.mips.levelCount ?? 1) : (mipsObj.mipLevelCount ?? 0);
  const genMips = !is3d && mipsObj.mips?.kind === 'generate';
  const alphaCov = resolveAlphaCoverageThreshold(
    genMips,
    isCube,
    mipsObj.mips?.alphaCoverageThreshold,
  );
  return {
    key,
    width,
    height,
    data,
    format,
    srgb: asset.colorSpace === 'srgb',
    ...(is3d ? { dimension: '3d' as const } : {}),
    ...(layers !== undefined ? { arrayLayerCount: layers } : {}),
    ...(isCube ? { textureBindingViewDimension: 'cube' as const } : {}),
    ...(packedMips > 1 ? { mipLevelCount: packedMips } : {}),
    ...(genMips ? { generateMips: true } : {}),
    ...(alphaCov !== undefined ? { alphaCoverageThreshold: alphaCov } : {}),
  };
}
const COLOR_FALLBACKS = [
  { name: 'baseColor', type: 'color' as const },
  { name: 'emissive', type: 'vec3' as const, colorSpace: 'srgb' as const },
  { name: 'specularColor', type: 'vec3' as const, colorSpace: 'srgb' as const },
  { name: 'sheenColor', type: 'vec3' as const, colorSpace: 'srgb' as const },
];
const STRAIGHT_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};
const STD_MODULES = new Set([
  '',
  'forgeax::standard_surface',
  'forgeax_material::standard_surface',
  'forgeax::default_standard_surface',
  'forgeax_material::default_standard_surface',
  'forgeax::default-standard-pbr',
  'forgeax_material::default_standard_pbr',
]);
export function selectForwardMaterialPass(mat: T.MaterialAsset) {
  const ps = 'passes' in mat ? mat.passes : undefined;
  if (!ps?.length) return undefined;
  return (
    ps.find(
      (p) =>
        p.name === 'forward' ||
        (p.renderState?.tags as Record<string, string> | undefined)?.LightMode === 'Forward',
    ) ?? ps[0]
  );
}
export function mergeMaterialAssetChain(chain: readonly T.MaterialAsset[]): T.MaterialAsset {
  const leaf = chain[0] as T.MaterialAsset;
  if (chain.length <= 1) return leaf;
  let values: Record<string, unknown> = {};
  let { surface, passes, domain, colorSpace } = leaf;
  const [params, byName] = [
    [] as NonNullable<T.MaterialAsset['parameters']>[number][],
    new Map<string, number>(),
  ];
  for (let i = chain.length - 1; i >= 0; i--) {
    const n = chain[i] as T.MaterialAsset;
    if (n.surface !== undefined) surface = n.surface;
    if (n.passes?.length) passes = n.passes;
    if (n.domain !== undefined) domain = n.domain;
    if (n.colorSpace !== undefined) colorSpace = n.colorSpace;
    for (const p of n.parameters ?? []) {
      const ix = byName.get(p.name);
      if (ix !== undefined) params[ix] = p;
      else {
        byName.set(p.name, params.length);
        params.push(p);
      }
    }
    if (n.values) values = { ...values, ...n.values };
  }
  return Object.assign(
    {},
    leaf,
    surface ? { surface } : {},
    passes ? { passes } : {},
    domain ? { domain } : {},
    colorSpace ? { colorSpace } : {},
    params.length ? { parameters: params } : {},
    { values },
  ) as T.MaterialAsset;
}
const radByte = (r: number) =>
  Math.floor(Math.fround(0.5 + Math.fround(255 * Math.fround(Math.fround(r) / 12))));
function validSubsurfaceShapeAndMask(sh: ArrayLike<number>, mask: number): boolean {
  if (sh.length < 3 || !Number.isFinite(mask) || mask < 0 || mask > 1) return false;
  for (let i = 0; i < 3; i++) {
    const v = Number(sh[i]);
    if (!Number.isFinite(v) || v < 0 || v > 12) return false;
  }
  return true;
}
export function readSubsurfaceMaterialKey(
  mat: T.MaterialAsset,
): Omit<SubsurfaceProfileEntry, 'id'> | 'invalid-values' | undefined {
  if (classifyCachedMaterialOit(mat).isTransparent) return undefined;
  const vals = (mat.values ?? {}) as Record<string, unknown>;
  const sh = vals.profileShapeMm as ArrayLike<number> | undefined;
  if (!sh) return undefined;
  const mask = typeof vals.scatterMask === 'number' ? vals.scatterMask : 0;
  if (!validSubsurfaceShapeAndMask(sh, mask)) return 'invalid-values';
  if (mask <= 0.1) return undefined;
  const [sr, sg, sb] = [Number(sh[0]), Number(sh[1]), Number(sh[2])];
  const m = Math.max(sr, sg, sb);
  const key = m > 0 ? radByte(sr) | (radByte(sg) << 8) | (radByte(sb) << 16) : 0;
  return key === 0
    ? undefined
    : {
        key,
        radiusPx: Math.min(12, Math.max(1, m * 1.5)),
        profileRgb: [sr / m, sg / m, sb / m],
        strength: Math.min(1, Math.max(0.15, mask)),
      };
}
export function extractMaterialSubsurface(
  mat: T.MaterialAsset,
): Omit<SubsurfaceProfileEntry, 'id'> | undefined {
  const parsed = readSubsurfaceMaterialKey(mat);
  return parsed === 'invalid-values' ? undefined : parsed;
}
function resolveOitMaterialShaderId(
  fwd: ReturnType<typeof selectForwardMaterialPass>,
): string | undefined {
  const slot = (
    fwd?.program as { readonly moduleSlots?: { readonly surface?: string } } | undefined
  )?.moduleSlots?.surface;
  if (slot !== undefined && !STD_MODULES.has(slot)) return slot;
  const mod = fwd?.program?.module;
  if (mod === 'forgeax_material::unlit') return 'forgeax::default-unlit';
  if (mod === 'forgeax_material::standard' || mod === 'forgeax_material::default_standard_pbr')
    return 'forgeax::default-standard-pbr';
  return mod;
}
export function classifyCachedMaterialOit(asset: T.MaterialAsset) {
  const fwd = selectForwardMaterialPass(asset);
  const rs = fwd?.renderState as T.MaterialRenderState | undefined;
  const vals = (asset.values ?? {}) as Record<string, unknown>;
  const hasBlend = asset.passes?.some((p) => p.renderState?.blend !== undefined) === true;
  const alphaMode = (asset as { readonly alphaMode?: string }).alphaMode ?? vals.alphaMode;
  const bc = vals.baseColor as ArrayLike<number> | undefined;
  const alpha =
    typeof vals.opacity === 'number' ? vals.opacity : bc && bc.length >= 4 ? Number(bc[3]) : 1;
  const sw = asset.staticSwitches as Readonly<Record<string, unknown>> | undefined;
  const isTransparent =
    (hasBlend ||
      alphaMode === 'blend' ||
      (!isMaskedOrHashedMaterial(sw, vals, alphaMode) && alpha < 0.99)) &&
    alpha > 1e-3;
  if (!isTransparent)
    return { isTransparent: false, oitEligible: false, oitIneligibleReason: undefined };
  const tr =
    typeof vals.transmission === 'number' && Number.isFinite(vals.transmission)
      ? vals.transmission
      : 0;
  const oit = classifyOitTransparentDraw({
    materialShaderId: resolveOitMaterialShaderId(fwd),
    skinned: false,
    renderState: rs?.blend ? rs : { ...rs, blend: STRAIGHT_BLEND },
    fragmentEntry: fwd?.program?.fragmentEntry,
    transmission: tr,
    refraction: vals.refraction === true || vals.transmissionTexture !== undefined,
    domain: (asset as { readonly domain?: string }).domain,
  });
  return {
    isTransparent: true,
    oitEligible: oit.eligible,
    oitIneligibleReason: oit.eligible ? undefined : oit.reason,
  };
}
export function packMaterialScalarParams(
  vals: Record<string, T.MaterialValue>,
  names: readonly string[],
  dst: Float32Array,
): void {
  dst.fill(0);
  let cur = 0;
  for (const nm of names) {
    const v = vals[nm];
    if (typeof v === 'number') dst[cur++] = v;
    else if (v && typeof v === 'object' && 'length' in v) {
      const arr = v as ArrayLike<number>;
      const len = Math.min(4, arr.length);
      if (len >= 3 && (cur & 3) !== 0) cur = (cur + 3) & ~3;
      for (let i = 0; i < len && cur + i < dst.length; i++) dst[cur + i] = Number(arr[i] ?? 0);
      cur += len;
    }
  }
}
export function linearizeMaterialValues(asset: T.MaterialAsset): Record<string, T.MaterialValue> {
  if (!asset.values) return {};
  const params = asset.parameters ?? [];
  const names = new Set(params.map((e) => e.name));
  return T.materialValuesToLinearRuntime(
    asset.values,
    [...params, ...COLOR_FALLBACKS.filter((e) => !names.has(e.name))],
    asset.colorSpace,
  ) as Record<string, T.MaterialValue>;
}
const isMultBlend = (
  b:
    | { readonly color?: { readonly srcFactor?: unknown; readonly dstFactor?: unknown } }
    | null
    | undefined,
) => {
  const [sf, df] = [b?.color?.srcFactor, b?.color?.dstFactor];
  return (
    (sf === 'dst' && (df === 'zero' || df === 'one-minus-src-alpha')) ||
    (sf === 'zero' && df === 'src')
  );
};
function resolveExplicitBlendFields(
  blend: NonNullable<T.MaterialRenderState['blend']>,
  isMasked: boolean,
) {
  const blendC = (
    blend as {
      readonly color?: { readonly srcFactor?: string; readonly dstFactor?: string };
    }
  )?.color;
  const blendMode = isMultBlend(blend as never)
    ? ('multiply' as const)
    : blendC?.dstFactor === 'one'
      ? ('additive' as const)
      : blendC?.srcFactor === 'one'
        ? ('premultiplied' as const)
        : ('alpha' as const);
  return {
    transparent: true,
    alphaMode: isMasked ? ('mask' as const) : ('blend' as const),
    blendMode,
    ...(blendMode === 'premultiplied' ? { premultipliedAlpha: true } : {}),
    ...(blendC?.dstFactor === 'one' ? { additive: true } : {}),
  };
}
function resolveImplicitOpaqueOrAlphaFields(
  hasPasses: boolean,
  isMasked: boolean,
  alphaModeVal: unknown,
  baseAlpha: number,
  inTransparentQueue: boolean,
) {
  const transparent = inTransparentQueue || (!hasPasses && baseAlpha < 0.999);
  const preserveAlpha =
    alphaModeVal !== 1 && !transparent && !isMasked && hasPasses && baseAlpha < 0.999;
  const alphaMode = isMasked
    ? ('mask' as const)
    : transparent
      ? ('blend' as const)
      : ('opaque' as const);
  const noBlend = preserveAlpha || (inTransparentQueue && !isMasked);
  return noBlend ? { transparent, alphaMode, noBlending: true } : { transparent, alphaMode };
}
function resolveDecodedBlendFields(
  rs: T.MaterialRenderState | undefined,
  isMed: boolean,
  asset: T.MaterialAsset,
  vals: Record<string, T.MaterialValue>,
  baseAlpha: number,
  inTransparentQueue: boolean,
) {
  if (isMed) {
    return { transparent: true, alphaMode: 'blend' as const, noBlending: false, depthWrite: true };
  }
  const isMasked = typeof vals.alphaCutoff === 'number' && vals.alphaCutoff > 0;
  if (rs?.blend !== undefined && rs.blend !== null) {
    return resolveExplicitBlendFields(rs.blend, isMasked);
  }
  const hasPasses = Array.isArray(asset.passes) && asset.passes.length > 0;
  return resolveImplicitOpaqueOrAlphaFields(
    hasPasses,
    isMasked,
    vals.alphaMode,
    baseAlpha,
    inTransparentQueue,
  );
}
const REVERSE_Z_COMPARE: Readonly<Record<string, GPUCompareFunction>> = {
  less: 'greater',
  'less-equal': 'greater-equal',
  greater: 'less',
  'greater-equal': 'less-equal',
};
function resolvePassQueue(
  pass0: unknown,
  rs: T.MaterialRenderState | undefined,
): number | undefined {
  const pq = (pass0 as { readonly queue?: unknown } | undefined)?.queue;
  const rq = (rs as { readonly queue?: unknown } | undefined)?.queue;
  const raw = typeof pq === 'number' ? pq : typeof rq === 'number' ? rq : undefined;
  return raw !== undefined && raw > 0 ? raw : undefined;
}
function isMaterialForwardOnlyInDeferred(
  asset: T.MaterialAsset,
  unlit: boolean,
  transparent: boolean,
): boolean {
  if (unlit || transparent || !Array.isArray(asset.passes)) return false;
  let [hasForward, hasDeferred] = [false, false];
  for (const p of asset.passes) {
    const pName = p?.name?.toLowerCase();
    const lm = (p?.renderState?.tags as Readonly<Record<string, unknown>> | undefined)?.LightMode;
    if (pName === 'deferred' || pName === 'gbuffer' || lm === 'Deferred' || lm === 'GBuffer')
      hasDeferred = true;
    if (pName === 'forward' || lm === 'Forward') hasForward = true;
  }
  return hasForward && !hasDeferred;
}
function extractRenderStateDepthAndFog(
  rs: T.MaterialRenderState | undefined,
): Record<string, unknown> {
  if (!rs) return {};
  const r = rs as {
    readonly depthCompare?: string;
    readonly depthBias?: number;
    readonly depthBiasSlopeScale?: number;
    readonly depthBiasClamp?: number;
    readonly fog?: boolean;
  };
  const cmp = r.depthCompare ? REVERSE_Z_COMPARE[r.depthCompare] : undefined;
  return {
    ...(r.depthCompare === 'always' ? { depthTest: false } : {}),
    ...(cmp !== undefined ? { depthCompare: cmp } : {}),
    ...(typeof r.depthBias === 'number' && r.depthBias !== 0 ? { depthBias: -r.depthBias } : {}),
    ...(typeof r.depthBiasSlopeScale === 'number' && r.depthBiasSlopeScale !== 0
      ? { depthBiasSlopeScale: -r.depthBiasSlopeScale }
      : {}),
    ...(typeof r.depthBiasClamp === 'number' && r.depthBiasClamp !== 0
      ? { depthBiasClamp: r.depthBiasClamp }
      : {}),
    ...(typeof r.fog === 'boolean' ? { fog: r.fog } : {}),
  };
}
function extractOptionalOpticalScalars(
  vals: Record<string, T.MaterialValue>,
  transmission: number,
): Record<string, unknown> {
  return Object.assign(
    {},
    typeof vals.clearcoat === 'number' ? { clearcoat: vals.clearcoat } : {},
    typeof vals.clearcoatRoughness === 'number'
      ? { clearcoatRoughness: vals.clearcoatRoughness }
      : {},
    transmission > 0 ? { transmission } : {},
    typeof vals.dispersion === 'number' && vals.dispersion > 0
      ? { dispersion: vals.dispersion }
      : {},
    typeof vals.ior === 'number' ? { ior: vals.ior } : {},
    typeof vals.toneMapped === 'boolean' ? { toneMapped: vals.toneMapped } : {},
  );
}
function extractOptionalMaterialScalars(
  vals: Record<string, T.MaterialValue>,
  rs: T.MaterialRenderState | undefined,
  q: number | undefined,
  transmission: number,
): Record<string, unknown> {
  const shMm = vals.profileShapeMm as ArrayLike<number> | undefined;
  const scMask = typeof vals.scatterMask === 'number' ? vals.scatterMask : 0;
  return Object.assign(
    {},
    typeof vals.alphaCutoff === 'number' && vals.alphaCutoff > 0
      ? {
          alphaCutoff: vals.alphaCutoff,
          ...(rs?.blend === undefined ? { alphaMode: 'mask' as const } : {}),
        }
      : {},
    vals.alphaMode === 2 ? { premultipliedAlpha: true } : {},
    rs?.cullMode !== undefined ? { cullMode: rs.cullMode } : {},
    typeof rs?.depthWriteEnabled === 'boolean' ? { depthWrite: rs.depthWriteEnabled } : {},
    typeof q === 'number' ? { queue: q } : {},
    shMm && shMm.length >= 3 && scMask > 0
      ? {
          subsurfaceProfileMm: [
            Number(shMm[0]) || 0,
            Number(shMm[1]) || 0,
            Number(shMm[2]) || 0,
          ] as const,
          subsurfaceScatterMask: scMask,
        }
      : {},
    extractOptionalOpticalScalars(vals, transmission),
  );
}
export function isDecodedMaterialUnlit(asset: T.MaterialAsset, mod: string): boolean {
  return (
    (asset.surface?.model as string | undefined) === 'unlit' ||
    mod.includes('unlit') ||
    (mod.includes('::sprite') && !mod.includes('::sprite-lit'))
  );
}
export interface TextureUvScrollSpec {
  readonly sx: number;
  readonly sy: number;
  readonly ox: number;
  readonly oy: number;
  readonly rot: number;
  readonly scrollX: number;
  readonly scrollY: number;
}
export function primaryUvTextureCandidate(
  values: Readonly<Record<string, T.MaterialValue | null | undefined>>,
): T.MaterialValue | null | undefined {
  return (
    values.baseColorTexture ??
    values.displacementTexture ??
    values.normalTexture ??
    values.bumpTexture ??
    values.metallicRoughnessTexture ??
    values.occlusionTexture
  );
}
export function extractTextureUvScrollSpec(
  val: T.MaterialValue | null | undefined,
): TextureUvScrollSpec | undefined {
  if (!val || typeof val !== 'object' || !('coordinates' in val)) return undefined;
  const xf = (
    val as {
      readonly coordinates?: {
        readonly transform?: {
          readonly scale?: readonly [number, number];
          readonly offset?: readonly [number, number];
          readonly rotation?: number;
          readonly scroll?: readonly [number, number];
        };
      };
    }
  ).coordinates?.transform;
  const [scrollX, scrollY] = [xf?.scroll?.[0] ?? 0, xf?.scroll?.[1] ?? 0];
  if (!xf || (scrollX === 0 && scrollY === 0)) return undefined;
  return {
    sx: xf.scale?.[0] ?? 1,
    sy: xf.scale?.[1] ?? 1,
    ox: xf.offset?.[0] ?? 0,
    oy: xf.offset?.[1] ?? 0,
    rot: xf.rotation ?? 0,
    scrollX,
    scrollY,
  };
}
export function computeScrolledUvTransform(
  spec: TextureUvScrollSpec,
  elapsedSeconds: number,
): readonly [number, number, number, number, number, number] {
  const [c, s] = [Math.cos(spec.rot), Math.sin(spec.rot)];
  return [
    spec.sx * c,
    spec.sx * s,
    -spec.sy * s,
    spec.sy * c,
    spec.ox + spec.scrollX * elapsedSeconds,
    spec.oy + spec.scrollY * elapsedSeconds,
  ];
}
function extractStaticTextureUvTransform(
  val: T.MaterialValue | null | undefined,
): readonly [number, number, number, number, number, number] | undefined {
  if (!val || typeof val !== 'object' || !('coordinates' in val)) return undefined;
  const xf = (
    val as {
      readonly coordinates?: {
        readonly transform?: {
          readonly scale?: readonly [number, number];
          readonly offset?: readonly [number, number];
          readonly rotation?: number;
        };
      };
    }
  ).coordinates?.transform;
  if (!xf) return undefined;
  const [sx, sy, ox, oy, rot] = [
    xf.scale?.[0] ?? 1,
    xf.scale?.[1] ?? 1,
    xf.offset?.[0] ?? 0,
    xf.offset?.[1] ?? 0,
    xf.rotation ?? 0,
  ];
  if (sx === 1 && sy === 1 && ox === 0 && oy === 0 && rot === 0) return undefined;
  const [c, s] = [Math.cos(rot), Math.sin(rot)];
  return [sx * c, sx * s, -sy * s, sy * c, ox, oy];
}
const MAT_CLIP_PLANES = [
  'clippingPlaneA',
  'clippingPlaneB',
  'clippingPlaneC',
  'clippingPlaneD',
  'clippingPlaneE',
  'clippingPlaneF',
] as const;
function extractMaterialClippingFields(
  values: Readonly<Record<string, T.MaterialValue | null | undefined>>,
): Pick<KernelStandardMaterialInput, 'clippingPlanes' | 'clippingIntersection' | 'clipShadows'> {
  const ctrl = values.clippingControl;
  if (!Array.isArray(ctrl) && !ArrayBuffer.isView(ctrl)) return {};
  const seq = ctrl as ArrayLike<number>;
  const count = Math.min(6, Math.max(0, Math.round(Number(seq[0] ?? 0))));
  if (count === 0) return {};
  const planes: [number, number, number, number][] = [];
  for (let i = 0; i < count; i++) {
    const raw = values[MAT_CLIP_PLANES[i] as string];
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      const p = raw as ArrayLike<number>;
      planes.push([Number(p[0] ?? 0), Number(p[1] ?? 0), Number(p[2] ?? 0), Number(p[3] ?? 0)]);
    }
  }
  if (!planes.length) return {};
  return {
    clippingPlanes: planes,
    ...(Number(seq[1] ?? 0) > 0.5 ? { clippingIntersection: true } : {}),
    ...(Number(seq[2] ?? 0) > 0.5 ? { clipShadows: true } : {}),
  };
}
function extractNormalScaleFields(val: T.MaterialValue | null | undefined): {
  readonly normalScale: number;
  readonly normalScaleY?: number;
} {
  if (Array.isArray(val) || ArrayBuffer.isView(val)) {
    const seq = val as ArrayLike<number>;
    const sx = Number(seq[0] ?? 1);
    return { normalScale: sx, normalScaleY: Number(seq[1] ?? sx) };
  }
  return { normalScale: readNumOrDefault(val, 1) };
}
function readVecOrDefault(v: unknown, def: readonly number[]): ArrayLike<number> {
  return Array.isArray(v) || ArrayBuffer.isView(v) ? (v as ArrayLike<number>) : def;
}
function readNumOrDefault(v: unknown, def: number): number {
  return typeof v === 'number' ? v : def;
}
function computeDecodedBaseColor(
  bc: ArrayLike<number>,
  blendFields: ReturnType<typeof resolveDecodedBlendFields>,
  alphaModeVal: unknown,
): [number, number, number, number] {
  const a = Number(bc[3] ?? 1);
  const unpremul =
    'blendMode' in blendFields &&
    blendFields.blendMode === 'premultiplied' &&
    alphaModeVal !== 2 &&
    a > 1e-6;
  const invA = unpremul ? 1 / a : 1;
  return [Number(bc[0]) * invA, Number(bc[1]) * invA, Number(bc[2]) * invA, a];
}
function buildOptionalShaderAndSamplerFields(
  samplerKey: KernelResourceKey | undefined,
  customShaderKey: KernelResourceKey | undefined,
  extraParams: Float32Array | undefined,
  customBindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
): Partial<KernelStandardMaterialInput> {
  return {
    ...(samplerKey !== undefined ? { samplerKey } : {}),
    ...(customShaderKey !== undefined ? { customShaderKey } : {}),
    ...(extraParams !== undefined ? { extraParams } : {}),
    ...(customBindings !== undefined ? { customBindings } : {}),
  };
}
function resolveMaterialPassAndQueue(
  asset: T.MaterialAsset,
  passIndex: number | undefined,
  transmission: number,
) {
  const pass0 =
    passIndex !== undefined
      ? 'passes' in asset
        ? asset.passes?.[passIndex]
        : undefined
      : selectForwardMaterialPass(asset);
  const rs = pass0?.renderState;
  const mod = pass0?.program?.module ?? '';
  const q = resolvePassQueue(pass0, rs) ?? (transmission > 0 ? 3002 : undefined);
  const transparentQueue = (typeof q === 'number' && q >= 3000) || transmission > 0;
  return { rs, mod, q, transparentQueue };
}

export function decodeKernelMaterialInput(params: {
  readonly key: KernelResourceKey;
  readonly passIndex?: number | undefined;
  readonly asset: T.MaterialAsset;
  readonly vals: Record<string, T.MaterialValue>;
  readonly isMed: boolean;
  readonly resolveTex: (v: T.MaterialValue | null | undefined) => KernelResourceKey | undefined;
  readonly resolveSmp?:
    | ((
        h: T.AssetHandle | undefined,
        texKey: KernelResourceKey,
      ) => { readonly key?: KernelResourceKey; readonly desc?: KernelSamplerDesc } | undefined)
    | undefined;
  readonly samplerKey?: KernelResourceKey | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly customShaderKey?: KernelResourceKey | undefined;
  readonly extraParams?: Float32Array | undefined;
  readonly customBindings?: readonly KernelStandardMaterialCustomBinding[] | undefined;
  readonly resolveCompactSubsurfaceProfileId?: ((key: number) => number) | undefined;
}) {
  const { key, asset, vals, isMed, resolveTex, samplerKey, customShaderKey, extraParams } = params;
  const transmission = readNumOrDefault(vals.transmission, 0);
  const { rs, mod, q, transparentQueue } = resolveMaterialPassAndQueue(
    asset,
    params.passIndex,
    transmission,
  );
  const unlit = isDecodedMaterialUnlit(asset, mod);
  const roughness = readNumOrDefault(vals.roughness, 0.5);
  const bc = readVecOrDefault(vals.baseColor, [1, 1, 1, 1]);
  const em = readVecOrDefault(vals.emissive ?? vals.emissiveColor, [0, 0, 0]);
  const emI = readNumOrDefault(vals.emissiveIntensity, 1);
  const mrTex =
    resolveTex(vals.metallicRoughnessTexture) ??
    resolveTex(vals.roughnessTexture) ??
    resolveTex(vals.metallicTexture);
  const blendFields = resolveDecodedBlendFields(
    rs,
    isMed,
    asset,
    vals,
    Number(bc[3] ?? 1),
    transparentQueue,
  );
  const fwdOnly = isMaterialForwardOnlyInDeferred(asset, unlit, blendFields.transparent);
  const primaryTex = primaryUvTextureCandidate(vals);
  const scrollSpec = extractTextureUvScrollSpec(primaryTex);
  const uvTransform =
    scrollSpec !== undefined
      ? computeScrolledUvTransform(scrollSpec, params.elapsedSeconds ?? 0)
      : extractStaticTextureUvTransform(primaryTex);
  const baseTexKey = resolveTex(vals.baseColorTexture ?? vals.texture);
  const effSamplerKey =
    samplerKey ??
    (baseTexKey !== undefined ? params.resolveSmp?.(undefined, baseTexKey)?.key : undefined);
  const smpResolver =
    params.resolveSmp ?? (() => (effSamplerKey !== undefined ? { key: effSamplerKey } : undefined));
  const input: KernelStandardMaterialInput = Object.assign(
    {
      key,
      baseColor: computeDecodedBaseColor(bc, blendFields, vals.alphaMode),
      metallic: readNumOrDefault(vals.metallic, 0),
      roughness,
      occlusionStrength: readNumOrDefault(vals.occlusionStrength, 1),
      flatShading: readNumOrDefault(vals.flatShading, 0) > 0.5,
      emissive: [Number(em[0]) * emI, Number(em[1]) * emI, Number(em[2]) * emI] as [
        number,
        number,
        number,
      ],
      unlit,
      doubleSided: rs?.cullMode === 'none',
      ...(fwdOnly ? { forwardOnlyInDeferred: true } : {}),
      ...(uvTransform !== undefined ? { uvTransform } : {}),
    },
    extractNormalScaleFields(vals.normalScale),
    extractMaterialClippingFields(vals),
    blendFields,
    extractRenderStateDepthAndFog(rs),
    extractOptionalMaterialScalars(vals, rs, q, transmission),
    extractWaveEPhysicalAndSwitchFields(
      asset,
      vals,
      unlit,
      params.passIndex ?? 0,
      params.resolveCompactSubsurfaceProfileId,
    ),
    extractWaveETextureSlots(vals, resolveTex, smpResolver, effSamplerKey),
    {
      baseColorTextureKey: baseTexKey,
      normalTextureKey: resolveTex(vals.normalTexture),
      metallicRoughnessTextureKey: mrTex,
      emissiveTextureKey: resolveTex(vals.emissiveTexture),
      occlusionTextureKey: resolveVariantFallbackOcclusionKey(customShaderKey, vals, resolveTex),
    },
    buildOptionalShaderAndSamplerFields(
      effSamplerKey,
      customShaderKey,
      extraParams,
      params.customBindings,
    ),
  );
  return { input, unlit, transmission, roughness, mod, scrollSpec };
}
export const isIdentityMat4At = (m: ArrayLike<number>, o: number): boolean =>
  m[o] === 1 &&
  m[o + 5] === 1 &&
  m[o + 10] === 1 &&
  m[o + 15] === 1 &&
  m[o + 12] === 0 &&
  m[o + 13] === 0 &&
  m[o + 14] === 0 &&
  m[o + 1] === 0 &&
  m[o + 2] === 0 &&
  m[o + 4] === 0 &&
  m[o + 6] === 0 &&
  m[o + 8] === 0 &&
  m[o + 9] === 0;
export function composeTrsMat4At(
  pos: ArrayLike<number>,
  quat: ArrayLike<number>,
  sc: ArrayLike<number>,
  out: Float32Array,
  o: number,
): void {
  const x = quat[0] ?? 0;
  const y = quat[1] ?? 0;
  const z = quat[2] ?? 0;
  const w = quat[3] ?? 1;
  const sx = sc[0] ?? 1;
  const sy = sc[1] ?? 1;
  const sz = sc[2] ?? 1;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  out[o] = (1 - (yy + zz)) * sx;
  out[o + 1] = (xy + wz) * sx;
  out[o + 2] = (xz - wy) * sx;
  out[o + 3] = 0;
  out[o + 4] = (xy - wz) * sy;
  out[o + 5] = (1 - (xx + zz)) * sy;
  out[o + 6] = (yz + wx) * sy;
  out[o + 7] = 0;
  out[o + 8] = (xz + wy) * sz;
  out[o + 9] = (yz - wx) * sz;
  out[o + 10] = (1 - (xx + yy)) * sz;
  out[o + 11] = 0;
  out[o + 12] = pos[0] ?? 0;
  out[o + 13] = pos[1] ?? 0;
  out[o + 14] = pos[2] ?? 0;
  out[o + 15] = 1;
}
export function writeKernelPoseMatrixAt(
  gt: { readonly world?: Float32Array | ArrayLike<number> } | undefined,
  t: Readonly<Record<'pos' | 'quat' | 'scale', ArrayLike<number>>> | undefined,
  out: Float32Array,
  o = 0,
): void {
  if (t) {
    composeTrsMat4At(t.pos, t.quat, t.scale, out, o);
    if (!isIdentityMat4At(out, o) || !gt?.world) return;
  }
  if (gt?.world) {
    for (let i = 0; i < 16; i++) out[o + i] = gt.world[i] ?? 0;
    return;
  }
  out.fill(0, o, o + 16);
  out[o] = 1;
  out[o + 5] = 1;
  out[o + 10] = 1;
  out[o + 15] = 1;
}
export function buildKernelCameraOptics(
  cam: Readonly<
    Record<'near' | 'far' | 'fov' | 'aspect' | 'left' | 'right' | 'bottom' | 'top', number>
  > & {
    readonly isOrtho: boolean;
    readonly infiniteFarPlane?: boolean;
    readonly autoAspect?: boolean | undefined;
  },
  fallbackAspect: number,
  hasCameraView = false,
) {
  const proj = new Float32Array(16);
  const [near, far, fov] = [
    Math.max(0.01, cam.near),
    Math.max(cam.far, 1),
    cam.fov > 0 ? cam.fov : Math.PI / 3,
  ];
  const aspect =
    (hasCameraView ? cam.autoAspect === false : true) && cam.aspect > 0
      ? cam.aspect
      : fallbackAspect;
  if (cam.isOrtho)
    kernelMat4OrthoReverseZ(cam.left, cam.right, cam.bottom, cam.top, near, far, proj);
  // CameraStackTypes.cpp:344 uses equal clipping distances for infinite reverse Z.
  // The authored far value still bounds culling, shadow cascades and light clusters.
  else kernelMat4Perspective(fov, aspect, near, cam.infiniteFarPlane ? Infinity : far, proj);
  return {
    proj,
    near,
    far,
    fov,
    aspect,
    projection: (cam.isOrtho ? 'orthographic' : 'perspective') as 'orthographic' | 'perspective',
    ...(cam.isOrtho
      ? {
          orthoHalfWidth: Math.max(0.1, Math.abs(cam.right - cam.left) * 0.5),
          orthoHalfHeight: Math.max(0.1, Math.abs(cam.top - cam.bottom) * 0.5),
        }
      : {}),
  };
}
function deriveDofFocalLength(sh: number, explicitFl: number | undefined, camFov?: number): number {
  if (explicitFl !== undefined && explicitFl > 0) return Math.fround(explicitFl);
  if (camFov !== undefined && !(camFov > 0 && camFov < Math.PI)) return 0;
  const fov = Math.fround(camFov ?? Math.PI / 3);
  return Math.fround(sh / (2 * Math.tan(fov / 2)));
}
function validDofFrameBounds(
  fd: number,
  fs: number,
  sh: number,
  fl: number,
  mr: number,
  qn: number,
  qf: number,
): boolean {
  if (!(mr > 0 && mr <= 32 && fl > 0 && sh > 0 && fd > fl)) return false;
  if (!(fs >= Math.fround(0.7) && fs <= 32 && qn > 0 && qf > qn)) return false;
  return fd >= qn && fd <= qf && Math.fround(qn / qf) > 0;
}
export function buildDofKernelInput(
  dof: {
    readonly blurSide?: number;
    readonly quality?: number;
    readonly focusDistance?: number;
    readonly fStop?: number;
    readonly sensorHeight?: number;
    readonly focalLength?: number;
    readonly maxRadiusPixels?: number;
  },
  near: number,
  far: number,
  w: number,
  h: number,
  camFov?: number,
) {
  const [fd, fs, sh, mr] = [
    Math.fround(dof.focusDistance ?? 8),
    Math.fround(dof.fStop ?? 2.8),
    Math.fround(dof.sensorHeight ?? 0.024),
    Math.fround(dof.maxRadiusPixels ?? 16),
  ];
  const [fl, qn, qf] = [
    deriveDofFocalLength(sh, dof.focalLength, camFov),
    Math.fround(near),
    Math.fround(far),
  ];
  if (!validDofFrameBounds(fd, fs, sh, fl, mr, qn, qf)) return undefined;
  const [outW, outH] = [Math.fround(Math.max(1, w | 0)), Math.fround(Math.max(1, h | 0))];
  const coc = Math.fround(outH * ((fl / sh / (2 * fs)) * (fl / (fd - fl))));
  if (!(Number.isFinite(coc) && coc > 0)) return undefined;
  const [sideCode, qualCode] = [
    dof.blurSide === 1 ? 1 : dof.blurSide === 2 ? 2 : 0,
    dof.quality === 0 ? 0 : dof.quality === 2 ? 2 : 1,
  ];
  const ubo = new Float32Array([
    fd,
    fs,
    sh,
    fl,
    outH,
    mr,
    sideCode,
    qualCode,
    qn,
    qf,
    outW,
    0,
    coc,
    0,
    0,
    0,
  ]);
  return {
    blurSide: (sideCode === 1 ? 'near' : sideCode === 2 ? 'far' : 'both') as
      | 'far'
      | 'near'
      | 'both',
    quality: (qualCode === 2 ? 'high' : qualCode === 0 ? 'low' : 'medium') as
      | 'high'
      | 'low'
      | 'medium',
    focusDistance: fd,
    fStop: fs,
    sensorHeight: sh,
    focalLength: fl,
    maxRadiusPixels: mr,
    near: qn,
    far: qf,
    uboBytes: new Uint8Array(ubo.buffer),
  };
}
const xlatePlane = (
  p: readonly [number, number, number, number],
  t: readonly [number, number, number],
): readonly [number, number, number, number] => [
  p[0],
  p[1],
  p[2],
  p[3] - (p[0] * t[0] + p[1] * t[1] + p[2] * t[2]),
];
const PRE_VIEW_DISTANCE = 16_384;
const ORIGIN_GRID = 64;
const MAX_EYE_OFFSET = 256;
const snapTranslation = (x: number) => -Math.round(x / ORIGIN_GRID) * ORIGIN_GRID || 0;

/** One optional anchor per host. Never retain a World, camera or frame. */
export class KernelStableViewOrigin {
  private anchor:
    | {
        readonly key: string;
        readonly version: number;
        readonly translation: readonly [number, number, number];
      }
    | undefined;
  // ECS Camera.historyVersion is u32. Keep translated histories disjoint from
  // those values without allocating a new history slot per origin.
  private epoch = 2 ** 32;

  get generation(): number | undefined {
    return this.anchor && this.epoch;
  }

  reset(): void {
    this.anchor = undefined;
  }

  resolve(cam: KernelStandardCameraInput, distance: number) {
    const key = cam.viewHistoryKey;
    const version = cam.historyVersion ?? 0;
    const a = this.anchor;
    const prev = a && a.key === key && a.version === version ? a.translation : undefined;
    // Enter at the ordinary threshold. A narrow return band prevents thrashing
    // there, and the distance to the held anchor bounds precision on all axes.
    if (
      !key ||
      !cam.view ||
      !cam.proj ||
      // The optional motion-blur bounds pass still projects absolute ECS matrices.
      cam.motionBlur !== undefined ||
      !Number.isFinite(distance) ||
      distance <= PRE_VIEW_DISTANCE - (prev ? ORIGIN_GRID : 0)
    ) {
      this.reset();
      return undefined;
    }
    const [x, y, z] = cam.position;
    if (prev && Math.hypot(x + prev[0], y + prev[1], z + prev[2]) <= MAX_EYE_OFFSET) return prev;
    this.anchor = {
      key,
      version,
      translation: [snapTranslation(x), snapTranslation(y), snapTranslation(z)],
    };
    this.epoch++;
    return this.anchor.translation;
  }
}

export function applyKernelPreViewTranslation(
  cam: KernelStandardCameraInput,
  lights: readonly KernelStandardLightInput[],
  stableOrigin?: KernelStableViewOrigin,
): { camera: KernelStandardCameraInput; lights: readonly KernelStandardLightInput[] } {
  const [cx, cy, cz] = [cam.position[0] ?? 0, cam.position[1] ?? 0, cam.position[2] ?? 0];
  const distance = Math.hypot(cx, cy, cz);
  const anchor = stableOrigin?.resolve(cam, distance);
  if ((!anchor && distance <= PRE_VIEW_DISTANCE) || !cam.view || !cam.proj)
    return { camera: cam, lights };
  const pvt: readonly [number, number, number] = anchor ?? [-cx, -cy, -cz];
  const position: readonly [number, number, number] = anchor
    ? [cx + anchor[0], cy + anchor[1], cz + anchor[2]]
    : [0, 0, 0];
  const tv = new Float32Array(cam.view);
  if (anchor) {
    // Rebuild -R * residual before rounding. Subtracting two large f32 view
    // translations would lose the sub-metre camera motion we want to keep.
    const [x, y, z] = position;
    for (let i = 0; i < 3; i++)
      tv[12 + i] = -((tv[i] ?? 0) * x + (tv[i + 4] ?? 0) * y + (tv[i + 8] ?? 0) * z);
  } else {
    tv[12] = tv[13] = tv[14] = 0;
  }
  return {
    camera: {
      ...cam,
      position,
      ...(anchor ? { historyVersion: stableOrigin?.generation } : {}),
      view: tv,
      viewProj: kernelMat4Multiply(cam.proj, tv, new Float32Array(16)),
      preViewTranslation: pvt,
      ...(cam.clippingPlane ? { clippingPlane: xlatePlane(cam.clippingPlane, pvt) } : {}),
      ...(cam.clippingPlane1 ? { clippingPlane1: xlatePlane(cam.clippingPlane1, pvt) } : {}),
      ...(cam.clippingPlanes
        ? { clippingPlanes: cam.clippingPlanes.map((p) => xlatePlane(p, pvt)) }
        : {}),
    },
    lights: lights.map((l) =>
      l.position
        ? {
            ...l,
            position: [
              (l.position[0] ?? 0) + pvt[0],
              (l.position[1] ?? 0) + pvt[1],
              (l.position[2] ?? 0) + pvt[2],
            ] as const,
          }
        : l,
    ),
  };
}
export function rankKernelLocalLights(
  lights: readonly KernelStandardLightInput[],
  camPos: readonly [number, number, number],
): readonly KernelStandardLightInput[] {
  if (lights.length <= 16) return lights;
  const score = (l: KernelStandardLightInput) => {
    const r = typeof l.range === 'number' && Number.isFinite(l.range) ? l.range : 1e6;
    return (
      (l.intensity > 0 && (l.lightingChannels ?? 0xffff_ffff) !== 0 ? 0 : 1e9) +
      (Math.hypot(
        (l.position?.[0] ?? 0) - camPos[0],
        (l.position?.[1] ?? 0) - camPos[1],
        (l.position?.[2] ?? 0) - camPos[2],
      ) -
        Math.min(r, 1e6))
    );
  };
  return [
    ...lights.filter((l) => l.kind === 'directional'),
    ...lights.filter((l) => l.kind !== 'directional').sort((a, b) => score(a) - score(b)),
  ];
}
export function resolveDirectionalShadowTargets(
  lights: readonly KernelStandardLightInput[],
  camPos: readonly [number, number, number],
): readonly KernelStandardLightInput[] {
  if (
    !lights.some(
      (l) => l.kind === 'directional' && l.castShadow === true && l.shadowTarget === undefined,
    )
  )
    return lights;
  const shadowTarget: readonly [number, number, number] = [
    Math.round((camPos[0] ?? 0) * 0.5) * 2,
    Math.round((camPos[1] ?? 0) * 0.5) * 2,
    Math.round((camPos[2] ?? 0) * 0.5) * 2,
  ];
  return lights.map((l) =>
    l.kind === 'directional' && l.castShadow === true && l.shadowTarget === undefined
      ? { ...l, shadowTarget }
      : l,
  );
}
export function resolveKernelHwrtCapability(kernel: RenderKernelExecutionTarget):
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: 'adapter-lacks-feature' | 'backend-has-no-ray-query';
    } {
  const f = kernel.supportsSceneAccel;
  const ok = typeof f === 'function' ? f.call(kernel) : f;
  if (ok === true) return { supported: true };
  return {
    supported: false,
    reason:
      ok === false && kernel.backendKind === 'rust-wgpu-native'
        ? 'adapter-lacks-feature'
        : 'backend-has-no-ray-query',
  };
}
export const EMPTY_OIT_INELIGIBLE: Readonly<Record<OitTransparentIneligibleReason, number>> =
  Object.freeze({
    opaque: 0,
    'depth-write': 0,
    'additive-blend': 0,
    'multiply-blend': 0,
    'custom-blend': 0,
    'blend-not-eligible': 0,
    'depth-write-enabled': 0,
    'program-without-oit-output': 0,
  });
export function createSolidEnvironmentCubemap(
  assets: KernelOwnedAssetApi,
  prefilter?: (baseRgb32f: Float32Array, faceSize: number) => { readonly mipCount: number },
):
  | { readonly textureId: TextureId; readonly mipCount: number; readonly skySh: Float32Array }
  | undefined {
  const [fsz, rgb, mip0] = [
    16,
    new Float32Array(6 * 16 * 16 * 3).fill(1),
    new Uint8Array(6 * 16 * 16 * 8),
  ];
  const mipCount = prefilter === undefined ? 1 : Math.max(1, prefilter(rgb, fsz).mipCount);
  new Uint16Array(mip0.buffer).fill(float32ToHalf(1));
  const tr = assets.createTexture(
    { width: fsz, height: fsz, arrayLayerCount: 6, format: TEXTURE_FORMAT_RGBA16_FLOAT, usage: 6 },
    mip0,
  );
  if (!tr.ok) return undefined;
  return { textureId: tr.value, mipCount, skySh: new Float32Array(27) };
}
const v3 = (
  a: ArrayLike<number> | undefined,
  x: number,
  y: number,
  z: number,
  o = 0,
): [number, number, number] => [a?.[o] ?? x, a?.[o + 1] ?? y, a?.[o + 2] ?? z];
type AtmosphereComponentSnapshot = Omit<
  AtmosphereSkyKernelFeatureOptions,
  'rayleighScattering' | 'absorption' | 'backgroundOnly' | 'skyLuminanceFactor'
> & {
  readonly rayleighScattering?: ArrayLike<number>;
  readonly absorption?: ArrayLike<number>;
  readonly groundAlbedo?: ArrayLike<number>;
  readonly skyLuminanceFactor?: ArrayLike<number>;
  readonly aerialPerspectiveStart?: number;
  readonly aerialPerspectiveDepth?: number;
  readonly backgroundOnly?: boolean | number;
  readonly transmittanceMinLightElevationDegrees?: number;
};

function resolveAtmosphereBaseOptics(a: AtmosphereComponentSnapshot) {
  const minEl = Math.max(-90, Math.min(90, a.transmittanceMinLightElevationDegrees ?? -90));
  return {
    mieAnisotropy: a.mieAnisotropy ?? 0.8,
    planetRadius: a.planetRadius ?? 6_360_000,
    atmosphereHeight: a.atmosphereHeight ?? 60_000,
    rayleighScattering: v3(a.rayleighScattering, 5.802e-6, 13.558e-6, 33.1e-6),
    rayleighScaleHeight: a.rayleighScaleHeight ?? 8_000,
    mieScattering: a.mieScattering ?? 3.996e-6,
    mieAbsorption: a.mieAbsorption ?? 0.444e-6,
    mieScaleHeight: a.mieScaleHeight ?? 1_200,
    absorption: v3(a.absorption, 0.65e-6, 1.881e-6, 0.085e-6),
    absorptionPeakHeight: a.absorptionPeakHeight ?? 25_000,
    absorptionHalfWidth: a.absorptionHalfWidth ?? 15_000,
    multipleScattering: a.multipleScattering ?? 1,
    transmittanceMinLightElevationDegrees: minEl,
    aerialPerspectiveDistanceScale: a.aerialPerspectiveDistanceScale ?? 1,
    aerialPerspectiveStartDepth: Math.max(0, a.aerialPerspectiveStart ?? 100),
    skyLuminanceFactor: v3(a.skyLuminanceFactor, 1, 1, 1),
    heightFogContribution: Math.max(0, a.heightFogContribution ?? 1),
  };
}

export function buildAtmosphereSkyParams(
  a: AtmosphereComponentSnapshot,
  sun?: {
    readonly towardSun: readonly [number, number, number];
    readonly color: readonly [number, number, number];
    readonly intensity: number;
  },
): {
  readonly atmoOpts: AtmosphereSkyKernelFeatureOptions;
  readonly aerialInput?: KernelStandardFrameInput['atmosphereAerial'];
} {
  const base = resolveAtmosphereBaseOptics(a);
  const [sunDirection, sunColor, sunIntensity] = [
    sun?.towardSun ?? ([0.4, 0.75, -0.5] as const),
    sun?.color ?? ([1, 0.98, 0.95] as const),
    sun?.intensity ?? 1,
  ];
  const bgOnly = Boolean(a.backgroundOnly);
  const atmoOpts: AtmosphereSkyKernelFeatureOptions = {
    ...base,
    physical: true,
    backgroundOnly: bgOnly,
    turbidity: 2.2,
    skyViewSampleCountMin: a.skyViewSampleCountMin,
    skyViewSampleCountMax: a.skyViewSampleCountMax,
    transmittanceSmallFormat: a.transmittanceSmallFormat,
    fastAerialDepth:
      a.aerialPerspectiveDepth === 4 ||
      a.aerialPerspectiveDepth === 8 ||
      a.aerialPerspectiveDepth === 16
        ? a.aerialPerspectiveDepth
        : undefined,
    sunAngularRadius: a.sunAngularRadius ?? 0.004675,
    aerialPerspectiveQuality: 'rgb',
    groundColor: v3(a.groundAlbedo, 0.4, 0.4, 0.4),
    ...(sun ? { sunDirection, sunColor, sunIntensity } : {}),
  };
  const groundTrans =
    !bgOnly && sun !== undefined ? groundSolarTransmittance(base, sun.towardSun, false) : undefined;
  const aerialInput = !bgOnly
    ? {
        ...base,
        sunDirection,
        sunColor,
        sunIntensity,
        exposureScale: 1,
        fastMode: false,
        ...(groundTrans === undefined ? {} : { groundSolarTransmittance: groundTrans }),
      }
    : undefined;
  return { atmoOpts, ...(aerialInput ? { aerialInput } : {}) };
}
export function collectExecutedPasses(
  passes: readonly string[],
  planarCapturedFaces = 0,
): readonly string[] {
  const out: string[] = [];
  for (let f = 0; f < planarCapturedFaces; f++) out.push(`planar-reflection-face-${f}`);
  if (passes.some((p) => p.includes('shadow')) && !passes.includes('directional-shadow')) {
    out.push('directional-shadow');
  }
  let insertedStdShadow = passes.includes('standard-shadow-depth');
  for (const p of passes) {
    if (!insertedStdShadow && p.startsWith('standard-shadow-')) {
      out.push('standard-shadow-depth');
      insertedStdShadow = true;
    }
    out.push(p);
  }
  return out;
}
export type { KernelStandardCustomShaderOptions };

const fin = (v: unknown, fb?: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
const v3Arr = v3;
const localShadow = (nearP: number, farP: number, inten: number, range?: number) => ({
  castShadow: true,
  shadowNear: nearP > 0 ? nearP : 0.5,
  shadowDistance: range ?? (farP > 0 ? farP : 500),
  shadowIntensity: fin(inten, 1) ?? 1,
});
function srcExtent(ax: number, ay: number, az: number, lenRaw: number, radRaw: number) {
  const [r, len] = [fin(radRaw, 0) ?? 0, fin(lenRaw, 0) ?? 0];
  const mag = len > 0 ? Math.hypot(ax, ay, az) : 0;
  const inv = mag > 1e-6 ? (len * 0.5) / mag : 0;
  return {
    ...(inv > 0 ? { sourceHalfAxis: [ax * inv, ay * inv, az * inv] as const } : {}),
    ...(r > 0 ? { sourceRadius: r } : {}),
  };
}
export function resolveLightLinearColor(
  rawColor: unknown,
  useTemperature: unknown,
  temperature: unknown,
): [number, number, number] {
  const base = v3Arr((rawColor as ArrayLike<number>) ?? [1, 1, 1], 1, 1, 1);
  if (useTemperature !== true) return base;
  const k = T.kelvinToLinearRgb(fin(temperature, 6500) ?? 6500);
  return [base[0] * k[0], base[1] * k[1], base[2] * k[2]];
}

function directionalLightShaftFields(dl: Record<string, unknown>) {
  if (!dl.lightShaftOcclusion && !dl.lightShaftBloom) return undefined;
  return {
    lightShaftOcclusion: dl.lightShaftOcclusion === true,
    occlusionMaskDarkness: dl.occlusionMaskDarkness as number | undefined,
    occlusionDepthRange: dl.occlusionDepthRange as number | undefined,
    lightShaftBloom: dl.lightShaftBloom === true,
    bloomScale: dl.bloomScale as number | undefined,
    bloomThreshold: dl.bloomThreshold as number | undefined,
    bloomMaxBrightness: dl.bloomMaxBrightness as number | undefined,
    bloomTint: v3Arr(dl.bloomTint as ArrayLike<number> | undefined, 1, 1, 1),
    lightShaftOverrideDirection: v3Arr(
      dl.lightShaftOverrideDirection as ArrayLike<number> | undefined,
      0,
      0,
      0,
    ),
  };
}
function resolveDirectionalShadowAngularRadius(dl: Record<string, unknown>): number | undefined {
  if (fin(dl.shadowAngularRadius) !== undefined) return Number(dl.shadowAngularRadius);
  if (fin(dl.sourceAngle) !== undefined && Number(dl.sourceAngle) >= 0) {
    return 0.5 * Number(dl.sourceAngle) * (Math.PI / 180);
  }
  return undefined;
}

function buildDirectionalOptionalShadowFields(
  dl: Record<string, unknown>,
  defaultFilter?: 'pcfMobile3',
): Partial<KernelStandardLightInput> {
  const angularRadius = resolveDirectionalShadowAngularRadius(dl);
  return {
    ...(fin(dl.indirectLightingIntensity) !== undefined
      ? { indirectLightingIntensity: Math.max(0, Number(dl.indirectLightingIntensity)) }
      : {}),
    ...(fin(dl.splitLambda) !== undefined ? { splitLambda: Number(dl.splitLambda) } : {}),
    ...((fin(dl.mapSize, 0) ?? 0) > 0 ? { shadowMapSize: Math.round(Number(dl.mapSize)) } : {}),
    ...(fin(dl.depthBias) !== undefined ? { shadowBias: Number(dl.depthBias) } : {}),
    ...(fin(dl.normalBias) !== undefined ? { shadowNormalBias: Number(dl.normalBias) } : {}),
    ...(fin(dl.shadowFilter) !== undefined
      ? { shadowFilter: resolveDirectionalShadowFilter(Number(dl.shadowFilter), defaultFilter) }
      : {}),
    ...(angularRadius !== undefined ? { shadowAngularRadius: angularRadius } : {}),
    ...(fin(dl.maxPenumbraTexels) !== undefined
      ? { shadowMaxPenumbraTexels: Number(dl.maxPenumbraTexels) }
      : {}),
  };
}

export function resolveDirectionalDirection(
  rawDirection: unknown,
  worldMatrix?: ArrayLike<number>,
): [number, number, number] {
  if (rawDirection !== undefined && rawDirection !== null) {
    const rd = v3Arr(rawDirection as ArrayLike<number>, 0, 0, 0);
    const dl = Math.hypot(rd[0], rd[1], rd[2]);
    if (dl > 1e-6) return [rd[0] / dl, rd[1] / dl, rd[2] / dl];
  }
  if (worldMatrix !== undefined && worldMatrix.length >= 11) {
    // Only derive world -Z forward when the entity carries a non-identity rotation;
    // an identity Transform (e.g. `{ pos: [0, 10, 0] }`) falls back to straight down `[0, -1, 0]`
    // instead of silently aiming horizontally along `[0, 0, -1]`.
    const fx = -(worldMatrix[8] ?? 0);
    const fy = -(worldMatrix[9] ?? 0);
    const fz = -(worldMatrix[10] ?? 1);
    const fl = Math.hypot(fx, fy, fz);
    if (fl > 1e-6) {
      const nx = fx / fl;
      const ny = fy / fl;
      const nz = fz / fl;
      const isIdentityForward =
        Math.abs(nx) < 1e-5 && Math.abs(ny) < 1e-5 && Math.abs(nz + 1) < 1e-5;
      if (!isIdentityForward) {
        return [nx, ny, nz];
      }
    }
  }
  return [0, -1, 0];
}

export function buildDirectionalLightKernelInput(
  id: number,
  dl: Record<string, unknown>,
  defaultFilter?: 'pcfMobile3',
  lightEntityId?: number,
  worldMatrix?: ArrayLike<number>,
): KernelStandardLightInput {
  const cascadeCount = Math.max(0, Math.min(4, Math.round(fin(dl.cascadeCount, 1) ?? 1)));
  return {
    id,
    kind: 'directional',
    lightEntityId,
    ...directionalLightShaftFields(dl),
    direction: resolveDirectionalDirection(dl.direction, worldMatrix),
    color: resolveLightLinearColor(dl.color, dl.useTemperature, dl.temperature),
    intensity: Number(dl.intensity ?? 1),
    castShadow: dl.castShadow === true && cascadeCount > 0,
    atmosphereSunLightIndex:
      dl.atmosphereSunLight === false ? -1 : Number(dl.atmosphereSunLightIndex ?? 0),
    perPixelAtmosphereTransmittance: dl.perPixelAtmosphereTransmittance === true,
    cascadeCount,
    cascadeBlend: fin(dl.cascadeBlend, 0) ?? 0,
    shadowDistance: Number(dl.shadowDistance) > 0 ? Number(dl.shadowDistance) : 24,
    shadowIntensity: fin(dl.shadowIntensity, 1) ?? 1,
    shadowBiasMode: dl.shadowBiasMode === 1 ? 'constant' : 'receiverPlane',
    staticShadowCache: dl.staticShadowCache !== false,
    staggerCascades: dl.staggerCascades === true,
    contactShadowLength:
      (fin(dl.contactShadowLength, 0) ?? 0) > 0 ? Number(dl.contactShadowLength) : 0,
    lightingChannels:
      dl.lightingChannels === undefined ? 0xffff_ffff : Number(dl.lightingChannels) >>> 0,
    ...buildDirectionalOptionalShadowFields(dl, defaultFilter),
  };
}
function buildPointShadowFields(ps: Record<string, unknown> | undefined, r: number | undefined) {
  if (!ps) return {};
  return {
    ...localShadow(
      Number(ps.nearPlane ?? 0),
      Number(ps.farPlane ?? 0),
      Number(ps.shadowIntensity ?? 1),
      r,
    ),
    shadowBias: fin(ps.depthBias, 0.08) ?? 0.08,
    shadowNormalBias: fin(ps.normalBias, 0.6) ?? 0.6,
    shadowBiasMode: (ps.shadowBiasMode === 1 ? 'constant' : 'receiverPlane') as
      | 'constant'
      | 'receiverPlane',
    ...(fin(ps.shadowFilter) !== undefined ? { shadowFilter: Number(ps.shadowFilter) } : {}),
  };
}
export function buildPointLightKernelInput(
  id: number,
  m: Float32Array,
  pl: Record<string, unknown>,
  ps?: Record<string, unknown>,
  entity?: number,
): KernelStandardLightInput {
  const r = (fin(pl.range, 0) ?? 0) > 0 ? Number(pl.range) : undefined;
  const sh = buildPointShadowFields(ps, r);
  return {
    id,
    kind: 'point',
    volumetricShadowEntity:
      (ps !== undefined || pl.castShadow === true) && pl.castVolumetricShadow === true
        ? entity
        : undefined,
    position: v3Arr(m, 0, 0, 0, 12),
    color: resolveLightLinearColor(pl.color, pl.useTemperature, pl.temperature),
    intensity: Number(pl.intensity ?? 1),
    volumetricScatteringIntensity: Math.max(0, fin(pl.volumetricScatteringIntensity, 1) ?? 1),
    range: r ?? 1e9,
    decay: fin(pl.decay, 2) ?? 2,
    lightingChannels:
      pl.lightingChannels === undefined ? 0xffff_ffff : Number(pl.lightingChannels) >>> 0,
    ...(fin(pl.indirectLightingIntensity) !== undefined
      ? { indirectLightingIntensity: Math.max(0, Number(pl.indirectLightingIntensity)) }
      : {}),
    ...srcExtent(
      m[4] ?? 0,
      m[5] ?? 1,
      m[6] ?? 0,
      Number(pl.sourceLength ?? 0),
      Number(pl.sourceRadius ?? 0),
    ),
    ...sh,
  };
}
function resolveSpotDirection(m: Float32Array, raw: unknown): [number, number, number] {
  const rd = raw ? v3Arr(raw as ArrayLike<number>, 0, 0, 0) : ([0, 0, 0] as const);
  const dl = Math.hypot(rd[0], rd[1], rd[2]);
  if (dl > 1e-6) return [rd[0] / dl, rd[1] / dl, rd[2] / dl];
  const [fx, fy, fz] = [-(m[8] ?? 0), -(m[9] ?? 0), -(m[10] ?? 1)];
  const fl = Math.hypot(fx, fy, fz);
  return fl > 1e-6 ? [fx / fl, fy / fl, fz / fl] : [0, 0, -1];
}
export function buildSpotLightKernelInput(
  id: number,
  m: Float32Array,
  sl: Record<string, unknown>,
  entity?: number,
): KernelStandardLightInput {
  const outDeg = fin(sl.outerConeDeg, 60) ?? 60;
  const inDeg = fin(sl.innerConeDeg) !== undefined ? Math.min(Number(sl.innerConeDeg), outDeg) : 0;
  const r = (fin(sl.range, 0) ?? 0) > 0 ? Number(sl.range) : undefined;
  const dirN = resolveSpotDirection(m, sl.direction);
  return {
    id,
    kind: 'spot',
    volumetricShadowEntity:
      sl.castShadow === true && sl.castVolumetricShadow === true ? entity : undefined,
    position: v3Arr(m, 0, 0, 0, 12),
    direction: dirN,
    color: resolveLightLinearColor(sl.color, sl.useTemperature, sl.temperature),
    intensity: Number(sl.intensity ?? 1),
    volumetricScatteringIntensity: Math.max(0, fin(sl.volumetricScatteringIntensity, 1) ?? 1),
    range: r ?? 1e9,
    decay: fin(sl.decay, 2) ?? 2,
    innerConeCos: Math.cos((inDeg * Math.PI) / 180),
    outerConeCos: Math.cos((outDeg * Math.PI) / 180),
    lightingChannels:
      sl.lightingChannels === undefined ? 0xffff_ffff : Number(sl.lightingChannels) >>> 0,
    ...(fin(sl.indirectLightingIntensity) !== undefined
      ? { indirectLightingIntensity: Math.max(0, Number(sl.indirectLightingIntensity)) }
      : {}),
    ...srcExtent(
      dirN[0],
      dirN[1],
      dirN[2],
      Number(sl.sourceLength ?? 0),
      Number(sl.sourceRadius ?? 0),
    ),
    ...(sl.castShadow === true
      ? localShadow(
          Number(sl.nearPlane ?? 0),
          Number(sl.farPlane ?? 0),
          Number(sl.shadowIntensity ?? 1),
          r,
        )
      : {}),
  };
}
export function buildEmptyReflectionStatus() {
  return {
    planarActive: false,
    planarCaptureCount: 0,
    planarCapturedFacesThisFrame: 0,
    planarWidth: 0,
    planarHeight: 0,
    planarTextureId: undefined as TextureId | undefined,
    cubeCaptures: [] as readonly (Readonly<Record<'capturedFaceMask' | 'faceSize', number>> & {
      readonly kind: string;
      readonly textureId?: TextureId;
      readonly entityKey?: number;
    })[],
    activeProbeTextureId: undefined as TextureId | undefined,
    activeProbeCount: 0,
    probeTable: { count: 0 },
    pmremArrays: undefined as unknown,
  };
}
export type OitSubsurfaceSyncState = Readonly<Record<'subsurfaceActive' | 'oitActive', boolean>> &
  Readonly<
    Record<'oitEligibleCount' | 'oitAccumulatedDrawCount' | 'oitSortedDrawCount', number>
  > & {
    readonly oitIneligible: Readonly<Record<OitTransparentIneligibleReason, number>>;
    readonly oitRequestedMode: 'sorted' | 'weighted-blended';
    readonly oitWeightFormat: 'r16float' | 'rgba16float';
  };
export function computeOitAndSubsurfaceSyncState(params: {
  readonly profiles: readonly SubsurfaceProfileEntry[];
  readonly transparentFacts: readonly {
    readonly count: number;
    readonly oitEligible: boolean;
    readonly oitIneligibleReason: string | undefined;
    readonly asset: T.MaterialAsset;
  }[];
  readonly wantsOit: boolean;
  readonly r16: boolean;
  readonly setSubsurface?: ((p: Record<string, unknown>) => void) | undefined;
  readonly setOit?:
    | ((p: { enabled: boolean; eligibleCount: number; r16floatRenderable: boolean }) => void)
    | undefined;
}): OitSubsurfaceSyncState {
  const p0 = params.profiles[0];
  if (params.setSubsurface) {
    if (p0) {
      const compactProfiles = new Array<number>(params.profiles.length);
      for (let i = 0; i < params.profiles.length; i++) {
        compactProfiles[i] = (params.profiles[i] as SubsurfaceProfileEntry).key;
      }
      params.setSubsurface({
        active: true,
        quality: 'high',
        compactProfiles,
        radiusPx: p0.radiusPx,
        profileRgb: p0.profileRgb,
        strength: p0.strength,
      });
    } else {
      params.setSubsurface({ active: false });
    }
  }
  const oitWeightFormat = resolveOitWeightFormat(params.r16);
  let transDraws = 0;
  let eligDraws = 0;
  let inelig: Record<OitTransparentIneligibleReason, number> | undefined;
  const facts = params.transparentFacts;
  for (let i = 0; i < facts.length; i++) {
    const f = facts[i] as (typeof facts)[number];
    transDraws += f.count;
    if (f.oitEligible) {
      eligDraws += f.count;
      continue;
    }
    if (!params.wantsOit) continue;
    let reason = f.oitIneligibleReason as OitTransparentIneligibleReason | undefined;
    if (!reason) {
      const cls = classifyOitTransparentDraw({
        skinned: false,
        renderState: f.asset.passes?.[0]?.renderState,
        domain: f.asset.domain,
      });
      if (!cls.eligible) reason = cls.reason;
    }
    if (reason) {
      inelig ??= { ...EMPTY_OIT_INELIGIBLE };
      inelig[reason] = (inelig[reason] ?? 0) + f.count;
    }
  }
  const subsurfaceActive = params.profiles.length > 0 && params.setSubsurface !== undefined;
  if (!params.wantsOit) {
    params.setOit?.({ enabled: false, eligibleCount: 0, r16floatRenderable: params.r16 });
    return {
      subsurfaceActive,
      oitActive: false,
      oitEligibleCount: 0,
      oitWeightFormat,
      oitRequestedMode: 'sorted',
      oitAccumulatedDrawCount: 0,
      oitSortedDrawCount: transDraws,
      oitIneligible: EMPTY_OIT_INELIGIBLE,
    };
  }
  const oitActive = eligDraws > 0 && params.setOit !== undefined;
  params.setOit?.({ enabled: oitActive, eligibleCount: eligDraws, r16floatRenderable: params.r16 });
  return {
    subsurfaceActive,
    oitActive,
    oitEligibleCount: eligDraws,
    oitWeightFormat,
    oitRequestedMode: 'weighted-blended',
    oitAccumulatedDrawCount: oitActive ? eligDraws : 0,
    oitSortedDrawCount: oitActive ? Math.max(0, transDraws - eligDraws) : transDraws,
    oitIneligible: inelig ?? EMPTY_OIT_INELIGIBLE,
  };
}
function extractDecalSlotUv(raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('coordinates' in raw)) return undefined;
  const coords = (
    raw as {
      readonly coordinates?: {
        readonly physicalUvScale?: readonly [number, number];
        readonly transform?: {
          readonly scale?: readonly [number, number];
          readonly offset?: readonly [number, number];
          readonly rotation?: number;
        };
      };
    }
  ).coordinates;
  if (!coords) return undefined;
  return {
    scale: coords.transform?.scale,
    offset: coords.transform?.offset,
    rotation: coords.transform?.rotation,
    physicalUvScale: coords.physicalUvScale,
  };
}
function decodeDecalChannelToLinear(c: number, colorSpace: 'srgb' | 'linear' | undefined): number {
  if (colorSpace === 'linear') return c;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function decodeDecalLinearBaseColor(
  raw: unknown,
  colorSpace: 'srgb' | 'linear' | undefined,
): [number, number, number, number] {
  const bc = (
    Array.isArray(raw) || ArrayBuffer.isView(raw) ? raw : [1, 1, 1, 1]
  ) as ArrayLike<number>;
  return [
    decodeDecalChannelToLinear(Number(bc[0] ?? 1), colorSpace),
    decodeDecalChannelToLinear(Number(bc[1] ?? 1), colorSpace),
    decodeDecalChannelToLinear(Number(bc[2] ?? 1), colorSpace),
    Number(bc[3] ?? 1),
  ];
}
function decodeDecalNormalScale(raw: unknown): [number, number] {
  const ns = (Array.isArray(raw) || ArrayBuffer.isView(raw) ? raw : [1, 1]) as ArrayLike<number>;
  return [Number(ns[0] ?? 1), Number(ns[1] ?? 1)];
}
export function buildProjectedDecalDrawInput(
  trMat: Float32Array,
  pd: {
    readonly colorOpacity?: number;
    readonly normalOpacity?: number;
    readonly roughnessOpacity?: number;
    readonly opacity?: number;
    readonly normalThreshold?: number;
  },
  vals: Record<string, unknown>,
  texId: (v: unknown) => TextureId | undefined,
  invertMat4: (src: Float32Array, dst: Float32Array) => Float32Array,
  colorSpace?: 'srgb' | 'linear',
) {
  const hasColor = vals.baseColor != null || vals.baseColorTexture != null;
  const hasNormal = vals.normalTexture != null;
  const hasRoughness = vals.roughness != null || vals.roughnessTexture != null;
  const colorOpacity = hasColor ? (pd.colorOpacity ?? 1) : 0;
  const normalOpacity = hasNormal ? (pd.normalOpacity ?? 1) : 0;
  const roughnessOpacity = hasRoughness ? (pd.roughnessOpacity ?? 1) : 0;
  const opacity = pd.opacity ?? 1;
  if (opacity === 0 || (colorOpacity === 0 && normalOpacity === 0 && roughnessOpacity === 0)) {
    return undefined;
  }
  const nTex = texId(vals.normalTexture);
  return {
    transform: trMat,
    inverse: invertMat4(trMat, new Float32Array(16)),
    baseColor: decodeDecalLinearBaseColor(vals.baseColor, colorSpace),
    colorOpacity,
    normalOpacity,
    roughnessOpacity,
    opacity,
    roughness: typeof vals.roughness === 'number' ? vals.roughness : 0.5,
    normalScale: decodeDecalNormalScale(vals.normalScale),
    normalThreshold: pd.normalThreshold ?? 0,
    hasNormalTexture: nTex !== undefined,
    roughnessChannel: typeof vals.roughnessChannel === 'number' ? vals.roughnessChannel : 1,
    alphaCutoff: typeof vals.alphaCutoff === 'number' ? vals.alphaCutoff : 0,
    colorTextureId: texId(vals.baseColorTexture),
    normalTextureId: nTex,
    roughnessTextureId: texId(vals.roughnessTexture ?? vals.metallicRoughnessTexture),
    colorUv: extractDecalSlotUv(vals.baseColorTexture),
    normalUv: extractDecalSlotUv(vals.normalTexture),
    roughnessUv: extractDecalSlotUv(vals.roughnessTexture),
  };
}
function buildSharedPreAoConfig(
  preAo:
    | {
        readonly enabled?: boolean | undefined;
        readonly method?: 'ssao' | 'gtao' | undefined;
        readonly radius: number;
        readonly bias?: number | undefined;
        readonly intensity: number;
        readonly power?: number | undefined;
        readonly fadeDistance?: number | undefined;
        readonly fadeRadius?: number | undefined;
        readonly quality?: number | undefined;
      }
    | undefined,
) {
  if (preAo?.enabled !== true) return undefined;
  const effectiveQuality = resolveAmbientOcclusionEffectiveQuality(preAo.quality, 100);
  const qualityPermutation = resolveAmbientOcclusionShaderLevel(effectiveQuality);
  const levels = resolveAmbientOcclusionPassCount(effectiveQuality);
  return {
    enabled: true as const,
    method: preAo.method ?? DEFAULT_AMBIENT_OCCLUSION_METHOD,
    radius: preAo.radius,
    bias: preAo.bias ?? SSAO_DEFAULT_BIAS,
    intensity: clampAmbientOcclusionIntensity(preAo.intensity),
    ...(preAo.power !== undefined ? { power: preAo.power } : {}),
    ...(preAo.fadeDistance !== undefined ? { fadeDistance: preAo.fadeDistance } : {}),
    ...(preAo.fadeRadius !== undefined ? { fadeRadius: preAo.fadeRadius } : {}),
    qualityPermutation,
    levels,
  };
}

function applyMediumWaterOitFlags(
  out: Record<string, unknown>,
  params: Parameters<typeof buildCompositeFrameInputFromHost>[0],
): void {
  if (params.renderScale < 0.999) out.renderScale = params.renderScale;
  if (params.hasSingleLayerMedium) {
    out.needOpaqueDepthSnapshot = true;
    out.hasSingleLayerMedium = true;
  }
  if (params.hasActiveWater) {
    out.hasWaterSlw = true;
    out.needOpaqueDepthSnapshot = params.supportsScene4Bgl;
  }
  if (params.waterUnderwater) out.waterUnderwater = true;
  if (params.hasActiveWater && params.waterPossiblyIntersecting) {
    out.waterPossiblyIntersecting = true;
  }
  if (params.volumetricFogMaxDist !== undefined && params.volumetricFogMaxDist > 0) {
    out.volumetricFogMaxDist = params.volumetricFogMaxDist;
  }
  if (params.oitActive) out.oitEnabled = true;
}
function applyCompositePassThrough(
  out: Record<string, unknown>,
  options: Record<string, unknown>,
  forwardSsaoScale: number | undefined,
  fwdAo: unknown,
): void {
  if (
    forwardSsaoScale !== undefined &&
    ((fwdAo as { enabled?: boolean } | undefined)?.enabled ||
      (options.forwardScreenShadow as { ambientOcclusion?: unknown } | undefined)?.ambientOcclusion)
  ) {
    out.forwardSsaoScale = forwardSsaoScale;
  }
  if (options.forwardPrepass !== undefined) out.forwardPrepass = options.forwardPrepass;
  if (options.fixedSceneScale !== undefined) out.fixedSceneScale = options.fixedSceneScale;
  if (options.sceneHdrFormat !== undefined) out.sceneHdrFormat = options.sceneHdrFormat;
  if (options.forwardInlineSsr !== undefined) out.forwardInlineSsr = options.forwardInlineSsr;
  if (options.maxLocalLights !== undefined) out.maxLocalLights = options.maxLocalLights;
  if (options.clusterGrid !== undefined) out.clusterGrid = options.clusterGrid;
  if (options.geometryLane !== undefined) out.geometryLane = options.geometryLane;
  if (options.deferredSsr !== undefined) out.deferredSsr = options.deferredSsr;
  if (options.compactGbuffer === true) out.compactGbuffer = true;
  if (options.compactGbufferChannels === true) out.compactGbufferChannels = true;
  if (options.projectedDirectionalShadow === true) out.projectedDirectionalShadow = true;
}
function applyCompositeModeOverrides(
  out: Record<string, unknown>,
  params: Parameters<typeof buildCompositeFrameInputFromHost>[0],
  options: Record<string, unknown>,
  view: { readonly lightEntities?: unknown },
): void {
  if (params.aerial) out.atmosphereAerial = params.aerial;
  if (params.renderScale < 0.999) out.renderScale = params.renderScale;
  if (options.forwardScreenShadow) {
    out.forwardScreenShadow =
      view.lightEntities !== undefined
        ? {
            ...(options.forwardScreenShadow as Record<string, unknown>),
            lightEntities: view.lightEntities,
          }
        : { ...(options.forwardScreenShadow as Record<string, unknown>) };
  }
  if (params.isComp) out.compositeOnly = true;
  if (params.forceShadow) out.shadowCastersRevision = params.frameNumber + 1;
  if (params.isDirect) out.directOutput = true;
  if (params.extraCompositeFields !== undefined) {
    Object.assign(out, params.extraCompositeFields);
  } else if (options.renderPath === 'deferred' && !params.visActive) {
    out.deferredPath = true;
  }
}
function applyCompositeCoreFields(
  out: Record<string, unknown>,
  params: Parameters<typeof buildCompositeFrameInputFromHost>[0],
): void {
  const { view, cam, lights, options } = params;
  if (view.skylight) {
    out.skylight =
      options.ibl === false ? { ...view.skylight, irradianceOnly: true } : view.skylight;
  }
  out.camera = params.isComp
    ? { ...cam, cullMask: 0 }
    : options.skipTemporal === true
      ? { ...cam, skipTemporal: true }
      : cam;
  out.lights = lights;
  out.occlusionCandidates = params.occlusionCandidates;
  out.occlusionIndirect = params.occlusionIndirect;
  out.outputTextureId = options.outputTextureId;
  out.outputDepthTextureId = options.outputDepthTextureId;
  out.outputTextureFormats = options.outputTextureFormats;
  out.outputColorLayer = options.outputColorLayer;
  out.hdrReadbackTicketId = options.hdrReadbackTicketId;
  out.ldrReadbackTicketId = options.ldrReadbackTicketId;
  out.visibleSurfaceReadbackTicketId = params.wantsVisibleSurface
    ? options.visibleSurfaceReadbackTicketId
    : undefined;
  if (params.visibleSurface !== undefined) out.visibleSurface = params.visibleSurface;
  if (params.stencilRef !== undefined) out.stencilRef = params.stencilRef;
  out.snapshotCopies = options.snapshotCopies;
  out.extraReadbacks = params.extraReadbacks;
  out.mrtGBuffer = params.isDirect ? false : params.mrtGBuffer;
  out.gbufferNormalMode =
    options.compactGbuffer === true && params.gbufNorm === 'view' ? 'view-packed' : params.gbufNorm;
  out.deltaSeconds = options.deltaSeconds;
  out.elapsedSeconds = options.elapsedSeconds;
}
export function buildCompositeFrameInputFromHost(params: {
  readonly view: Omit<KernelStandardFrameInput, 'objects'> & {
    readonly lightEntities?: readonly (number | undefined)[];
  };
  readonly cam: KernelStandardCameraInput;
  readonly lights: readonly KernelStandardLightInput[];
  readonly options: Record<string, unknown>;
  readonly envBinding: EcsEnvFrameBinding;
  readonly outPolicy: Record<string, unknown>;
  readonly aerial: KernelStandardFrameInput['atmosphereAerial'] | undefined;
  readonly preAo:
    | {
        readonly enabled?: boolean | undefined;
        readonly radius: number;
        readonly bias?: number | undefined;
        readonly intensity: number;
      }
    | undefined;
  readonly extraReadbacks: KernelStandardFrameInput['extraReadbacks'];
  readonly occlusionCandidates: boolean;
  readonly occlusionIndirect: boolean | (() => boolean) | undefined;
  readonly mrtGBuffer: boolean;
  readonly gbufNorm: 'view' | 'world' | 'view-packed' | undefined;
  readonly isComp: boolean;
  readonly isDirect: boolean;
  readonly visActive: boolean;
  readonly fwdPreDisabled: boolean;
  readonly supportsForwardExtras: boolean;
  readonly supportsScene4Bgl: boolean;
  readonly forceShadow: boolean;
  readonly frameNumber: number;
  readonly renderScale: number;
  readonly hasSingleLayerMedium: boolean;
  readonly hasActiveWater: boolean;
  readonly waterUnderwater?: boolean | undefined;
  readonly waterPossiblyIntersecting?: boolean | undefined;
  readonly volumetricFogMaxDist?: number | undefined;
  readonly oitActive: boolean;
  readonly visibleSurface?: KernelStandardFrameInput['visibleSurface'] | undefined;
  readonly wantsVisibleSurface?: boolean | undefined;
  readonly stencilRef?: number | undefined;
  readonly forwardSsaoScale?: number | undefined;
  readonly extraCompositeFields?: Partial<KernelStandardFrameInput> | undefined;
}): KernelStandardFrameInput {
  const { view, options, preAo } = params;
  const sharedPreAo = buildSharedPreAoConfig(preAo);
  const isDeferred = options.renderPath === 'deferred';
  const fwdAo =
    options.forwardFullDepthSsao ??
    (sharedPreAo !== undefined &&
    !isDeferred &&
    !params.fwdPreDisabled &&
    params.supportsForwardExtras
      ? sharedPreAo
      : undefined);
  const defAo =
    options.deferredAo ?? (sharedPreAo !== undefined && isDeferred ? sharedPreAo : undefined);
  const out: Record<string, unknown> = Object.assign({}, view);
  applyCompositeCoreFields(out, params);
  Object.assign(out, params.envBinding, params.outPolicy);
  applyCompositePassThrough(out, options, params.forwardSsaoScale, fwdAo);
  applyCompositeModeOverrides(out, params, options, view);
  if (fwdAo) out.forwardFullDepthSsao = fwdAo;
  if (defAo) out.deferredAo = defAo;
  applyMediumWaterOitFlags(out, params);
  return out as unknown as KernelStandardFrameInput;
}
export interface EcsFeatureSyncContext<TWorld = unknown> {
  readonly world: TWorld;
  readonly frameIndex: number;
  readonly elapsedSeconds: number;
  readonly deltaSeconds: number;
}
export interface EcsFeatureSyncer<TWorld = unknown> {
  readonly id: string;
  readonly order: number;
  hasComponents?(world: TWorld): boolean;
  sync(ctx: EcsFeatureSyncContext<TWorld>): void;
  dispose?(): void;
}
export class EcsFeatureSyncRegistry<TWorld = unknown> {
  private syncers: EcsFeatureSyncer<TWorld>[] = [];
  private sorted = true;
  register(s: EcsFeatureSyncer<TWorld>): this {
    const i = this.syncers.findIndex((x) => x.id === s.id);
    if (i >= 0) this.syncers[i] = s;
    else this.syncers.push(s);
    this.sorted = false;
    return this;
  }
  unregister(id: string): boolean {
    const i = this.syncers.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.syncers.splice(i, 1)[0]?.dispose?.();
    return true;
  }
  get count(): number {
    return this.syncers.length;
  }
  syncFrame(ctx: EcsFeatureSyncContext<TWorld>): number {
    if (!this.sorted) {
      this.syncers.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      this.sorted = true;
    }
    let n = 0;
    for (const s of this.syncers) {
      if (s.hasComponents && !s.hasComponents(ctx.world)) continue;
      s.sync(ctx);
      n += 1;
    }
    return n;
  }
  dispose(): void {
    for (const s of this.syncers) s.dispose?.();
    this.syncers = [];
    this.sorted = true;
  }
}
type SnapRes<V> = { readonly ok: true; readonly value: V } | { readonly ok: false };
export type CopyBridgeAsset = (
  registry: object,
  handle: T.AssetHandle,
) => SnapRes<unknown> | undefined;
export interface MaterialSnapshotReaderLike {
  findByGuid?(guid: string): T.AssetHandle | undefined;
  revision?(h: T.AssetHandle): SnapRes<number>;
  snapshot(h: T.AssetHandle): SnapRes<{
    read<V>(id: number): SnapRes<V>;
    version?(id: number): SnapRes<number>;
    dispose(): void;
  }>;
}
export type CachedMaterialFacts = Readonly<Record<'handle' | 'revision', number>> &
  Readonly<Record<'isTransparent' | 'oitEligible', boolean>> & {
    readonly oitIneligibleReason: string | undefined;
    readonly subsurface: Omit<SubsurfaceProfileEntry, 'id'> | undefined;
    readonly asset: T.MaterialAsset;
    readonly parentHandles: readonly number[];
    readonly parentRevisions?: readonly number[] | undefined;
    readonly chainSignature: string;
    readonly cacheKey: string | number;
  };
const EMPTY_PROFILES: readonly SubsurfaceProfileEntry[] = Object.freeze([]);
function appendSubsurfaceEntry(
  out: SubsurfaceProfileEntry[] | undefined,
  sub: Omit<SubsurfaceProfileEntry, 'id'> | undefined,
): SubsurfaceProfileEntry[] | undefined {
  if (!sub) return out;
  if (out === undefined) return [{ id: 1, ...sub }];
  if (out.length >= 16) return out;
  for (let i = 0; i < out.length; i++) {
    if ((out[i] as SubsurfaceProfileEntry).key === sub.key) return out;
  }
  out.push({ id: out.length + 1, ...sub });
  return out;
}
export class MaterialChainSnapshotCache {
  constructor(private readonly copyAsset?: CopyBridgeAsset) {}

  private readonly entries = new Map<string | number, CachedMaterialFacts>();
  private readonly keyByHandle = new Map<number, string | number>();
  private readonly subsurfaceHandles = new Set<number>();
  get size(): number {
    return this.entries.size;
  }
  get subsurfaceMaterialCount(): number {
    return this.subsurfaceHandles.size;
  }
  private readRaw(
    reg: MaterialSnapshotReaderLike,
    h: number,
  ): { asset: T.MaterialAsset; rev: number } | undefined {
    const handle = h as T.AssetHandle;
    const copy = this.copyAsset?.(reg, handle);
    if (copy !== undefined) {
      const asset = copy.ok ? (copy.value as T.MaterialAsset) : undefined;
      if (asset?.kind !== 'material') return undefined;
      const revision = reg.revision?.(handle);
      return { asset, rev: revision?.ok ? revision.value : 0 };
    }
    const snap = reg.snapshot(handle);
    if (!snap.ok) return undefined;
    try {
      const r = snap.value.read<T.MaterialAsset>(h);
      if (!r.ok || r.value?.kind !== 'material') return undefined;
      const [rr, vr] = [reg.revision?.(h as T.AssetHandle), snap.value.version?.(h)];
      return { asset: r.value, rev: rr?.ok ? rr.value : vr?.ok ? vr.value : 0 };
    } finally {
      snap.value.dispose();
    }
  }
  readWith(
    reg: MaterialSnapshotReaderLike | undefined,
    handle: T.AssetHandle,
    getCacheKey: () => string | number,
    resolveParent: (reg: MaterialSnapshotReaderLike, p: unknown) => number | undefined,
  ): CachedMaterialFacts | undefined {
    return this.readWithOwner(reg, handle, undefined, getCacheKey, (_o, r, p) =>
      resolveParent(r, p),
    );
  }
  readWithOwner<TOwner>(
    reg: MaterialSnapshotReaderLike | undefined,
    handle: T.AssetHandle,
    owner: TOwner,
    getCacheKey: (owner: TOwner, handle: T.AssetHandle) => string | number,
    resolveParent: (
      owner: TOwner,
      reg: MaterialSnapshotReaderLike,
      p: unknown,
    ) => number | undefined,
  ): CachedMaterialFacts | undefined {
    const h = Number(handle);
    if (!reg || !(h > 0)) return undefined;
    const cacheKey = this.keyByHandle.get(h) ?? getCacheKey(owner, handle);
    const curRev = reg.revision?.(handle);
    const hit = this.entries.get(cacheKey);
    if (hit && curRev?.ok && hit.revision === curRev.value) {
      const parents = hit.parentHandles;
      const pRevs = hit.parentRevisions;
      let valid = true;
      for (let i = 0; i < parents.length; i++) {
        const ph = parents[i] as number;
        const pr = reg.revision?.(ph as T.AssetHandle);
        if (
          !pr?.ok ||
          (pRevs !== undefined
            ? pr.value !== pRevs[i]
            : !hit.chainSignature.includes(`|${ph}:${pr.value}`))
        ) {
          valid = false;
          break;
        }
      }
      if (valid) return hit;
    }
    const leaf = this.readRaw(reg, h);
    if (!leaf) {
      this.evict(h);
      return undefined;
    }
    const chain = [leaf.asset];
    const parentHandles: number[] = [];
    const parentRevisions: number[] = [];
    const sig = [`${h}:${leaf.rev}`];
    const seen = new Set<number>();
    seen.add(h);
    let curP: unknown = (leaf.asset as { readonly parent?: unknown }).parent;
    while (curP !== undefined && chain.length < 8) {
      const ph = resolveParent(owner, reg, curP);
      if (!ph || seen.has(ph)) break;
      seen.add(ph);
      const pn = this.readRaw(reg, ph);
      if (!pn) break;
      chain.push(pn.asset);
      parentHandles.push(ph);
      parentRevisions.push(pn.rev);
      sig.push(`${ph}:${pn.rev}`);
      curP = (pn.asset as { readonly parent?: unknown }).parent;
    }
    const asset = mergeMaterialAssetChain(chain);
    const subsurface = extractMaterialSubsurface(asset);
    const oit = classifyCachedMaterialOit(asset);
    const facts: CachedMaterialFacts = {
      cacheKey,
      handle: h,
      revision: leaf.rev,
      chainSignature: sig.join('|'),
      parentHandles,
      parentRevisions,
      asset,
      subsurface,
      ...oit,
    };
    this.keyByHandle.set(h, cacheKey);
    this.entries.set(cacheKey, facts);
    if (subsurface) this.subsurfaceHandles.add(h);
    else this.subsurfaceHandles.delete(h);
    return facts;
  }
  collectSubsurfaceWith(
    handles: Iterable<number>,
    readOne: (h: T.AssetHandle) => CachedMaterialFacts | undefined,
  ): readonly SubsurfaceProfileEntry[] {
    return this.collectSubsurfaceWithOwner(handles, undefined, (_o, h) => readOne(h));
  }
  collectSubsurfaceWithOwner<TOwner>(
    handles: Iterable<number>,
    owner: TOwner,
    readOne: (owner: TOwner, h: T.AssetHandle) => CachedMaterialFacts | undefined,
  ): readonly SubsurfaceProfileEntry[] {
    let out: SubsurfaceProfileEntry[] | undefined;
    if (Array.isArray(handles)) {
      for (let i = 0; i < handles.length; i++) {
        out = appendSubsurfaceEntry(out, readOne(owner, handles[i] as T.AssetHandle)?.subsurface);
      }
      return out === undefined ? EMPTY_PROFILES : out;
    }
    for (const h of handles) {
      out = appendSubsurfaceEntry(out, readOne(owner, h as T.AssetHandle)?.subsurface);
    }
    return out === undefined ? EMPTY_PROFILES : out;
  }
  retainHandles(handles: Iterable<number>): void {
    if (this.keyByHandle.size === 0) return;
    if (Array.isArray(handles)) {
      if (handles.length === 0) {
        this.clear();
        return;
      }
      if (handles.length <= 16) {
        this.keyByHandle.forEach((_k, h) => {
          if (!handles.includes(h)) this.evict(h);
        });
        return;
      }
    }
    const keep = handles instanceof Set ? handles : new Set<number>(handles);
    if (keep.size === 0) {
      this.clear();
      return;
    }
    this.keyByHandle.forEach((_k, h) => {
      if (!keep.has(h)) this.evict(h);
    });
  }
  evict(h: number): void {
    const k = this.keyByHandle.get(h);
    if (k !== undefined) {
      this.entries.delete(k);
      this.keyByHandle.delete(h);
    }
    this.entries.delete(h);
    this.subsurfaceHandles.delete(h);
  }
  clear(): void {
    this.entries.clear();
    this.keyByHandle.clear();
    this.subsurfaceHandles.clear();
  }
}
export function buildFallbackKernelCamera(
  aspect: number,
  sawDisabled: boolean,
  defClear: readonly [number, number, number, number],
): KernelStandardCameraInput {
  const proj = kernelMat4Perspective(Math.PI / 3, aspect, 0.1, 1000, new Float32Array(16));
  const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]);
  return {
    viewProj: kernelMat4Multiply(proj, view, new Float32Array(16)),
    view,
    proj,
    ...(sawDisabled ? { cullMask: 0 } : {}),
    position: [0, 0, 5],
    clearColor: sawDisabled ? [0, 0, 0, 1] : defClear,
    exposure: 1,
    tonemap: 'filmic',
  };
}
export function buildSelectedViewFromCamera(cam: KernelStandardCameraInput) {
  const vm = cam.view;
  return {
    position: new Float32Array(cam.position),
    right: new Float32Array(
      vm && vm.length >= 16 ? [vm[0] ?? 1, vm[4] ?? 0, vm[8] ?? 0] : [1, 0, 0],
    ),
    up: new Float32Array(vm && vm.length >= 16 ? [vm[1] ?? 0, vm[5] ?? 1, vm[9] ?? 0] : [0, 1, 0]),
    viewProjection: new Float32Array(cam.viewProj),
    cullMask: cam.cullMask ?? 0xffff_ffff,
  };
}
export function buildViewportOrLitCameraInput(params: {
  readonly viewCam: KernelStandardCameraInput;
  readonly visActive: boolean;
  readonly clusterOrVisMode?: boolean | undefined;
  readonly hasTrans: boolean;
  readonly hasTransGlass?: boolean | undefined;
  readonly hasTransBack?: boolean | undefined;
  readonly hasRoughTrans: boolean;
  readonly hasLodTransition?: boolean | undefined;
  readonly unlitOnly: boolean;
  readonly outputColorSpace: 'srgb' | 'display-p3' | undefined;
  readonly outPolicy: Record<string, unknown>;
  readonly barrel?:
    | Record<'strength' | 'centerX' | 'centerY' | 'aspect' | 'radiusSquared', number>
    | undefined;
  readonly surfaceMipBias: number | undefined;
}): KernelStandardCameraInput {
  let cam: KernelStandardCameraInput = params.visActive
    ? {
        ...params.viewCam,
        tonemap: 'none',
        exposure: 1,
        bloom: undefined,
        localExposure: undefined,
        lensEffects: undefined,
        outputGamma: undefined,
        outputEffects: undefined,
        ...(params.clusterOrVisMode === true ? { sampleCount: 1 as const } : {}),
        outputColorSpace: params.outputColorSpace,
      }
    : {
        ...params.viewCam,
        ...(params.hasTrans
          ? {
              hasTransmission: true,
              hasRoughTransmission: params.hasRoughTrans,
              transparentQueueCount: 3,
              transmissionPreEnd: params.hasTransGlass === true ? 1 : 0,
              transmissionBackEnd:
                params.hasTransBack === true ? 2 : params.hasTransGlass === true ? 1 : 0,
            }
          : {}),
        ...(params.hasLodTransition ? { hasLodTransition: true } : {}),
        ...(params.unlitOnly ? { skipAmbientOcclusion: true } : {}),
        outputColorSpace: params.outputColorSpace,
        ...params.outPolicy,
        ...(params.viewCam.lensFlare
          ? {
              lensFlare: {
                ...params.viewCam.lensFlare,
                portable: params.outPolicy.outputContract === 'standard-output-v1',
              },
            }
          : {}),
        outputEffects: {
          ...params.viewCam.outputEffects,
          straightAlphaOutput: true,
        },
      };
  if (params.surfaceMipBias !== undefined && Number.isFinite(params.surfaceMipBias)) {
    cam = { ...cam, surfaceMipBias: params.surfaceMipBias };
  }
  return cam;
}
export * from './lod-tracker.js';
export * from './skin-palette-manager.js';
export type SlabRenderableDesc = Readonly<Record<'entityId' | 'meshHandle', number>> &
  Partial<Record<'parentEntityId' | 'skinSlot' | 'flags', number>> & {
    readonly materialHandles: readonly number[];
  };
export type SlabRenderableEntry = Readonly<
  Record<'entityId' | 'objectId' | 'transformSlot', number>
> &
  Record<'meshHandle' | 'skinSlot' | 'flags', number> & { materialHandles: number[] };
export type SlabBridgeSyncStats = Readonly<
  Record<
    'liveEntities' | 'propagatedTransforms' | 'flushedTransforms' | 'activeFeatureSyncers',
    number
  >
>;
type SlabLiveMaterialSlot = Readonly<Record<'materialHandle' | 'paramCount', number>> & {
  readonly scratch: Float32Array;
  readonly timeOnly: boolean;
  lastRevision: number;
};
const EMPTY_NUM_SET: ReadonlySet<number> = new Set();
export class SlabMaterialReverseIndex {
  constructor(private readonly map: Map<number, Set<number>>) {}
  get materialCount(): number {
    return this.map.size;
  }
  materials(): IterableIterator<number> {
    return this.map.keys();
  }
  usersOfAnySlot(materialKey: number): ReadonlySet<number> {
    return this.map.get(materialKey) ?? EMPTY_NUM_SET;
  }
}
export class SlabRenderableIndex<TWorld = unknown> {
  readonly slabs = new SceneSlabSet();
  readonly features = new EcsFeatureSyncRegistry<TWorld>();
  readonly materialUse: SlabMaterialReverseIndex;
  readonly deformation = new KernelEcsDeformationSync();
  protected readonly entities = new Map<number, SlabRenderableEntry>();
  protected readonly meshToEntities = new Map<number, Set<number>>();
  protected readonly materialToEntities = new Map<number, Set<number>>();
  protected readonly liveMaterialSlots = new Map<number, SlabLiveMaterialSlot>();
  protected nextObjectId = 1;
  protected frameIndex = 0;
  constructor() {
    this.materialUse = new SlabMaterialReverseIndex(this.materialToEntities);
  }
  get entityCount(): number {
    return this.entities.size;
  }
  registerFeature(s: EcsFeatureSyncer<TWorld>): this {
    this.features.register(s);
    return this;
  }
  protected indexAsset(map: Map<number, Set<number>>, h: number, eId: number): void {
    let s = map.get(h);
    if (!s) {
      s = new Set();
      map.set(h, s);
    }
    s.add(eId);
  }
  protected unindexAsset(map: Map<number, Set<number>>, h: number, eId: number): void {
    const s = map.get(h);
    if (!s) return;
    s.delete(eId);
    if (!s.size) map.delete(h);
  }
  protected indexKernelAssets(eId: number, meshKey: number, matKeys: readonly number[]): void {
    const prev = this.entities.get(eId);
    if (prev) {
      if (prev.meshHandle !== meshKey) {
        this.unindexAsset(this.meshToEntities, prev.meshHandle, eId);
        prev.meshHandle = meshKey;
        this.indexAsset(this.meshToEntities, meshKey, eId);
      }
      const prevMats = prev.materialHandles;
      let matsSame = prevMats.length === matKeys.length;
      if (matsSame) {
        for (let i = 0; i < prevMats.length; i++) {
          if (prevMats[i] !== matKeys[i]) {
            matsSame = false;
            break;
          }
        }
      }
      if (matsSame) return;
      for (let i = 0; i < prevMats.length; i++) {
        this.unindexAsset(this.materialToEntities, prevMats[i] as number, eId);
      }
      const copy = new Array<number>(matKeys.length);
      for (let i = 0; i < matKeys.length; i++) {
        const m = matKeys[i] as number;
        copy[i] = m;
        if (m > 0) this.indexAsset(this.materialToEntities, m, eId);
      }
      prev.materialHandles = copy;
      return;
    }
    const copy = new Array<number>(matKeys.length);
    for (let i = 0; i < matKeys.length; i++) {
      const m = matKeys[i] as number;
      copy[i] = m;
      if (m > 0) this.indexAsset(this.materialToEntities, m, eId);
    }
    this.entities.set(eId, {
      entityId: eId,
      objectId: 0,
      transformSlot: 0,
      meshHandle: meshKey,
      materialHandles: copy,
      skinSlot: 0,
      flags: 1,
    });
    this.indexAsset(this.meshToEntities, meshKey, eId);
  }
  upsertEntity(desc: SlabRenderableDesc): SlabRenderableEntry {
    const ex = this.entities.get(desc.entityId);
    const pSlot =
      desc.parentEntityId !== undefined
        ? (this.entities.get(desc.parentEntityId)?.transformSlot ?? INVALID_SLAB_SLOT)
        : INVALID_SLAB_SLOT;
    if (!ex) {
      const [objectId, transformSlot] = [
        this.nextObjectId++,
        this.slabs.allocTransformSlot(this.nextObjectId - 1, pSlot),
      ];
      const entry: SlabRenderableEntry = {
        entityId: desc.entityId,
        objectId,
        transformSlot,
        meshHandle: desc.meshHandle,
        materialHandles: [...desc.materialHandles],
        skinSlot: desc.skinSlot ?? 0,
        flags: desc.flags ?? 1,
      };
      this.entities.set(desc.entityId, entry);
      this.indexAsset(this.meshToEntities, entry.meshHandle, entry.entityId);
      for (const m of entry.materialHandles)
        this.indexAsset(this.materialToEntities, m, entry.entityId);
      return entry;
    }
    if (ex.meshHandle !== desc.meshHandle) {
      this.unindexAsset(this.meshToEntities, ex.meshHandle, desc.entityId);
      ex.meshHandle = desc.meshHandle;
      this.indexAsset(this.meshToEntities, ex.meshHandle, desc.entityId);
    }
    if (
      ex.materialHandles.length !== desc.materialHandles.length ||
      desc.materialHandles.some((m, i) => ex.materialHandles[i] !== m)
    ) {
      for (const m of ex.materialHandles)
        this.unindexAsset(this.materialToEntities, m, desc.entityId);
      ex.materialHandles = [...desc.materialHandles];
      for (const m of ex.materialHandles)
        this.indexAsset(this.materialToEntities, m, desc.entityId);
    }
    ex.skinSlot = desc.skinSlot ?? ex.skinSlot;
    ex.flags = desc.flags ?? ex.flags;
    this.slabs.setParent(ex.transformSlot, pSlot);
    return ex;
  }
  removeEntity(entityId: number): boolean {
    const ex = this.entities.get(entityId);
    if (!ex) return false;
    this.unindexAsset(this.meshToEntities, ex.meshHandle, entityId);
    for (const m of ex.materialHandles) this.unindexAsset(this.materialToEntities, m, entityId);
    this.slabs.freeTransformSlot(ex.transformSlot);
    this.entities.delete(entityId);
    return true;
  }
  setLocalTrs(
    eId: number,
    px: number,
    py: number,
    pz: number,
    rx = 0,
    ry = 0,
    rz = 0,
    rw = 1,
    sx = 1,
    sy = 1,
    sz = 1,
  ): boolean {
    const ex = this.entities.get(eId);
    if (!ex) return false;
    this.slabs.setLocalTrs(ex.transformSlot, px, py, pz, rx, ry, rz, rw, sx, sy, sz);
    return true;
  }
  collectEntitiesUsingMesh(h: number, out: Set<number>): number {
    const s = this.meshToEntities.get(h);
    if (!s) return 0;
    for (const e of s) out.add(e);
    return s.size;
  }
  collectEntitiesUsingMaterial(h: number, out: Set<number>): number {
    const s = this.materialToEntities.get(h);
    if (!s) return 0;
    for (const e of s) out.add(e);
    return s.size;
  }
  registerLiveMaterial(materialHandle: number, paramCount: number, timeOnly = false): void {
    this.liveMaterialSlots.set(materialHandle, {
      materialHandle,
      paramCount,
      scratch: new Float32Array(paramCount),
      timeOnly,
      lastRevision: -1,
    });
  }
  syncLiveMaterials(
    readRev: (h: number) => number,
    pack: (h: number, dst: Float32Array) => boolean,
    upload: (h: number, d: Float32Array) => void,
  ): number {
    let n = 0;
    for (const s of this.liveMaterialSlots.values()) {
      if (s.timeOnly) continue;
      const rev = readRev(s.materialHandle);
      if (rev === s.lastRevision) continue;
      if (pack(s.materialHandle, s.scratch)) {
        upload(s.materialHandle, s.scratch);
        n += 1;
      }
      s.lastRevision = rev;
    }
    return n;
  }
  syncFrame(
    world: TWorld,
    flushTarget: SlabTransformFlushTarget,
    elapsedSeconds: number,
    deltaSeconds: number,
  ): SlabBridgeSyncStats {
    this.frameIndex += 1;
    const [propagatedTransforms, flushedTransforms] = [
      this.slabs.propagateHierarchy(),
      this.slabs.flushDirtyGlobals(flushTarget),
    ];
    const activeFeatureSyncers = this.features.syncFrame({
      world,
      frameIndex: this.frameIndex,
      elapsedSeconds,
      deltaSeconds,
    });
    return {
      liveEntities: this.entities.size,
      propagatedTransforms,
      flushedTransforms,
      activeFeatureSyncers,
    };
  }
  protected disposeSlabIndex(freeAll: boolean): void {
    this.features.dispose();
    for (const e of this.entities.values()) {
      if (e.transformSlot > 0 || freeAll) {
        try {
          this.slabs.freeTransformSlot(e.transformSlot);
        } catch {}
      }
    }
    this.entities.clear();
    this.meshToEntities.clear();
    this.materialToEntities.clear();
    this.liveMaterialSlots.clear();
  }
}
export type KernelRenderWorldBaseOptions = Readonly<Record<'width' | 'height', number>> & {
  readonly readbackTicketId?: number | undefined;
  readonly hdrReadbackTicketId?: number | undefined;
  readonly ldrReadbackTicketId?: number | undefined;
  readonly visibleSurfaceReadbackTicketId?: number | undefined;
  readonly outputColorLayer?: number | undefined;
  readonly deviceGeneration?: number | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly frameId?: number | undefined;
  readonly maxLocalLights?: number | undefined;
  readonly surfaceMipBias?: number | undefined;
  readonly renderScale?: number | undefined;
  readonly fixedSceneScale?: boolean | undefined;
  readonly compositeOnly?: boolean | undefined;
  readonly skipTemporal?: boolean | undefined;
  readonly visibleSurface?: boolean | undefined;
  readonly forwardPrepass?: KernelStandardFrameInput['forwardPrepass'];
  readonly directOutput?: boolean | undefined;
  readonly defaultAntialias?: number | undefined;
  readonly mrtGBuffer?: boolean | undefined;
  readonly compactGbuffer?: boolean | undefined;
  readonly compactGbufferChannels?: boolean | undefined;
  readonly clusterLod?:
    | boolean
    | import('@forgeax/engine-shader/kernel-srp').ClusterLodFrameOptions
    | undefined;
  readonly geometryRoutingReadbackTicketId?: number | undefined;
  readonly geometryRoutingDebug?: boolean | undefined;
  readonly clusterLodDebug?: boolean | undefined;
  readonly virtualShadowMap?:
    | boolean
    | import('@forgeax/engine-shader/kernel-srp').VirtualShadowMapOptions
    | undefined;
  readonly visibilityBuffer?: boolean | undefined;
  readonly visibilityBufferShadeMode?: 'surface' | 'fixed-value' | undefined;
  readonly visibilityForceManualIndexRaster?: boolean | undefined;
  readonly visibilityHitReadbackTicketId?: number | undefined;
  readonly visibilityMaskReadbackTicketId?: number | undefined;
  readonly visibilityGbufferReadbackTickets?: readonly [number, number, number, number] | undefined;
  readonly projectedDirectionalShadow?: boolean | undefined;
  readonly hwrtDirectionalShadow?: boolean | undefined;
  readonly contactShadows?: boolean | undefined;
  readonly ibl?: boolean | undefined;
  readonly portableOutputContract?: boolean | undefined;
  readonly outputDither?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly deferredAo?: Record<string, unknown> | undefined;
  readonly forwardScreenShadow?: Record<string, unknown> | undefined;
  readonly snapshotCopies?: KernelStandardFrameInput['snapshotCopies'] | undefined;
  readonly extraReadbacks?: KernelStandardFrameInput['extraReadbacks'] | undefined;
  readonly lightFunctionCameraPositions?:
    | readonly (readonly [number, number, number])[]
    | undefined;
  readonly forwardInlineSsr?:
    | (Readonly<Record<'maxDistance' | 'thickness' | 'maxRoughness', number>> & {
        readonly enabled: boolean;
        readonly historyVersion?: number | undefined;
      })
    | undefined;
  readonly forwardFullDepthSsao?: KernelStandardFrameInput['forwardFullDepthSsao'] | undefined;
  readonly deferredSsr?:
    | {
        readonly enabled: boolean;
        readonly maxDistance?: number | undefined;
        readonly thickness?: number | undefined;
        readonly maxRoughness?: number | undefined;
        readonly resolutionScale?: number | undefined;
      }
    | undefined;
  readonly outputContract?: 'standard-output-v1' | 'standard-output-v2' | undefined;
  readonly skybox?: KernelStandardFrameInput['skybox'] | undefined;
  readonly outputTextureId?: KernelStandardFrameInput['outputTextureId'] | undefined;
  readonly outputDepthTextureId?: KernelStandardFrameInput['outputDepthTextureId'] | undefined;
  readonly outputTextureFormats?: readonly GPUTextureFormat[] | undefined;
  readonly userData?: unknown;
  readonly viewIdentity?: string | undefined;
  readonly renderPath?: 'auto' | 'forward' | 'deferred' | undefined;
  readonly clusterGrid?: KernelStandardFrameInput['clusterGrid'] | undefined;
  readonly subsurfaceQuality?: 'low' | 'high' | undefined;
  readonly sceneHdrFormat?: 'rgba16float' | 'rg11b10ufloat' | undefined;
  readonly geometryLane?: 'automatic' | 'direct' | undefined;
  readonly gbufferNormalMode?: 'view' | 'world' | 'view-packed' | undefined;
  readonly extraLights?: readonly KernelStandardLightInput[] | undefined;
  readonly outputColorSpace?: 'srgb' | 'display-p3' | undefined;
};
const warnedInvalidBloomValues = new Set<number>();

function applyBloomPostField(
  out: Record<string, unknown>,
  post: boolean,
  cam: {
    readonly bloom: number;
    readonly bloomThreshold: number;
    readonly bloomIntensity: number;
    readonly bloomRadius: number;
    readonly bloomSmoothWidth?: number | undefined;
    readonly bloomQuality?: unknown;
    readonly bloomGaussianTier?: 0 | 1 | 2 | 3 | undefined;
  },
  bloomEnabledCode: number,
): void {
  if (!post) return;
  if (cam.bloom !== bloomEnabledCode) {
    if (cam.bloom !== 0 && Number.isFinite(cam.bloom) && warnedInvalidBloomValues.size < 8) {
      if (!warnedInvalidBloomValues.has(cam.bloom)) {
        warnedInvalidBloomValues.add(cam.bloom);
        console.warn(
          `[Camera] bloom expects BLOOM_DISABLED (0) or BLOOM_ENABLED (1), got ${cam.bloom}; Bloom stays disabled. Pass bloom: BLOOM_ENABLED with bloomIntensity for strength.`,
        );
      }
    }
    return;
  }
  if (Number.isFinite(cam.bloomIntensity) && cam.bloomIntensity <= 0) return;
  out.bloom = {
    enabled: true as const,
    threshold: cam.bloomThreshold,
    intensity: cam.bloomIntensity,
    radius: cam.bloomRadius,
    ...(fin(cam.bloomSmoothWidth) !== undefined ? { smoothWidth: cam.bloomSmoothWidth } : {}),
    ...(cam.bloomQuality !== undefined ? { quality: cam.bloomQuality } : {}),
    ...(cam.bloomGaussianTier !== undefined ? { gaussianTier: cam.bloomGaussianTier } : {}),
  };
}
export function buildCameraBasePostInput(
  cam: {
    readonly near: number;
    readonly far: number;
    readonly fov?: number | undefined;
    readonly isOrtho?: boolean | undefined;
    readonly exposure: number;
    readonly bloom: number;
    readonly bloomThreshold: number;
    readonly bloomIntensity: number;
    readonly bloomRadius: number;
    readonly exposureMode: number;
    readonly compensationEv: number;
    readonly temperature: number;
    readonly tint: number;
    readonly rangeEv?: ArrayLike<number> | undefined;
    readonly rates?: ArrayLike<number> | undefined;
    readonly bloomSmoothWidth?: number | undefined;
    readonly bloomQuality?: unknown;
    readonly bloomGaussianTier?: 0 | 1 | 2 | 3 | undefined;
    readonly postProcessing?: boolean | undefined;
    readonly colorLut?: unknown;
    readonly colorLutStrength?: unknown;
  },
  mb:
    | {
        readonly shutterAngle: number;
        readonly maxRadiusPixels: number;
        readonly sampleCount: number;
        readonly targetFps: number;
      }
    | undefined,
  dof: Parameters<typeof buildDofKernelInput>[0] | undefined,
  w: number,
  h: number,
  bloomEnabledCode: number,
  autoCode: number,
): Record<string, unknown> {
  const [post, out] = [cam.postProcessing !== false, {} as Record<string, unknown>];
  applyBloomPostField(out, post, cam, bloomEnabledCode);
  if (cam.exposureMode === autoCode) {
    out.autoExposure = {
      mode: 'auto',
      fallback: cam.exposure > 0 ? cam.exposure : 1,
      compensationEv:
        fin(cam.compensationEv, AUTO_EXPOSURE_DEFAULT_BIAS_EV) ?? AUTO_EXPOSURE_DEFAULT_BIAS_EV,
      rangeEv: [cam.rangeEv?.[0] ?? -8, cam.rangeEv?.[1] ?? 8],
      rates: [cam.rates?.[0] ?? 3, cam.rates?.[1] ?? 1],
    };
  }
  if (post && mb && mb.shutterAngle > 0 && mb.maxRadiusPixels > 0) {
    out.motionBlur = {
      shutterAngle: mb.shutterAngle,
      maxRadiusPixels: mb.maxRadiusPixels,
      sampleCount: mb.sampleCount,
      targetFps: mb.targetFps,
      deltaSeconds: 1 / 60,
    };
  }
  if (post && dof && !cam.isOrtho) {
    const builtDof = buildDofKernelInput(dof, cam.near, cam.far, w, h, cam.fov);
    if (builtDof) out.depthOfField = builtDof;
  }
  applyWhiteBalancePostField(out, cam);
  applyColorLutPostField(out, post, cam);
  return out;
}
function applyWhiteBalancePostField(
  out: Record<string, unknown>,
  cam: { readonly temperature: number; readonly tint: number },
): void {
  const temp = Number.isFinite(cam.temperature) ? cam.temperature : 6504;
  const tint = Number.isFinite(cam.tint) ? cam.tint : 0;
  if (temp !== 6504 || tint !== 0) {
    out.outputEffects = { temperature: temp, tint };
  }
}
function applyColorLutPostField(
  out: Record<string, unknown>,
  post: boolean,
  cam: { readonly colorLut?: unknown; readonly colorLutStrength?: unknown },
): void {
  if (!post) return;
  const rawLut = typeof cam.colorLut === 'number' ? cam.colorLut : 0;
  const rawStr = fin(cam.colorLutStrength, 1) ?? 1;
  if (rawLut > 0 && rawStr > 0) {
    out.colorLutHandle = rawLut;
    out.colorLutStrength = rawStr;
  }
}
export interface WaterSubsystemsStatus {
  readonly waterAdvancedActive: boolean;
  readonly waterUnderwaterActive: boolean;
  readonly waterUnderwaterPostActive: boolean;
  readonly waterLevel: number;
  readonly waterBodies: number;
  readonly waterBodiesDropped: number;
}
export function buildKernelSubsystemsStatus<TCloud extends { readonly active: boolean }>(
  water: number | WaterSubsystemsStatus,
  cloud: TCloud,
  oitState: OitSubsurfaceSyncState,
  autowireFlags?: {
    readonly pcssActive?: boolean;
    readonly lightShaftsActive?: boolean;
    readonly msaaSampleCount?: 1 | 4;
  },
) {
  const ws: WaterSubsystemsStatus =
    typeof water === 'number'
      ? {
          waterAdvancedActive: water > 0,
          waterUnderwaterActive: false,
          waterUnderwaterPostActive: false,
          waterLevel: 0,
          waterBodies: water,
          waterBodiesDropped: 0,
        }
      : water;
  return {
    ...ws,
    volumetricCloudActive: cloud.active,
    volumetricCloud: cloud,
    ...oitState,
    oitTriangleCount: 0,
    stereoActive: false,
    stereoLayout: 0 as 0 | 1 | 2,
    pcssActive: autowireFlags?.pcssActive === true,
    lightShaftsActive: autowireFlags?.lightShaftsActive === true,
    msaaSampleCount: (autowireFlags?.msaaSampleCount ?? 1) as 1 | 4,
  };
}
function deindexStripVertices(
  vertices: Float32Array,
  stride: number,
  indices: Uint16Array | Uint32Array,
): Float32Array {
  const vCount = Math.floor(vertices.length / stride);
  const out = new Float32Array(indices.length * stride);
  for (let i = 0; i < indices.length; i++) {
    const srcIdx = Math.min(Math.max(0, indices[i] ?? 0), Math.max(0, vCount - 1));
    const srcOff = srcIdx * stride;
    const dstOff = i * stride;
    for (let k = 0; k < stride; k++) out[dstOff + k] = vertices[srcOff + k] ?? 0;
  }
  return out;
}
function resolveAssetBridgeFirstTopology(
  asset: T.MeshAsset,
): 'triangle-list' | 'line-list' | 'line-strip' | 'point-list' | 'triangle-strip' | undefined {
  const t = asset.submeshes?.[0]?.topology;
  return t === 'triangle-list' ||
    t === 'line-list' ||
    t === 'line-strip' ||
    t === 'point-list' ||
    t === 'triangle-strip'
    ? t
    : undefined;
}
function buildAssetBridgeSubmeshMetas(
  asset: T.MeshAsset,
  b: { readonly vertices: Float32Array; readonly skinned: boolean; readonly vertexCount?: number },
) {
  const indexed = Boolean(asset.indices && asset.indices.length > 0);
  if (asset.submeshes?.length) {
    return asset.submeshes.map((s, i) => ({
      firstIndex: s.indexOffset,
      indexCount: s.indexCount,
      ...(s.materialSlot === undefined ? {} : { materialSlotIndex: s.materialSlot }),
      indexed,
      firstElement: s.indexOffset,
      elementCount: indexed ? s.indexCount : s.vertexCount,
      materialSlot: s.materialSlot ?? i,
    }));
  }
  const stride = b.skinned ? 14 : 12;
  const elementCount = indexed
    ? (asset.indices?.length ?? 0)
    : (b.vertexCount ?? Math.floor((b.vertices.length ?? 0) / stride));
  return [
    {
      firstIndex: 0,
      indexCount: elementCount,
      indexed,
      firstElement: 0,
      elementCount,
      materialSlot: 0,
    },
  ];
}
function extractDefaultMaterialSlots(
  asset: T.MeshAsset,
): (T.AssetHandle | undefined)[] | undefined {
  if (!asset.materialSlots?.length) return undefined;
  return asset.materialSlots.map((sl) =>
    typeof sl.defaultMaterial === 'number' ? (sl.defaultMaterial as T.AssetHandle) : undefined,
  );
}
function buildAssetBridgeSplitStreamFields(
  allowSplit: boolean,
  b: {
    readonly splitVertexData?: Float32Array;
    readonly vertexStreams?: readonly import('../contract.js').KernelMeshVertexStreamDesc[];
    readonly packedFiveStreams?: { readonly vertexLayoutId: number; readonly bufferUsage: number };
  },
): {
  readonly splitVertexData?: Float32Array;
  readonly vertexStreams?: readonly import('../contract.js').KernelMeshVertexStreamDesc[];
  readonly vertexLayoutId?: number;
  readonly vertexBufferUsage?: number;
} {
  if (!allowSplit || !b.splitVertexData || !b.vertexStreams) return {};
  return {
    splitVertexData: b.splitVertexData,
    vertexStreams: b.vertexStreams,
    ...(b.packedFiveStreams
      ? {
          vertexLayoutId: b.packedFiveStreams.vertexLayoutId,
          vertexBufferUsage: b.packedFiveStreams.bufferUsage,
        }
      : {}),
  };
}
function assembleAssetBridgeKernelMeshInput(
  key: KernelResourceKey,
  asset: T.MeshAsset,
  vertices: Float32Array,
  indices: Uint16Array | Uint32Array | undefined,
  firstTopo: GPUPrimitiveTopology | undefined,
  submeshes:
    | ReturnType<typeof buildKernelSubmeshes>
    | { firstVertex: number; vertexCount: number }[]
    | undefined,
  skinned: boolean,
  a: Float32Array,
  split: ReturnType<typeof buildAssetBridgeSplitStreamFields> & {
    readonly uniformUvTail?: ReturnType<typeof interleavedUvTail>;
    readonly vertexStrideFloats?: number | undefined;
    readonly singleJointMax?: number | undefined;
  },
  vertexCount?: number,
) {
  return {
    key,
    // Recovery retains this input. Keep the compact prefix and extra UVs in one allocation.
    vertices:
      split.vertexStrideFloats !== undefined && split.uniformUvTail
        ? split.uniformUvTail.data.subarray(0, vertices.length)
        : vertices,
    ...(vertexCount !== undefined ? { vertexCount } : {}),
    ...(indices ? { indices } : {}),
    ...(firstTopo ? { topology: firstTopo } : {}),
    ...(submeshes ? { submeshes } : {}),
    ...(asset.cardLayout ? { cardLayout: asset.cardLayout } : {}),
    skinned,
    boundsMin: [a[0] ?? -0.5, a[1] ?? -0.5, a[2] ?? -0.5] as [number, number, number],
    boundsMax: [a[3] ?? 0.5, a[4] ?? 0.5, a[5] ?? 0.5] as [number, number, number],
    ...split,
  };
}
function resolveAssetBridgeUniformSingleWeight(
  asset: T.MeshAsset,
  b: {
    readonly vertices: Float32Array;
    readonly skinned: boolean;
    readonly singleJointMax?: number | undefined;
  },
  uniformFallback: boolean,
  isIndexedStrip: boolean,
): Float32Array | undefined {
  if (
    !uniformFallback ||
    isIndexedStrip ||
    !b.skinned ||
    asset.morphTargets?.length ||
    asset.clusterLodRootPack ||
    asset.cardLayout ||
    asset.submeshes?.some((sub) => sub.topology !== undefined && sub.topology !== 'triangle-list')
  ) {
    return undefined;
  }
  return packUniformSingleWeight(b.vertices, b.singleJointMax);
}
function resolveAssetBridgeMeshAabb(
  asset: T.MeshAsset,
  b: {
    readonly vertices: Float32Array;
    readonly vertexCount?: number;
    readonly splitVertexData?: Float32Array;
  },
  stride: number,
): Float32Array {
  if (b.vertexCount !== undefined && b.vertices.length === 0 && b.splitVertexData !== undefined) {
    return computeMeshLocalAabb(asset, b.splitVertexData.subarray(0, b.vertexCount * 3), 3);
  }
  return computeMeshLocalAabb(asset, b.vertices, stride);
}
export function buildAssetBridgeMeshInput(
  key: KernelResourceKey,
  asset: T.MeshAsset,
  b: {
    readonly vertices: Float32Array;
    readonly vertexCount?: number;
    readonly skinned: boolean;
    readonly singleJointMax?: number | undefined;
    readonly splitVertexData?: Float32Array;
    readonly vertexStreams?: readonly import('../contract.js').KernelMeshVertexStreamDesc[];
    readonly packedFiveStreams?: { readonly vertexLayoutId: number; readonly bufferUsage: number };
  },
  supportsSplit: boolean,
  uniformFallback = false,
) {
  const stride = b.skinned ? 20 : 12;
  const firstTopo = resolveAssetBridgeFirstTopology(asset);
  const rawIndices = asset.indices?.length ? asset.indices : undefined;
  const isIndexedStrip =
    rawIndices !== undefined && (firstTopo === 'line-strip' || firstTopo === 'triangle-strip');
  const packed = resolveAssetBridgeUniformSingleWeight(asset, b, uniformFallback, isIndexedStrip);
  const indices = isIndexedStrip ? undefined : rawIndices;
  const submeshes = isIndexedStrip
    ? asset.submeshes?.map((s) => ({ firstVertex: s.indexOffset, vertexCount: s.indexCount }))
    : buildKernelSubmeshes(asset);
  const vertices =
    packed ?? (isIndexedStrip ? deindexStripVertices(b.vertices, stride, rawIndices) : b.vertices);
  const a = resolveAssetBridgeMeshAabb(asset, b, stride);
  const split =
    uniformFallback && !isIndexedStrip
      ? {
          uniformUvTail: interleavedUvTail(vertices, b),
          singleJointMax: b.singleJointMax,
          vertexStrideFloats: packed ? SINGLE_WEIGHT_VERTEX_BYTES / 4 : undefined,
        }
      : buildAssetBridgeSplitStreamFields(!isIndexedStrip && supportsSplit, b);
  return {
    aabb: a,
    subMetas: buildAssetBridgeSubmeshMetas(asset, b),
    defMats: extractDefaultMaterialSlots(asset),
    meshInput: assembleAssetBridgeKernelMeshInput(
      key,
      asset,
      vertices,
      indices,
      firstTopo,
      submeshes,
      b.skinned,
      a,
      split,
      !isIndexedStrip && b.vertexCount !== undefined ? b.vertexCount : undefined,
    ),
  };
}
export function buildSamplerDescFromAsset(sp: T.SamplerAsset) {
  return {
    ...(sp.addressModeU ? { addressModeU: sp.addressModeU } : {}),
    ...(sp.addressModeV ? { addressModeV: sp.addressModeV } : {}),
    ...(sp.magFilter ? { magFilter: sp.magFilter } : {}),
    ...(sp.minFilter ? { minFilter: sp.minFilter } : {}),
    ...(sp.mipmapFilter ? { mipmapFilter: sp.mipmapFilter } : {}),
  };
}
export function buildCameraClipPlanesInput(
  clip:
    | {
        readonly planes: readonly (readonly [number, number, number, number])[];
        readonly intersection?: boolean;
        readonly caps?: boolean;
        readonly clipShadows?: boolean;
      }
    | undefined,
) {
  return !clip?.planes.length
    ? {}
    : {
        ...(clip.planes[0] ? { clippingPlane: clip.planes[0] } : {}),
        ...(clip.planes[1] ? { clippingPlane1: clip.planes[1] } : {}),
        clippingPlanes: clip.planes,
        ...(clip.intersection ? { clipIntersection: true } : {}),
        ...(clip.caps ? { clipCaps: true } : {}),
        ...(clip.clipShadows === false ? { clipShadows: false } : {}),
      };
}
export type KernelObjectTint = readonly [number, number, number, number];
const MIN_TINT_ALPHA = 1 / 1024;
export function kernelObjectTint(
  tint: ArrayLike<number> | undefined,
): KernelObjectTint | undefined {
  if (tint === undefined || tint.length < 4) return undefined;
  const r = tint[0] as number;
  const g = tint[1] as number;
  const b = tint[2] as number;
  const a = tint[3] as number;
  if (r === 1 && g === 1 && b === 1 && a === 1) return undefined;
  return [r > 0 ? r : 0, g > 0 ? g : 0, b > 0 ? b : 0, a > MIN_TINT_ALPHA ? a : MIN_TINT_ALPHA];
}
export interface CachedSkeletonEntry {
  readonly revision: number;
  readonly jointCount?: number | undefined;
  readonly inverseBindMatrices: Float32Array;
  readonly shadowCapsules?: T.SkeletonAsset['shadowCapsules'] | undefined;
}
export function readCachedSkeletonAsset(
  cache: Map<number, CachedSkeletonEntry>,
  reg:
    | {
        revision?(h: T.AssetHandle): { readonly ok: boolean; readonly value?: number };
        snapshot?(h: T.AssetHandle): {
          readonly ok: boolean;
          readonly value?: {
            read<V>(id: number): { readonly ok: boolean; readonly value?: V };
            dispose(): void;
          };
        };
      }
    | undefined,
  skH: T.AssetHandle,
  skeletonId: number,
  skRev: number,
): CachedSkeletonEntry | undefined {
  const hit = cache.get(skeletonId);
  if (hit && hit.revision === skRev) return hit;
  const sn = reg?.snapshot?.(skH);
  if (!sn?.ok || !sn.value) return hit;
  try {
    const r = sn.value.read<T.SkeletonAsset>(skeletonId);
    if (
      !r.ok ||
      r.value?.kind !== 'skeleton' ||
      r.value.jointCount <= 0 ||
      r.value.inverseBindMatrices.length < r.value.jointCount * 16
    )
      return undefined;
    const next: CachedSkeletonEntry = {
      revision: skRev,
      jointCount: r.value.jointCount,
      inverseBindMatrices: r.value.inverseBindMatrices,
      shadowCapsules: r.value.shadowCapsules,
    };
    cache.set(skeletonId, next);
    return next;
  } finally {
    sn.value.dispose();
  }
}
export function resolveExtractSubmeshMaterialKeys(
  worldAssets:
    | { read?(h: unknown): { readonly ok: boolean; readonly value?: unknown } }
    | undefined,
  meshHandle: unknown,
  rawMaterials: ArrayLike<unknown>,
): readonly KernelResourceKey[] {
  const mr = worldAssets?.read?.(meshHandle);
  const mesh = mr?.ok
    ? (mr.value as { readonly submeshes?: readonly unknown[] } | undefined)
    : undefined;
  const subCount = mesh?.submeshes?.length ? mesh.submeshes.length : rawMaterials.length;
  if (subCount <= 0) return [];
  if (rawMaterials.length === 0) return Array.from({ length: subCount }, () => '__default__');
  return Array.from({ length: subCount }, (_, s) => {
    const mk = Number(rawMaterials[s] ?? rawMaterials[0] ?? 0);
    return mk > 0 ? mk : 0;
  });
}
export function resolveObjectLightingChannels(channels: number | undefined): number {
  return channels === undefined ? 0xffff_ffff : channels >>> 0;
}
export function buildInstanceRowWorlds(
  baseWorld: Float32Array,
  transforms: Float32Array | undefined,
  count: number,
): Float32Array[] {
  if (!transforms) return Array.from({ length: count }, () => baseWorld);
  return Array.from({ length: count }, (_, c) => {
    const out = new Float32Array(16);
    kernelMat4Multiply(baseWorld, transforms.subarray(c * 16, c * 16 + 16), out);
    return out;
  });
}

export {
  fillUe59InstanceRandoms,
  resolveUe59InstanceSeed,
  type SpatialInstanceChunk,
  SpatialInstancePartitioner,
  type SpatialInstancePayloadInput,
  type SpatialInstancePlan,
} from './instance-partitioner.js';
export { entityNumFromRowId, instancedRowEntityId, isPrimaryEntityRowId, KernelRowIdAllocator };
export interface ShadowDeviceContextLike {
  readonly backend?: string | undefined;
  readonly capability?: string | undefined;
}
export interface ShadowProjectionProgramLike {
  readonly specializationKey?: string | undefined;
  readonly address?: string | undefined;
  readonly context?:
    | { readonly backend?: string | undefined; readonly capability?: string | undefined }
    | undefined;
}
export interface ShadowMaterialArtifactLike {
  readonly source?: string | undefined;
  readonly program?: { readonly source?: string | undefined } | undefined;
  readonly bytes?: Uint8Array | undefined;
  readonly metadata?:
    | {
        readonly templateIdentity?: string | undefined;
        readonly module?: string | undefined;
        readonly backend?: string | undefined;
        readonly capability?: string | undefined;
      }
    | undefined;
}
export interface ShadowRegistryReaderLike {
  getMaterialProjection?(key: number):
    | {
        readonly ok?: boolean;
        readonly value?: {
          readonly specializationKey?: string;
          readonly passes?: readonly {
            readonly name?: string;
            readonly module?: string;
            readonly vertexEntry?: string;
            readonly programs?: readonly ShadowProjectionProgramLike[];
          }[];
        };
        readonly specializationKey?: string;
        readonly passes?: readonly {
          readonly name?: string;
          readonly module?: string;
          readonly vertexEntry?: string;
          readonly programs?: readonly ShadowProjectionProgramLike[];
        }[];
      }
    | undefined;
  getMaterialProjectionForPayload?(asset: unknown):
    | {
        readonly specializationKey?: string;
        readonly passes?: readonly {
          readonly name?: string;
          readonly module?: string;
          readonly vertexEntry?: string;
          readonly programs?: readonly ShadowProjectionProgramLike[];
        }[];
      }
    | undefined;
  getMaterialArtifact?(key: string): ShadowMaterialArtifactLike | undefined;
  shaderRegistry?: {
    findMaterialArtifact?: (
      id: string,
      mode?: string,
    ) => { readonly ok?: boolean; readonly value?: ShadowMaterialArtifactLike } | undefined;
    materialArtifact?: (id: string) => ShadowMaterialArtifactLike | undefined;
    materialShaderIdentifiers?: () => Iterable<string> | undefined;
  };
}
export interface ResolvedShadowCasterArtifact {
  readonly key: string;
  readonly source: string;
  readonly vertexEntry: string;
}
function readShadowArt(
  reg: ShadowRegistryReaderLike,
  id: string,
): ShadowMaterialArtifactLike | undefined {
  const direct = reg.getMaterialArtifact?.(id);
  if (direct !== undefined) return direct;
  const found = reg.shaderRegistry?.findMaterialArtifact?.(id, 'optional');
  if (found?.ok === true && found.value !== undefined) return found.value;
  return reg.shaderRegistry?.materialArtifact?.(id);
}
function readShadowSrc(art: ShadowMaterialArtifactLike | undefined): string | undefined {
  if (!art) return undefined;
  if (typeof art.source === 'string' && art.source.length > 0) return art.source;
  if (typeof art.program?.source === 'string' && art.program.source.length > 0)
    return art.program.source;
  return art.bytes instanceof Uint8Array && art.bytes.byteLength > 0
    ? new TextDecoder().decode(art.bytes)
    : undefined;
}
function shadowCompilesOn(ctx: ShadowDeviceContextLike, dev: ShadowDeviceContextLike): boolean {
  if (dev.capability === 'uniform-fallback')
    return ctx.backend === dev.backend && ctx.capability === 'uniform-fallback';
  return ctx.backend !== 'webgl2';
}
function cookedShadowArt(
  reg: ShadowRegistryReaderLike,
  id: string,
  entry: string | undefined,
): ResolvedShadowCasterArtifact | undefined {
  const source = readShadowSrc(readShadowArt(reg, id));
  if (!source) return undefined;
  const vertexEntry =
    typeof entry === 'string' && entry.length > 0
      ? entry
      : (/@vertex\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(source)?.[1] ?? 'vs_main');
  return { key: id, source, vertexEntry };
}
function pickShadowProgram(
  progs: readonly ShadowProjectionProgramLike[] | undefined,
  dev: ShadowDeviceContextLike,
): string | undefined {
  const fit = progs?.filter(
    (p) => typeof p.specializationKey === 'string' && shadowCompilesOn(p.context ?? {}, dev),
  );
  if (!fit || fit.length === 0) return undefined;
  const dir = (p: ShadowProjectionProgramLike) => p.address === undefined || p.address === 'direct';
  return (fit.find((p) => p.context?.backend === dev.backend && dir(p)) ?? fit.find(dir) ?? fit[0])
    ?.specializationKey;
}
function scanInstalledShadowArt(
  reg: ShadowRegistryReaderLike,
  tpl: string | undefined,
  mod: string | undefined,
  entry: string | undefined,
  dev: ShadowDeviceContextLike,
): ResolvedShadowCasterArtifact | undefined {
  const ids = reg.shaderRegistry?.materialShaderIdentifiers?.();
  if (!tpl || !mod || !ids) return undefined;
  let fb: ResolvedShadowCasterArtifact | undefined;
  for (const id of ids) {
    const meta = readShadowArt(reg, id)?.metadata;
    if (meta?.templateIdentity !== tpl || meta.module !== mod) continue;
    const backend = meta.backend ?? 'webgpu';
    if (!shadowCompilesOn({ backend, capability: meta.capability }, dev)) continue;
    const cand = cookedShadowArt(reg, id, entry);
    if (!cand) continue;
    if (backend === dev.backend) return cand;
    fb ??= cand;
  }
  return fb;
}
function readShadowProjection(reg: ShadowRegistryReaderLike, key: number, asset: unknown) {
  const direct = reg.getMaterialProjectionForPayload?.(asset);
  if (direct !== undefined) return direct;
  const raw = reg.getMaterialProjection?.(key);
  if (raw === undefined) return undefined;
  if (typeof raw.ok === 'boolean') return raw.ok ? raw.value : undefined;
  return raw;
}
export function resolveDeviceCookedShadowCaster(
  reg: ShadowRegistryReaderLike | undefined,
  key: number,
  asset: {
    readonly surface?: unknown;
    readonly passes?: readonly {
      readonly name?: string;
      readonly renderState?: { readonly tags?: Record<string, unknown> };
      readonly program?: { readonly module?: string; readonly vertexEntry?: string };
    }[];
  },
  dev: ShadowDeviceContextLike,
  selectExact?: (
    proj: unknown,
    passName: string,
  ) => { readonly specializationKey?: string; readonly entry?: string } | undefined,
): ResolvedShadowCasterArtifact | undefined {
  if (!reg) return undefined;
  const sp = Array.isArray(asset.passes)
    ? asset.passes.find(
        (p) => p.name === 'ShadowCaster' || p.renderState?.tags?.LightMode === 'ShadowCaster',
      )
    : undefined;
  if (!sp && asset.surface === undefined) return undefined;
  const proj = readShadowProjection(reg, key, asset);
  const pp = proj?.passes?.find(
    (p) => p.name === 'ShadowCaster' || (sp !== undefined && p.name === sp.name),
  );
  if (!sp && !pp) return undefined;
  const entry = sp?.program?.vertexEntry ?? pp?.vertexEntry;
  const pref = pickShadowProgram(pp?.programs, dev);
  if (pref !== undefined) {
    const listed = cookedShadowArt(reg, pref, entry);
    if (listed) return listed;
  }
  if (proj && pp && selectExact) {
    const sel = selectExact(proj, pp.name ?? 'ShadowCaster');
    if (sel?.specializationKey) {
      const exact = cookedShadowArt(reg, sel.specializationKey, sel.entry ?? entry);
      if (exact) return exact;
    }
  }
  return scanInstalledShadowArt(
    reg,
    proj?.specializationKey,
    pp?.module ?? sp?.program?.module,
    entry,
    dev,
  );
}
const WGSL_ATTR_TYPES: Readonly<
  Record<string, { readonly format: GPUVertexFormat; readonly byteSize: number }>
> = {
  vec4f: { format: 'float32x4', byteSize: 16 },
  'vec4<f32>': { format: 'float32x4', byteSize: 16 },
  vec3f: { format: 'float32x3', byteSize: 12 },
  'vec3<f32>': { format: 'float32x3', byteSize: 12 },
  vec2f: { format: 'float32x2', byteSize: 8 },
  'vec2<f32>': { format: 'float32x2', byteSize: 8 },
  f32: { format: 'float32', byteSize: 4 },
  vec4u: { format: 'uint32x4', byteSize: 16 },
  'vec4<u32>': { format: 'uint32x4', byteSize: 16 },
  vec3u: { format: 'uint32x3', byteSize: 12 },
  'vec3<u32>': { format: 'uint32x3', byteSize: 12 },
  vec2u: { format: 'uint32x2', byteSize: 8 },
  'vec2<u32>': { format: 'uint32x2', byteSize: 8 },
  u32: { format: 'uint32', byteSize: 4 },
  vec4i: { format: 'sint32x4', byteSize: 16 },
  'vec4<i32>': { format: 'sint32x4', byteSize: 16 },
  vec3i: { format: 'sint32x3', byteSize: 12 },
  'vec3<i32>': { format: 'sint32x3', byteSize: 12 },
  vec2i: { format: 'sint32x2', byteSize: 8 },
  'vec2<i32>': { format: 'sint32x2', byteSize: 8 },
  i32: { format: 'sint32', byteSize: 4 },
};
export function deriveShadowVertexBufferLayouts(
  wgsl: string,
  vertexEntry: string,
): readonly GPUVertexBufferLayout[] {
  const esc = vertexEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const head = new RegExp(`@vertex\\s+fn\\s+${esc}\\s*\\(([^)]*)\\)`).exec(wgsl);
  const found = new Map<number, { readonly format: GPUVertexFormat; readonly byteSize: number }>();
  const scan = (txt: string) => {
    for (const m of txt.matchAll(
      /@location\s*\(\s*(\d+)\s*\)\s*[A-Za-z_][A-Za-z0-9_]*\s*:\s*([A-Za-z0-9_<> ]+)/g,
    )) {
      const info = WGSL_ATTR_TYPES[(m[2] ?? '').replace(/\s+/g, '')];
      if (info && !found.has(Number(m[1]))) found.set(Number(m[1]), info);
    }
  };
  if (head?.[1]) {
    scan(head[1]);
    for (const m of head[1].matchAll(/:\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const st = new RegExp(`\\bstruct\\s+${m[1]}\\s*\\{([^}]*)\\}`).exec(wgsl);
      if (st?.[1]) scan(st[1]);
    }
  }
  if (!found.size)
    return [
      {
        arrayStride: 12,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
      },
    ];
  let offset = 0;
  const attributes = [...found.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([shaderLocation, info]) => {
      const attr: GPUVertexAttribute = { shaderLocation, offset, format: info.format };
      offset += info.byteSize;
      return attr;
    });
  return [{ arrayStride: offset, stepMode: 'vertex', attributes }];
}
export type GraphTargetCaptureReadbackValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | 'capture-readback-length'
        | 'capture-readback-untouched-sentinel'
        | 'capture-readback-empty'
        | 'capture-readback-non-finite';
    };
export function validateGraphTargetCaptureReadback(input: {
  readonly format: 'rgba8unorm' | 'rgba16float';
  readonly bytes: Uint8Array;
  readonly expectedByteLength: number;
  readonly sentinel?: Uint8Array;
  readonly allowZero?: boolean;
}): GraphTargetCaptureReadbackValidation {
  const { bytes, expectedByteLength, sentinel, allowZero = false } = input;
  if (bytes.byteLength !== expectedByteLength)
    return { ok: false, code: 'capture-readback-length' };
  if (sentinel?.every((v, i) => bytes[i] === v))
    return { ok: false, code: 'capture-readback-untouched-sentinel' };
  if (!allowZero && bytes.every((v) => v === 0))
    return { ok: false, code: 'capture-readback-empty' };
  if (input.format === 'rgba8unorm') return { ok: true };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = 0;
  for (; i + 3 < bytes.byteLength; i += 4) {
    const w = view.getUint32(i, true);
    if ((w & 0x7c00) === 0x7c00 || (w & 0x7c000000) === 0x7c000000)
      return { ok: false, code: 'capture-readback-non-finite' };
  }
  if (i + 1 < bytes.byteLength && (view.getUint16(i, true) & 0x7c00) === 0x7c00)
    return { ok: false, code: 'capture-readback-non-finite' };
  return { ok: true };
}
export function buildKernelTerrainHeightfieldMesh(
  asset: T.TerrainAsset,
  periodOverride?: number,
): {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
  const [cols, rows, sp] = [
    Math.max(2, asset.columns),
    Math.max(2, asset.rows),
    asset.spacing > 0 ? asset.spacing : 1,
  ];
  const period = periodOverride !== undefined && periodOverride > 0 ? periodOverride : sp;
  const vertices = new Float32Array(cols * rows * 12);
  let [minY, maxY] = [Infinity, -Infinity];
  for (let rz = 0; rz < rows; rz++) {
    for (let cx = 0; cx < cols; cx++) {
      const idx = rz * cols + cx;
      const hv = asset.heights[idx] ?? 0;
      const [x, z] = [cx * sp, rz * sp];
      if (hv < minY) minY = hv;
      if (hv > maxY) maxY = hv;
      const hL = asset.heights[rz * cols + Math.max(0, cx - 1)] ?? hv;
      const hR = asset.heights[rz * cols + Math.min(cols - 1, cx + 1)] ?? hv;
      const hD = asset.heights[Math.max(0, rz - 1) * cols + cx] ?? hv;
      const hU = asset.heights[Math.min(rows - 1, rz + 1) * cols + cx] ?? hv;
      const [nx, ny, nz] = [hL - hR, 2 * sp, hD - hU];
      const nl = Math.hypot(nx, ny, nz) || 1;
      vertices.set(
        [x, hv, z, nx / nl, ny / nl, nz / nl, x / period, z / period, 1, 0, 0, 1],
        idx * 12,
      );
    }
  }
  const indices = new Uint32Array((cols - 1) * (rows - 1) * 6);
  let ii = 0;
  for (let rz = 0; rz < rows - 1; rz++) {
    for (let cx = 0; cx < cols - 1; cx++) {
      const a = rz * cols + cx;
      const c = a + cols;
      indices.set([a, c, a + 1, a + 1, c, c + 1], ii);
      ii += 6;
    }
  }
  return {
    vertices,
    indices,
    boundsMin: [0, Number.isFinite(minY) ? minY : -1, 0],
    boundsMax: [(cols - 1) * sp, Number.isFinite(maxY) ? maxY : 1, (rows - 1) * sp],
  };
}
export function computeRenderMaterialContextShape(
  caps: { readonly backendKind: string; readonly storageBuffer: boolean },
  limits?: Readonly<{ maxSampledTexturesPerShaderStage?: number }>,
  visibleSurface = false,
) {
  const backend =
    caps.backendKind === 'null'
      ? 'webgpu'
      : caps.backendKind === 'wgpu-webgl2'
        ? 'webgl2'
        : caps.backendKind;
  const maxTex = limits?.maxSampledTexturesPerShaderStage;
  const capability = !caps.storageBuffer
    ? 'uniform-fallback'
    : maxTex === undefined || maxTex >= 24
      ? 'storage-buffer-atmosphere'
      : maxTex >= 23
        ? 'storage-buffer'
        : maxTex >= 21
          ? 'storage-buffer-projector'
          : 'storage-buffer-minimum';
  return Object.freeze({
    materialContext: Object.freeze({
      backend,
      capability,
      pipeline: 'forward' as const,
      geometry: 'mesh' as const,
      pass: 'forward' as const,
      profile: 'forgeax-material-wgsl-v1' as const,
      toolchain: 'naga-oil' as const,
      instrumentation: 'none' as const,
      ...(visibleSurface ? { visibleSurface: true as const } : {}),
    }),
  });
}
export function renderTextureSourceKey(source: T.RenderTextureSourceToken): string {
  return `${source.owner}:${source.id}${source.source === 'feature' && source.name !== undefined ? `:${source.name}` : ''}`;
}
export function isRenderTextureSourceToken(value: unknown): value is T.RenderTextureSourceToken {
  if (typeof value !== 'object' || value === null) return false;
  const source = value as Partial<T.RenderTextureSourceToken>;
  return (
    source.kind === 'render-texture-source' &&
    typeof source.owner === 'string' &&
    source.owner.length > 0 &&
    Number.isSafeInteger(source.id) &&
    (source.id ?? 0) > 0 &&
    (source.source === 'target' ||
      source.source === 'canvas' ||
      source.source === 'external' ||
      source.source === 'feature') &&
    (source.name === undefined ||
      (source.source === 'feature' && typeof source.name === 'string' && source.name.length > 0))
  );
}
export interface CanvasTextureSource extends T.RenderTextureSourceToken {
  readonly source: 'canvas';
}
export function isCanvasTextureSource(source: unknown): source is CanvasTextureSource {
  return isRenderTextureSourceToken(source) && source.source === 'canvas';
}
export function extractCanvasTextureSource(value: unknown): CanvasTextureSource | undefined {
  if (isCanvasTextureSource(value)) return value;
  if (value && typeof value === 'object' && 'source' in value) {
    const inner = (value as { readonly source?: unknown }).source;
    if (isCanvasTextureSource(inner)) return inner;
  }
  return undefined;
}
export interface KernelCanvasTextureState {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly flipY: boolean;
  readonly lifetime: AbortController;
  snapshot?:
    | { readonly width: number; readonly height: number; readonly frame: VideoFrame }
    | undefined;
  version: number;
}
const canvasSourceSlots = new Map<
  string,
  { readonly state: KernelCanvasTextureState | undefined }
>();
export function registerCanvasTextureSlot(
  owner: string,
  slot: { readonly state: KernelCanvasTextureState | undefined },
): void {
  canvasSourceSlots.set(owner, slot);
}
export function unregisterCanvasTextureSlot(owner: string): void {
  canvasSourceSlots.delete(owner);
}
export function readCanvasTextureState(
  source: CanvasTextureSource,
): KernelCanvasTextureState | undefined {
  return canvasSourceSlots.get(source.owner)?.state;
}
export type ExternalTextureInput =
  | { readonly kind: 'gpu-texture'; readonly texture: GPUTexture }
  | { readonly kind: 'video'; readonly source: HTMLVideoElement | VideoFrame };
export type ExternalTextureKind = ExternalTextureInput['kind'];
export interface ExternalTextureSource extends T.RenderTextureSourceToken {
  readonly source: 'external';
}
export function isExternalTextureSource(source: unknown): source is ExternalTextureSource {
  return isRenderTextureSourceToken(source) && source.source === 'external';
}
export const DEFAULT_KERNEL_MATERIAL_KEY = '__forgeax_ecs_default_standard__';
export const DEFAULT_KERNEL_MATERIAL_MIRRORED_KEY = '__forgeax_ecs_default_standard_mirrored__';
export function isMirroredWorldMatrix(m: ArrayLike<number>, offset = 0): boolean {
  const m0 = m[offset] ?? 1;
  const m1 = m[offset + 1] ?? 0;
  const m2 = m[offset + 2] ?? 0;
  const m4 = m[offset + 4] ?? 0;
  const m5 = m[offset + 5] ?? 1;
  const m6 = m[offset + 6] ?? 0;
  const m8 = m[offset + 8] ?? 0;
  const m9 = m[offset + 9] ?? 0;
  const m10 = m[offset + 10] ?? 1;
  const det = m0 * (m5 * m10 - m6 * m9) - m4 * (m1 * m10 - m2 * m9) + m8 * (m1 * m6 - m2 * m5);
  return det < 0;
}
function resolveCpuInstanceColors(
  cpuInst: Float32Array | undefined,
  instanceColors: Float32Array | undefined,
  nextChunks: number,
): Float32Array | undefined {
  if (cpuInst === undefined || instanceColors === undefined) return undefined;
  return instanceColors.length >= nextChunks * 3 ? instanceColors : undefined;
}

function resolveCpuInstanceRowTint(
  baseTint: KernelObjectTint | undefined,
  instColors: Float32Array | undefined,
  index: number,
): KernelObjectTint | undefined {
  if (instColors === undefined) return baseTint;
  const o = index * 3;
  const cr = instColors[o] as number;
  const cg = instColors[o + 1] as number;
  const cb = instColors[o + 2] as number;
  if (baseTint === undefined) return [cr, cg, cb, 1];
  return [baseTint[0] * cr, baseTint[1] * cg, baseTint[2] * cb, baseTint[3]];
}

interface BridgeSubmeshUpserts {
  readonly rowIds: KernelRowIdAllocator;
  readonly eNum: number;
  readonly effMesh: KernelResourceKey;
  readonly matKeys: readonly KernelResourceKey[];
  readonly worldMatrix: Float32Array;
  readonly cpuInst: Float32Array | undefined;
  readonly nextChunks: number;
  readonly skin: KernelResolvedSkin;
  readonly castShadow: boolean;
  readonly slotCastsShadow?: ((slotIdx: number) => boolean) | undefined;
  readonly receiveShadow: boolean;
  readonly frustumCulled: boolean;
  readonly rayTracingFarField?: boolean | undefined;
  readonly hasGpuOverride: boolean;
  readonly renderLayers: number;
  readonly lightingChannels: number | undefined;
  readonly tint: ArrayLike<number> | undefined;
  readonly instanceColors?: Float32Array | undefined;
  readonly layerValue: number;
  readonly baseMirrored?: boolean | undefined;
  readonly nonSurface?: boolean | undefined;
  readonly resolveMirroredMatKeys?:
    | ((mirrored: boolean) => readonly KernelResourceKey[])
    | undefined;
  readonly resolveSubmeshMeshKey?: ((subIdx: number) => KernelResourceKey) | undefined;
  readonly resolveExtraPassMatKeys?:
    | ((subIdx: number) => readonly KernelResourceKey[] | undefined)
    | undefined;
  readonly upserts: import('@forgeax/engine-shader/kernel-srp').KernelStandardRenderObjectInput[];
}
function alternateInstanceMaterials(params: BridgeSubmeshUpserts, rowWorlds: Float32Array[]) {
  if (params.nonSurface || !params.resolveMirroredMatKeys || !params.cpuInst) return undefined;
  const opposite = !params.baseMirrored;
  if (!rowWorlds.some((world) => isMirroredWorldMatrix(world) === opposite)) return undefined;
  return params.resolveMirroredMatKeys(opposite);
}
function instancePassMaterial(
  pass: number,
  key: KernelResourceKey,
  mirror: KernelResourceKey | undefined,
  world: Float32Array,
  baseMirrored: boolean | undefined,
) {
  if (pass !== 0 || mirror === undefined) return key;
  return isMirroredWorldMatrix(world) === Boolean(baseMirrored) ? key : mirror;
}
function applyOptionalBridgeUpsertFields(
  obj: import('@forgeax/engine-shader/kernel-srp').KernelStandardRenderObjectInput,
  rayTracingFarField: boolean | undefined,
  hasSkin: boolean,
  skin: KernelResolvedSkin,
): void {
  if (rayTracingFarField === true) {
    (obj as { rayTracingFarField?: boolean }).rayTracingFarField = true;
  }
  if (!hasSkin) return;
  const m = obj as {
    skinSlot?: number;
    skinKey?: KernelResourceKey;
    skinInLocalSpace?: boolean;
  };
  if (skin.skinSlot > 0) m.skinSlot = skin.skinSlot;
  if (skin.skinKey !== undefined) m.skinKey = skin.skinKey;
  if (skin.skinInLocalSpace) m.skinInLocalSpace = true;
}
function appendSubmeshPassRows(
  params: BridgeSubmeshUpserts,
  submeshIndex: number,
  mk: KernelResourceKey,
  altMat: KernelResourceKey | undefined,
  emitted: number,
  subMeshKey: KernelResourceKey,
  rowWorlds: Float32Array[] | undefined,
  objWorld: Float32Array,
  culled: boolean,
  layerMask: number,
  lightingChannels: number,
  tint: KernelObjectTint | undefined,
  instColors: Float32Array | undefined,
  renderOrder: number,
  hasSkin: boolean,
  skin: KernelResolvedSkin,
): number {
  const { eNum, nextChunks } = params;
  const slotCast = params.castShadow && (params.slotCastsShadow?.(submeshIndex) ?? true);
  const extraPasses = params.resolveExtraPassMatKeys?.(submeshIndex);
  const passCount = 1 + (extraPasses?.length ?? 0);
  const hasOptional = params.rayTracingFarField === true || hasSkin;
  let nextEmitted = emitted;
  for (let p = 0; p < passCount; p++) {
    const pMk = p === 0 ? mk : extraPasses?.[p - 1];
    if (!pMk) continue;
    const castShadow = p === 0 && slotCast;
    for (let c = 0; c < nextChunks; c++) {
      const rw = rowWorlds ? (rowWorlds[c] as Float32Array) : objWorld;
      const obj: import('@forgeax/engine-shader/kernel-srp').KernelStandardRenderObjectInput = {
        entityId: params.rowIds.ensure(eNum, nextEmitted, c),
        meshKey: subMeshKey,
        submeshIndex,
        materialKey: instancePassMaterial(p, pMk, altMat, rw, params.baseMirrored),
        worldMatrix: rw,
        visible: true,
        castShadow,
        receiveShadow: params.receiveShadow,
        frustumCulled: culled,
        layerMask,
        lightingChannels,
        tint: resolveCpuInstanceRowTint(tint, instColors, c),
        renderOrder,
      };
      if (hasOptional)
        applyOptionalBridgeUpsertFields(obj, params.rayTracingFarField, hasSkin, skin);
      params.upserts.push(obj);
    }
    nextEmitted += 1;
  }
  return nextEmitted;
}
export function appendBridgeSubmeshUpserts(params: BridgeSubmeshUpserts): number {
  const { skin, nextChunks } = params;
  const hasSkin = skin.skinSlot > 0 || skin.skinKey !== undefined;
  const objWorld = hasSkin && !skin.useEntityWorld ? SKIN_ID_MAT4 : params.worldMatrix;
  const rowWorlds =
    !params.cpuInst && nextChunks === 1
      ? undefined
      : buildInstanceRowWorlds(objWorld, params.cpuInst, nextChunks);
  const tint = kernelObjectTint(params.tint);
  const lightingChannels = resolveObjectLightingChannels(params.lightingChannels);
  const culled = params.frustumCulled && !hasSkin && !params.hasGpuOverride;
  const renderOrder = Math.max(0, Math.min(65535, Math.trunc(params.layerValue) + 32768));
  const layerMask = params.renderLayers >>> 0 || 1;
  const altMats = rowWorlds ? alternateInstanceMaterials(params, rowWorlds) : undefined;
  const instColors = resolveCpuInstanceColors(params.cpuInst, params.instanceColors, nextChunks);
  const matCount = params.matKeys.length;
  let emitted = 0;
  for (let s = 0; s < matCount; s++) {
    const mk = params.matKeys[s];
    // Keep the chunk-to-row mapping dense while a mirror variant is pending.
    if (!mk || altMats?.[s] === 0) continue;
    const subMeshKey = params.resolveSubmeshMeshKey?.(s) ?? params.effMesh;
    if (subMeshKey === 0) continue;
    emitted = appendSubmeshPassRows(
      params,
      s,
      mk,
      altMats?.[s],
      emitted,
      subMeshKey,
      rowWorlds,
      objWorld,
      culled,
      layerMask,
      lightingChannels,
      tint,
      instColors,
      renderOrder,
      hasSkin,
      skin,
    );
  }
  return emitted;
}
function extractNormalizedFrustumPlanes64(
  m: ArrayLike<number> | undefined,
  out: Float64Array,
): boolean {
  if (!m || m.length < 16) return false;
  const [m0, m1, m2, m3] = [Number(m[0]), Number(m[1]), Number(m[2]), Number(m[3])];
  const [m4, m5, m6, m7] = [Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])];
  const [m8, m9, m10, m11] = [Number(m[8]), Number(m[9]), Number(m[10]), Number(m[11])];
  const [m12, m13, m14, m15] = [Number(m[12]), Number(m[13]), Number(m[14]), Number(m[15])];
  const raw = [
    [m3 + m0, m7 + m4, m11 + m8, m15 + m12],
    [m3 - m0, m7 - m4, m11 - m8, m15 - m12],
    [m3 + m1, m7 + m5, m11 + m9, m15 + m13],
    [m3 - m1, m7 - m5, m11 - m9, m15 - m13],
    [m2, m6, m10, m14],
    [m3 - m2, m7 - m6, m11 - m10, m15 - m14],
  ] as const;
  for (let i = 0; i < 6; i++) {
    const p = raw[i] as readonly [number, number, number, number];
    const len = Math.hypot(p[0], p[1], p[2]);
    if (!(len > 1e-12)) return false;
    const inv = 1 / len;
    out[i * 4] = p[0] * inv;
    out[i * 4 + 1] = p[1] * inv;
    out[i * 4 + 2] = p[2] * inv;
    out[i * 4 + 3] = p[3] * inv;
  }
  return true;
}
function punctualLightIntersectsFrustum64(
  l: KernelStandardLightInput,
  planes: Float64Array,
): boolean {
  if (l.kind === 'directional' || !l.position) return true;
  const r = l.range;
  if (typeof r !== 'number' || !Number.isFinite(r) || r <= 0 || r >= 1e7) return true;
  const [px, py, pz] = [l.position[0] ?? 0, l.position[1] ?? 0, l.position[2] ?? 0];
  for (let i = 0; i < 24; i += 4) {
    const dist =
      (planes[i] as number) * px +
      (planes[i + 1] as number) * py +
      (planes[i + 2] as number) * pz +
      (planes[i + 3] as number);
    if (dist < -r) return false;
  }
  return true;
}
export function cullFinitePunctualLightsByFrustum(
  lights: readonly KernelStandardLightInput[],
  viewProj: ArrayLike<number> | undefined,
  planesScratch: Float64Array,
  indexedLights?: ReadonlySet<number>,
): readonly KernelStandardLightInput[] {
  if (lights.length <= 8 || !extractNormalizedFrustumPlanes64(viewProj, planesScratch)) {
    return lights;
  }
  let firstCullable = 0;
  if (indexedLights?.size) {
    for (let i = lights.length - 1; i >= 0; i--) {
      if (indexedLights.has((lights[i] as KernelStandardLightInput).id)) {
        firstCullable = i + 1;
        break;
      }
    }
  }
  let culled: KernelStandardLightInput[] | undefined;
  for (let i = firstCullable; i < lights.length; i++) {
    const l = lights[i] as KernelStandardLightInput;
    const keep = punctualLightIntersectsFrustum64(l, planesScratch);
    if (!keep && culled === undefined) {
      culled = lights.slice(0, i);
    } else if (keep && culled !== undefined) {
      culled.push(l);
    }
  }
  return culled ?? lights;
}
export function collectKernelProjectedDecalInputs(params: {
  readonly world: {
    readonly components: { resolve(name: string): unknown };
    query(s: unknown): {
      readonly ok: boolean;
      readonly value: {
        forEach(
          fn: (r: {
            readonly entity: unknown;
            get<T = Record<string, unknown>>(c: unknown): T;
          }) => void,
        ): void;
      };
    };
  };
  readonly comps: {
    readonly ProjectedDecal: { readonly name: string };
    readonly Transform: unknown;
    readonly GlobalTransform: unknown;
  };
  readonly isHidden: (entity: unknown) => boolean;
  readonly readMaterialAsset: (
    matHandle: number,
  ) => { readonly values?: Record<string, unknown>; readonly colorSpace?: string } | undefined;
  readonly resolveTexId: (texVal: unknown, matHandle: number) => TextureId | undefined;
}): ProjectedDecalDrawInput[] {
  const dc =
    params.world.components.resolve(params.comps.ProjectedDecal.name) ??
    params.comps.ProjectedDecal;
  const q = params.world.query({
    read: [dc],
    optional: [params.comps.Transform, params.comps.GlobalTransform],
  });
  if (!q.ok) return [];
  const rows: {
    readonly order: number;
    readonly entity: number;
    readonly input: ProjectedDecalDrawInput;
  }[] = [];
  q.value.forEach((row) => {
    if (params.isHidden(row.entity)) return;
    const pd = row.get(dc);
    if ((pd.opacity ?? 1) === 0) return;
    const matHandle = Number(pd.material);
    const asset = matHandle > 0 ? params.readMaterialAsset(matHandle) : undefined;
    if (!asset) return;
    const trMat = new Float32Array(16);
    writeKernelPoseMatrixAt(
      row.get(params.comps.GlobalTransform),
      row.get(params.comps.Transform),
      trMat,
      0,
    );
    const built = buildProjectedDecalDrawInput(
      trMat,
      pd,
      (asset.values ?? {}) as Record<string, unknown>,
      (v) => params.resolveTexId(v, matHandle),
      kernelMat4Invert,
      asset.colorSpace as never,
    );
    if (built)
      rows.push({ order: Number(pd.order ?? 0), entity: Number(row.entity), input: built });
  });
  rows.sort((a, b) => a.order - b.order || a.entity - b.entity);
  return rows.map((r) => r.input);
}
