// DynamicGiSceneDirectLighting, 4-Step Card Radiosity & Combine RenderGraph pass module.
// Strictly follows standard Surface Cache lighting pipeline (no light-tree BVH):
//   Direct Lighting (10 passes, UpdateFactor = 32):
//     1. ClearCardUpdateContextCS
//     2. BuildPageUpdatePriorityHistogramCS (16 buckets, 2x frustum, 8x light-dirty, Bucket 0 new)
//     3. SelectMaxUpdateBucketCS
//     4. BuildCardsUpdateListCS
//     5. SpliceCardPagesIntoTilesCS (8x8 Morton Z-order)
//     6. BuildLightTilesCS (inline f16x2 depth min/max + Card-Local OBB culling + parallel GetGroupMax)
//     7. ShadowMaskFromLightAttenuationCS (16-bit RGB555+1b mask + pre-shadow LF/IES/Cookie/Cloud culling + 2x2 adaptive mask)
//     8. DirectLightingHardwareRayTracingCS (1D indirect HWRT shadow rays + CAS 16-bit RGB555 update + alpha cutout)
//     9. DynamicGiCardBatchDirectLightingCS (Top-N sum from packed RGB555 mask + tile uniformity bitmask -> DirectLightingAtlas)
//    10. DynamicGiCardCombineLightingCS ((Direct + Indirect) * Albedo/PI + Emissive -> FinalLightingAtlas)
//   Card Radiosity (10 passes reusing 019..023 & 029, UpdateFactor = 64):
//    12..16. Clear -> PriorityHist(rad) -> SelectBucket -> UpdateList(rad) -> SpliceTiles
//    17. DynamicGiRadiosityTraceCS (ProbeSpacing=4, 4x4 uniform hemisphere rays -> t_sc_final + sky)
//    18. DynamicGiRadiositySpatialFilterCS (5-tap cross plane/normal neighbor filter)
//    19. DynamicGiRadiosityConvertToSHCS (2-Band SH projection + prev Indirect stash)
//    20. DynamicGiRadiosityIntegrateCS (expanded bilinear 2x2 probe SH + MaxFramesAccumulated=4 EMA -> IndirectLightingAtlas)
//    21. DynamicGiCardCombineLightingCS (re-combines updated Radiosity tiles -> FinalLightingAtlas)

import {
  WGSL_DYNAMIC_GI_SC_BATCH_DIRECT,
  WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES,
  WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST,
  WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST,
  WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX,
  WGSL_DYNAMIC_GI_SC_COMBINE,
  WGSL_DYNAMIC_GI_SC_DIRECT_HWRT,
  WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT,
  WGSL_DYNAMIC_GI_SC_RAD_FILTER,
  WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE,
  WGSL_DYNAMIC_GI_SC_RAD_TO_SH,
  WGSL_DYNAMIC_GI_SC_RAD_TRACE,
  WGSL_DYNAMIC_GI_SC_SELECT_BUCKET,
  WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN,
  WGSL_DYNAMIC_GI_SC_SPLICE_TILES,
} from '../../kernel/features-wgsl/dynamic-gi.js';
import type {
  KernelAssetApi,
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import {
  type BindingSetId,
  type BufferId,
  type KernelError,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
} from '../kernel-primitives.js';
import type { KernelStandardCloudShadow, KernelStandardPipelineFrame } from '../types.js';

const STORAGE_BUF = 0x80 | 0x08 | 0x04; // STORAGE | COPY_DST | COPY_SRC
const INDIRECT_STORAGE_BUF = 0x100 | STORAGE_BUF;
const SC_DIRECT_UPDATE_FACTOR = 32;
const SC_RADIOSITY_UPDATE_FACTOR = 64;
const SC_DEFAULT_MAX_LIGHTS_PER_TILE = 8;
// 39 x vec4 = 624B (includes rad_params, frustum_padding, 3 extra view frustums, and 4 cloud shadow vec4s).
export const SC_UBO_BYTES = 624;
// config parameter = 1.0cm (0.01m), EndBias = 1.0cm.
export const SC_SHADOW_RAY_BIAS_M = 0.01;
export const SC_SHADOW_END_BIAS_M = 0.01;
//HardwareRayTracing.Bias = 0.1cm (0.001m), NormalBias = 0.1cm (0.001m).
export const SC_RAD_HWRT_RAY_BIAS_M = 0.001;
export const SC_RAD_HWRT_NORMAL_BIAS_M = 0.001;
//MaxDistanceFromFrustumToPrioritize = 500cm (5.0m), DYNAMIC_GI_MAX_VIEWS = 4.
export const SC_MAX_VIEWS = 4;
export const SC_MAX_DISTANCE_FROM_FRUSTUM_M = 5.0;

export interface ScRadiosityConfig {
  readonly probeSpacing: 4 | 8;
  readonly hemisphereProbeResolution: 3 | 4;
}

const DEFAULT_SC_RADIOSITY_CONFIG: ScRadiosityConfig = {
  probeSpacing: 4,
  hemisphereProbeResolution: 4,
};

export interface ScDirectBudgetConfig {
  readonly directUpdateFactor?: number | undefined;
  readonly radiosityUpdateFactor?: number | undefined;
}

export interface ScUnpackedShadowTrace {
  readonly lightTileIndex: number;
  readonly coordX: number;
  readonly coordY: number;
  readonly downsampleLevel: number;
}

//16-bit RGB555+1b shadow mask (32 u32s per 8x8 tile).
export const SC_SHADOW_MASK_TILE_DWORDS = 32;

/** Packs a colored RGB555+1b shadow mask sample matching `sc_pack_shadow_mask16`. */
export function packScShadowMask16(r: number, g: number, b: number, complete: boolean): number {
  const qr = Math.max(0, Math.min(31, Math.round(Math.max(0, Math.min(1, r)) * 31)));
  const qg = Math.max(0, Math.min(31, Math.round(Math.max(0, Math.min(1, g)) * 31)));
  const qb = Math.max(0, Math.min(31, Math.round(Math.max(0, Math.min(1, b)) * 31)));
  return (qr | (qg << 5) | (qb << 10) | (complete ? 0x8000 : 0)) >>> 0;
}

/** Unpacks RGB555 components matching `sc_unpack_shadow_mask16_rgb`. */
export function unpackScShadowMask16Rgb(m16: number): readonly [number, number, number] {
  const u = m16 >>> 0;
  return [(u & 0x1f) / 31, ((u >>> 5) & 0x1f) / 31, ((u >>> 10) & 0x1f) / 31];
}

/** Unpacks completion bit matching `sc_unpack_shadow_mask16_complete`. */
export function unpackScShadowMask16Complete(m16: number): boolean {
  return ((m16 >>> 0) & 0x8000) !== 0;
}

/** Visibility predicate matching `sc_is_visible_to_light`. */
export function isScVisibleToLight(rgb: readonly [number, number, number]): boolean {
  return rgb[0] > 0.01 || rgb[1] > 0.01 || rgb[2] > 0.01;
}

/** `PackShadowTrace` (4-byte `u32` packing: 24b LightTileIndex + 3b X + 3b Y + 2b DownSampleLevel). */
export function packScShadowTrace(
  lightTileIndex: number,
  coordX: number,
  coordY: number,
  downsampleLevel = 0,
): number {
  return (
    ((lightTileIndex & 0xffffff) |
      ((coordX & 7) << 24) |
      ((coordY & 7) << 27) |
      ((downsampleLevel & 3) << 30)) >>>
    0
  );
}

/** `UnpackShadowTrace` counterpart to `packScShadowTrace`. */
export function unpackScShadowTrace(packed: number): ScUnpackedShadowTrace {
  const u = packed >>> 0;
  return {
    lightTileIndex: u & 0xffffff,
    coordX: (u >>> 24) & 7,
    coordY: (u >>> 27) & 7,
    downsampleLevel: (u >>> 30) & 3,
  };
}

/** `GetCardBiasForShadowing` slope-scaled light-direction shadow bias. */
export function computeScCardShadowBias(ndl: number, biasValue = SC_SHADOW_RAY_BIAS_M): number {
  const sat = Math.max(0, Math.min(1, 1 - ndl));
  return biasValue + 2 * biasValue * sat;
}

/**
 * Persistent per-probe metadata word (4B/probe):
 * bit 0 = valid, bits 1..3 = jx (0..7), bits 4..6 = jy (0..7),
 * bit 7 = spacing_is_8, bit 8 = hemi_is_3, bits 9..31 = frame (23 bits).
 */
export function packScRadProbeMeta(
  valid: boolean,
  chosenDx: number,
  chosenDy: number,
  frameIndex: number,
  probeSpacing: 4 | 8 = 4,
  hemisphereProbeResolution: 3 | 4 = 4,
): number {
  if (!valid) return 0;
  const sp8 = probeSpacing >= 8 ? 1 : 0;
  const h3 = hemisphereProbeResolution === 3 ? 1 : 0;
  return (
    (1 |
      ((chosenDx & 7) << 1) |
      ((chosenDy & 7) << 4) |
      (sp8 << 7) |
      (h3 << 8) |
      ((frameIndex & 0x7fffff) << 9)) >>>
    0
  );
}

export function unpackScRadProbeMeta(packed: number): {
  readonly valid: boolean;
  readonly chosenDx: number;
  readonly chosenDy: number;
  readonly frameTag: number;
} {
  const u = packed >>> 0;
  return {
    valid: (u & 1) !== 0,
    chosenDx: (u >>> 1) & 7,
    chosenDy: (u >>> 4) & 7,
    frameTag: u >>> 9,
  };
}

/** Packs compacted `ScRadProbeItem.packed_coords` matching `cs_build_radiosity_tiles`. */
export function packScRadProbeCoords(
  px: number,
  py: number,
  chosenDx: number,
  chosenDy: number,
  probeAx: number,
  probeAy: number,
): number {
  return (
    ((px & 3) |
      ((py & 3) << 2) |
      ((chosenDx & 7) << 4) |
      ((chosenDy & 7) << 7) |
      ((probeAx & 0x7ff) << 10) |
      ((probeAy & 0x7ff) << 21)) >>>
    0
  );
}

/** Unpacks `ScRadProbeItem.packed_coords` matching `radiosity-trace`/`filter`/`to-sh`. */
export function unpackScRadProbeCoords(packed: number): {
  readonly px: number;
  readonly py: number;
  readonly chosenDx: number;
  readonly chosenDy: number;
  readonly probeAx: number;
  readonly probeAy: number;
} {
  const u = packed >>> 0;
  return {
    px: u & 3,
    py: (u >>> 2) & 3,
    chosenDx: (u >>> 4) & 7,
    chosenDy: (u >>> 7) & 7,
    probeAx: (u >>> 10) & 0x7ff,
    probeAy: (u >>> 21) & 0x7ff,
  };
}

/** Computes dense 64-thread workgroup dispatch counts matching `cs_rad_indirect_args`. */
export function computeScRadDispatchGroups(
  numValidProbes: number,
  hemisphereProbeResolution: 3 | 4 = 4,
): { readonly traceAndFilterGroups: number; readonly toShGroups: number } {
  const probes = Math.max(0, Math.floor(numValidProbes));
  const numTraces = probes * hemisphereProbeResolution * hemisphereProbeResolution;
  return {
    traceAndFilterGroups: (numTraces + 63) >>> 6,
    toShGroups: (probes + 63) >>> 6,
  };
}

export function clampScMaxLightsPerTile(raw: number | undefined): 1 | 2 | 4 | 8 | 16 | 32 {
  const n = raw ?? SC_DEFAULT_MAX_LIGHTS_PER_TILE;
  if (n <= 1) return 1;
  if (n <= 2) return 2;
  if (n <= 4) return 4;
  if (n <= 8) return 8;
  if (n <= 16) return 16;
  return 32;
}

type ScDirectShaderKey =
  | 'clearUpdateCtx'
  | 'buildPriorityHist'
  | 'selectBucket'
  | 'buildUpdateList'
  | 'spliceTiles'
  | 'buildLightTiles'
  | 'shadowMaskAtten'
  | 'directHwrt'
  | 'batchDirect'
  | 'combine'
  | 'radBuildTiles'
  | 'radIndirectArgs'
  | 'radTrace'
  | 'radFilter'
  | 'radToSh'
  | 'radIntegrate'
  | 'feedbackClear'
  | 'feedbackBuild'
  | 'feedbackCompact';

const SC_BUF_KEYS = [
  'updateCtx',
  'indirectArgsA',
  'indirectArgsB',
  'updatePages',
  'cardTiles',
  'tileLightCounts',
  'tileLightRefs',
  'lightTiles',
  'shadowMaskTiles',
  'shadowTraces',
  'radProbeMeta',
  'radProbes',
  'radTraceRad',
  'radTraceFilt',
  'radProbeSh',
  'radPrevIrr',
  'feedbackHash',
] as const;
type ScDirectBufferKey = (typeof SC_BUF_KEYS)[number];

const SC_SHADER_SPECS: readonly (readonly [ScDirectShaderKey, string, string, string?])[] = [
  ['clearUpdateCtx', WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX, 'sc-clear-update-ctx'],
  ['buildPriorityHist', WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST, 'sc-build-priority-hist'],
  ['selectBucket', WGSL_DYNAMIC_GI_SC_SELECT_BUCKET, 'sc-select-bucket'],
  ['buildUpdateList', WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST, 'sc-build-update-list'],
  ['spliceTiles', WGSL_DYNAMIC_GI_SC_SPLICE_TILES, 'sc-splice-tiles'],
  ['buildLightTiles', WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES, 'sc-build-light-tiles'],
  ['shadowMaskAtten', WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN, 'sc-shadow-mask-atten'],
  ['directHwrt', WGSL_DYNAMIC_GI_SC_DIRECT_HWRT, 'sc-direct-hwrt'],
  ['batchDirect', WGSL_DYNAMIC_GI_SC_BATCH_DIRECT, 'sc-batch-direct'],
  ['combine', WGSL_DYNAMIC_GI_SC_COMBINE, 'sc-combine'],
  [
    'radBuildTiles',
    WGSL_DYNAMIC_GI_SC_SPLICE_TILES,
    'sc-rad-build-tiles',
    'cs_build_radiosity_tiles',
  ],
  [
    'radIndirectArgs',
    WGSL_DYNAMIC_GI_SC_SPLICE_TILES,
    'sc-rad-indirect-args',
    'cs_rad_indirect_args',
  ],
  ['radTrace', WGSL_DYNAMIC_GI_SC_RAD_TRACE, 'sc-rad-trace'],
  ['radFilter', WGSL_DYNAMIC_GI_SC_RAD_FILTER, 'sc-rad-filter'],
  ['radToSh', WGSL_DYNAMIC_GI_SC_RAD_TO_SH, 'sc-rad-to-sh'],
  ['radIntegrate', WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE, 'sc-rad-integrate'],
  [
    'feedbackClear',
    WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT,
    'sc-feedback-clear',
    'cs_clear_feedback_hash',
  ],
  [
    'feedbackBuild',
    WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT,
    'sc-feedback-build',
    'cs_build_feedback_hash',
  ],
  [
    'feedbackCompact',
    WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT,
    'sc-feedback-compact',
    'cs_compact_feedback_hash',
  ],
];

export type ScDirectShaders = Readonly<Record<ScDirectShaderKey, ShaderProgramId>>;

export interface ScDirectBudgets {
  readonly atlasSize: number;
  readonly atlasTilesPerAxis: number;
  readonly probeAtlasSize: number;
  readonly maxLightsPerTile: number;
  readonly directUpdateFactor: number;
  readonly radiosityUpdateFactor: number;
  readonly maxUpdateTiles: number;
  readonly maxCardTiles: number;
  readonly maxLightTiles: number;
  readonly maxShadowTraces: number;
  readonly maxRadUpdateTiles: number;
  readonly maxRadTiles: number;
  readonly maxRadProbes: number;
}

export interface ScDirectResources {
  readonly shaders: ScDirectShaders;
  readonly bufs: Record<ScDirectBufferKey, BufferId | 0>;
  budgets: ScDirectBudgets;
  readonly uboF32: Float32Array;
  readonly uboU32: Uint32Array;
  readonly uboBytes: Uint8Array;
  readonly radUboF32: Float32Array;
  readonly radUboU32: Uint32Array;
  readonly radUboBytes: Uint8Array;
  lastDirectUboOffset: number;
  lastDirectUboLength: number;
}

export type ScDirectGraphHandles = Readonly<Record<ScDirectBufferKey, KernelGraphBufferHandle>>;

export function computeScDirectBudgets(
  rawAtlasSize: number,
  rawMaxLightsPerTile?: number,
  config?: ScDirectBudgetConfig,
): ScDirectBudgets {
  const clamped = Math.max(128, Math.min(4096, Math.floor(rawAtlasSize / 128) * 128 || 128));
  const maxLightsPerTile = clampScMaxLightsPerTile(rawMaxLightsPerTile);
  const directUpdateFactor = Math.max(
    1,
    Math.round(config?.directUpdateFactor ?? SC_DIRECT_UPDATE_FACTOR),
  );
  const radiosityUpdateFactor = Math.max(
    1,
    Math.round(config?.radiosityUpdateFactor ?? SC_RADIOSITY_UPDATE_FACTOR),
  );
  const atlasTilesPerAxis = clamped >>> 3;
  const probeAtlasSize = clamped >>> 2;
  const totalAtlasTiles = atlasTilesPerAxis * atlasTilesPerAxis;
  const maxUpdateTiles = Math.max(Math.ceil(totalAtlasTiles / directUpdateFactor), 256);
  const maxCardTiles = Math.max(Math.min(maxUpdateTiles * 2, 16384), 2048);
  const maxLightTiles = Math.min(maxCardTiles * maxLightsPerTile, 65536);
  //uncapped 4-byte packed shadow traces.
  const maxShadowTraces = Math.max(maxLightTiles * 64, 1024);
  const maxRadUpdateTiles = Math.max(Math.ceil(totalAtlasTiles / radiosityUpdateFactor), 256);
  // Both lighting passes splice pages into the same cardTiles allocation.
  const maxRadTiles = Math.min(maxCardTiles, Math.max(Math.min(maxRadUpdateTiles, 4096), 512));
  const maxRadProbes = maxRadTiles * 4;
  return {
    atlasSize: clamped,
    atlasTilesPerAxis,
    probeAtlasSize,
    maxLightsPerTile,
    directUpdateFactor,
    radiosityUpdateFactor,
    maxUpdateTiles,
    maxCardTiles,
    maxLightTiles,
    maxShadowTraces,
    maxRadUpdateTiles,
    maxRadTiles,
    maxRadProbes,
  };
}

function emptyScBufs(): Record<ScDirectBufferKey, BufferId | 0> {
  return Object.fromEntries(SC_BUF_KEYS.map((k) => [k, 0])) as Record<
    ScDirectBufferKey,
    BufferId | 0
  >;
}

export function createScDirectResources(
  assets: KernelAssetApi,
  name: string,
  initialAtlasSize: number,
  initialMaxLightsPerTile?: number,
  config?: ScDirectBudgetConfig,
): Result<ScDirectResources, KernelError> {
  const created: ShaderProgramId[] = [];
  const shaders = {} as Record<ScDirectShaderKey, ShaderProgramId>;
  for (const [key, code, tag, entryPoint] of SC_SHADER_SPECS) {
    const r = assets.registerShaderProgram({
      code,
      computeEntryPoint: entryPoint ?? 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.${tag}`,
    });
    if (!r.ok) {
      for (const id of created) assets.destroyShaderProgram(id);
      return r;
    }
    created.push(r.value);
    shaders[key] = r.value;
  }
  const uboBuf = new ArrayBuffer(SC_UBO_BYTES);
  const radUboBuf = new ArrayBuffer(SC_UBO_BYTES);
  const res: ScDirectResources = {
    shaders,
    bufs: emptyScBufs(),
    budgets: {
      atlasSize: 0,
      atlasTilesPerAxis: 0,
      probeAtlasSize: 0,
      maxLightsPerTile: SC_DEFAULT_MAX_LIGHTS_PER_TILE,
      directUpdateFactor: SC_DIRECT_UPDATE_FACTOR,
      radiosityUpdateFactor: SC_RADIOSITY_UPDATE_FACTOR,
      maxUpdateTiles: 0,
      maxCardTiles: 0,
      maxLightTiles: 0,
      maxShadowTraces: 0,
      maxRadUpdateTiles: 0,
      maxRadTiles: 0,
      maxRadProbes: 0,
    },
    uboF32: new Float32Array(uboBuf),
    uboU32: new Uint32Array(uboBuf),
    uboBytes: new Uint8Array(uboBuf),
    radUboF32: new Float32Array(radUboBuf),
    radUboU32: new Uint32Array(radUboBuf),
    radUboBytes: new Uint8Array(radUboBuf),
    lastDirectUboOffset: 0,
    lastDirectUboLength: 0,
  };
  ensureScDirectBuffers(assets, name, res, initialAtlasSize, initialMaxLightsPerTile, config);
  return ok(res);
}

export function ensureScDirectBuffers(
  assets: KernelAssetApi,
  name: string,
  sc: ScDirectResources,
  rawAtlasSize: number,
  rawMaxLightsPerTile?: number,
  config?: ScDirectBudgetConfig,
): void {
  const b = computeScDirectBudgets(rawAtlasSize, rawMaxLightsPerTile, config);
  if (
    sc.budgets.atlasSize === b.atlasSize &&
    sc.budgets.maxLightsPerTile === b.maxLightsPerTile &&
    sc.budgets.directUpdateFactor === b.directUpdateFactor &&
    sc.budgets.radiosityUpdateFactor === b.radiosityUpdateFactor &&
    sc.bufs.updateCtx !== 0
  )
    return;
  for (const k of SC_BUF_KEYS) {
    if (sc.bufs[k] !== 0) {
      assets.destroyBuffer(sc.bufs[k] as BufferId);
      sc.bufs[k] = 0;
    }
  }
  sc.budgets = b;
  const totalProbes = b.probeAtlasSize * b.probeAtlasSize;
  const specs: readonly (readonly [ScDirectBufferKey, number, number])[] = [
    ['updateCtx', 100, STORAGE_BUF],
    ['indirectArgsA', 64, INDIRECT_STORAGE_BUF],
    ['indirectArgsB', 64, INDIRECT_STORAGE_BUF],
    ['updatePages', b.maxCardTiles * 4, STORAGE_BUF],
    ['cardTiles', b.maxCardTiles * 16, STORAGE_BUF],
    ['tileLightCounts', b.maxCardTiles * 4, STORAGE_BUF],
    ['tileLightRefs', b.maxCardTiles * b.maxLightsPerTile * 8, STORAGE_BUF],
    ['lightTiles', b.maxLightTiles * 16, STORAGE_BUF],
    // 16-bit RGB555+1b ShadowMaskTiles (32 u32s/tile = 128B/tile; 8 MiB max at 4096 atlas).
    ['shadowMaskTiles', b.maxLightTiles * SC_SHADOW_MASK_TILE_DWORDS * 4, STORAGE_BUF],
    // 4-byte packed ShadowTrace (`array<u32>`): 16 MiB max at 4096 atlas.
    ['shadowTraces', b.maxShadowTraces * 4, STORAGE_BUF],
    // persistent physical-atlas Radiosity buffers (all <= 64 MiB at 4096 atlas):
    //   radProbeMeta: 4B/probe (4 MiB @ 4096), radProbes: 16B/valid-probe + 16B header (256 KiB @ 4096),
    //   radTraceRad: 16x4B RGB9E5/probe (64 MiB @ 4096), radProbeSh: 6x4B f16-SH/probe (24 MiB @ 4096).
    ['radProbeMeta', totalProbes * 4, STORAGE_BUF],
    ['radProbes', (b.maxRadProbes + 1) * 16, STORAGE_BUF],
    ['radTraceRad', totalProbes * 16 * 4, STORAGE_BUF],
    ['radTraceFilt', b.maxRadTiles * 64 * 4, STORAGE_BUF],
    ['radProbeSh', totalProbes * 24, STORAGE_BUF],
    ['radPrevIrr', b.maxRadTiles * 64 * 8, STORAGE_BUF],
    ['feedbackHash', 2048 * 3 * 4, STORAGE_BUF],
  ];
  for (const [k, size, usage] of specs) {
    const r = assets.createBuffer({ size: Math.max(64, size), usage, label: `${name}.sc.${k}` });
    sc.bufs[k] = r.ok ? r.value : 0;
  }
}

export function destroyScDirectResources(assets: KernelAssetApi, sc: ScDirectResources): void {
  for (const [key] of SC_SHADER_SPECS) assets.destroyShaderProgram(sc.shaders[key]);
  for (const k of SC_BUF_KEYS) {
    if (sc.bufs[k] !== 0) {
      assets.destroyBuffer(sc.bufs[k] as BufferId);
      sc.bufs[k] = 0;
    }
  }
}

function writeNormalizedPlane(
  out: Float32Array,
  off: number,
  nx: number,
  ny: number,
  nz: number,
  d: number,
): void {
  const len = Math.hypot(nx, ny, nz);
  if (len > 1e-8) {
    const inv = 1 / len;
    out[off] = nx * inv;
    out[off + 1] = ny * inv;
    out[off + 2] = nz * inv;
    out[off + 3] = d * inv;
  } else {
    out[off] = 0;
    out[off + 1] = 1;
    out[off + 2] = 0;
    out[off + 3] = 1e6;
  }
}

function writeViewProjFrustumPlanes(out: Float32Array, off: number, m: Float32Array): void {
  // Extract 6 world-space WebGPU [0, 1] clip frustum planes from column-major viewProj.
  const r0x = m[0] ?? 0;
  const r0y = m[4] ?? 0;
  const r0z = m[8] ?? 0;
  const r0w = m[12] ?? 0;
  const r1x = m[1] ?? 0;
  const r1y = m[5] ?? 0;
  const r1z = m[9] ?? 0;
  const r1w = m[13] ?? 0;
  const r2x = m[2] ?? 0;
  const r2y = m[6] ?? 0;
  const r2z = m[10] ?? 0;
  const r2w = m[14] ?? 0;
  const r3x = m[3] ?? 0;
  const r3y = m[7] ?? 0;
  const r3z = m[11] ?? 0;
  const r3w = m[15] ?? 0;
  writeNormalizedPlane(out, off, r3x + r0x, r3y + r0y, r3z + r0z, r3w + r0w);
  writeNormalizedPlane(out, off + 4, r3x - r0x, r3y - r0y, r3z - r0z, r3w - r0w);
  writeNormalizedPlane(out, off + 8, r3x + r1x, r3y + r1y, r3z + r1z, r3w + r1w);
  writeNormalizedPlane(out, off + 12, r3x - r1x, r3y - r1y, r3z - r1z, r3w - r1w);
  writeNormalizedPlane(out, off + 16, r2x, r2y, r2z, r2w);
  writeNormalizedPlane(out, off + 20, r3x - r2x, r3y - r2y, r3z - r2z, r3w - r2w);
}

function writeExtraViewFrustum(out: Float32Array, off: number, data: Float32Array): boolean {
  if (data.length === 16) {
    writeViewProjFrustumPlanes(out, off, data);
    return true;
  }
  if (data.length >= 24) {
    for (let p = 0; p < 6; p++) {
      const base = p * 4;
      writeNormalizedPlane(
        out,
        off + base,
        data[base] ?? 0,
        data[base + 1] ?? 0,
        data[base + 2] ?? 0,
        data[base + 3] ?? 0,
      );
    }
    return true;
  }
  return false;
}

function packScUniformCommon(
  frame: KernelStandardPipelineFrame,
  u: Uint32Array,
  f: Float32Array,
  frameIndex: number,
  maxUpdateTiles: number,
  maxCardTiles: number,
  maxLightTiles: number,
  maxShadowTraces: number,
  atlasTilesPerAxis: number,
  updateFactor: number,
  channelMode: 0 | 1,
  solarTransmittance: readonly [number, number, number],
  sunLightIndex: number,
  globalLightingEpoch: number,
  localChangeScFrame: number,
  localRadSweepScFrame: number,
  localDirtySphere: readonly [number, number, number, number],
  maxLightsPerTile: number,
  cachedPreExposure: number,
  farFieldParams: readonly [number, number, number, number],
  shadowRayBias: number,
  radiosityConfig: ScRadiosityConfig,
  extraViewFrustums: readonly Float32Array[] | undefined,
  maxDistanceFromFrustumToPrioritize: number,
): void {
  u[0] = Math.max(1, frameIndex + 1);
  u[1] = maxUpdateTiles;
  u[2] = maxCardTiles;
  u[3] = maxLightTiles;

  u[4] = maxShadowTraces;
  u[5] = frame.lights?.length ?? 0;
  u[6] = atlasTilesPerAxis;
  u[7] = updateFactor;

  const safePreExp =
    Number.isFinite(cachedPreExposure) && cachedPreExposure > 1e-6 ? cachedPreExposure : 1.0;
  const p = frame.camera.position;
  f[8] = p[0];
  f[9] = p[1];
  f[10] = p[2];
  f[11] = safePreExp;

  f[12] = 1.0 / safePreExp;
  f[13] =
    Number.isFinite(shadowRayBias) && shadowRayBias > 0 ? shadowRayBias : SC_SHADOW_RAY_BIAS_M;
  f[14] = frameIndex & 0x3fffffff;
  f[15] = channelMode;

  const pvt = frame.camera.preViewTranslation;
  f[16] = pvt?.[0] ?? 0;
  f[17] = pvt?.[1] ?? 0;
  f[18] = pvt?.[2] ?? 0;
  f[19] = 0.0;

  writeViewProjFrustumPlanes(f, 20, frame.camera.viewProj);

  f[44] = solarTransmittance[0];
  f[45] = solarTransmittance[1];
  f[46] = solarTransmittance[2];
  f[47] = maxLightsPerTile;

  u[48] = sunLightIndex >= 0 ? sunLightIndex >>> 0 : 0xffffffff;
  u[49] = globalLightingEpoch >>> 0;
  u[50] = localChangeScFrame >>> 0;
  u[51] = localRadSweepScFrame >>> 0;

  f[52] = localDirtySphere[0];
  f[53] = localDirtySphere[1];
  f[54] = localDirtySphere[2];
  f[55] = localDirtySphere[3];

  f[56] = farFieldParams[0];
  f[57] = farFieldParams[1];
  f[58] = farFieldParams[2];
  f[59] = farFieldParams[3];

  if (u.length >= 140) {
    let numViews = 1;
    if (extraViewFrustums !== undefined) {
      for (let i = 0; i < extraViewFrustums.length && numViews < SC_MAX_VIEWS; i++) {
        const extra = extraViewFrustums[i];
        if (extra !== undefined && writeExtraViewFrustum(f, 68 + (numViews - 1) * 24, extra)) {
          numViews += 1;
        }
      }
    }
    for (let v = numViews; v < SC_MAX_VIEWS; v++) {
      f.fill(0, 68 + (v - 1) * 24, 68 + v * 24);
    }

    u[60] = radiosityConfig.probeSpacing === 8 ? 8 : 4;
    u[61] = radiosityConfig.hemisphereProbeResolution === 3 ? 3 : 4;
    u[62] = numViews;
    u[63] = 0;

    f[64] = Number.isFinite(maxDistanceFromFrustumToPrioritize)
      ? maxDistanceFromFrustumToPrioritize
      : SC_MAX_DISTANCE_FROM_FRUSTUM_M;
    f[65] = 0;
    f[66] = 0;
    f[67] = 0;
  }
}

type FrameWithOptionalCloudShadow = KernelStandardPipelineFrame & {
  readonly cloudShadow?: KernelStandardCloudShadow | undefined;
};

export function resolveScCloudShadow(
  frame: KernelStandardPipelineFrame,
  getCloudShadow?: (frame: KernelStandardPipelineFrame) => KernelStandardCloudShadow | undefined,
): KernelStandardCloudShadow | undefined {
  const raw = getCloudShadow?.(frame) ?? (frame as FrameWithOptionalCloudShadow).cloudShadow;
  if (raw === undefined) return undefined;
  if (!Number.isFinite(raw.strength) || raw.strength <= 0) return undefined;
  if (!Number.isFinite(raw.extentMeters) || raw.extentMeters <= 0) return undefined;
  return raw;
}

function packScCloudShadowUniform(
  f: Float32Array,
  cloudShadow: KernelStandardCloudShadow | undefined,
): void {
  if (f.length < 156) return;
  if (cloudShadow === undefined) {
    f.fill(0, 140, 156);
    return;
  }
  f[140] = cloudShadow.origin[0];
  f[141] = cloudShadow.origin[1];
  f[142] = cloudShadow.origin[2];
  f[143] = cloudShadow.extentMeters;
  f[144] = cloudShadow.right[0];
  f[145] = cloudShadow.right[1];
  f[146] = cloudShadow.right[2];
  f[147] = Math.max(cloudShadow.depthMeters, 0);
  f[148] = cloudShadow.up[0];
  f[149] = cloudShadow.up[1];
  f[150] = cloudShadow.up[2];
  f[151] = cloudShadow.strength;
  f[152] = cloudShadow.directionToLight[0];
  f[153] = cloudShadow.directionToLight[1];
  f[154] = cloudShadow.directionToLight[2];
  f[155] = 0;
}

export function packScDirectUniforms(
  frame: KernelStandardPipelineFrame,
  sc: ScDirectResources,
  frameIndex: number,
  solarTransmittance: readonly [number, number, number] = [1, 1, 1],
  sunLightIndex = -1,
  globalLightingEpoch = 0,
  localChangeScFrame = 0,
  localRadSweepScFrame = 0,
  localDirtySphere: readonly [number, number, number, number] = [0, 0, 0, 0],
  cachedPreExposure = 1.0,
  farFieldParams: readonly [number, number, number, number] = [0, 10000, 5, 200],
  radiosityUpdateFactor = SC_RADIOSITY_UPDATE_FACTOR,
  directUpdateFactor = SC_DIRECT_UPDATE_FACTOR,
  shadowRayBias = SC_SHADOW_RAY_BIAS_M,
  radiosityConfig: ScRadiosityConfig = DEFAULT_SC_RADIOSITY_CONFIG,
  extraViewFrustums?: readonly Float32Array[],
  maxDistanceFromFrustumToPrioritize = SC_MAX_DISTANCE_FROM_FRUSTUM_M,
  cloudShadow?: KernelStandardCloudShadow | undefined,
): void {
  const b = sc.budgets;
  const activeCloudShadow = cloudShadow ?? resolveScCloudShadow(frame);
  packScUniformCommon(
    frame,
    sc.uboU32,
    sc.uboF32,
    frameIndex,
    b.maxUpdateTiles,
    b.maxCardTiles,
    b.maxLightTiles,
    b.maxShadowTraces,
    b.atlasTilesPerAxis,
    Math.max(1, Math.round(directUpdateFactor)),
    0,
    solarTransmittance,
    sunLightIndex,
    globalLightingEpoch,
    localChangeScFrame,
    localRadSweepScFrame,
    localDirtySphere,
    b.maxLightsPerTile,
    cachedPreExposure,
    farFieldParams,
    shadowRayBias,
    radiosityConfig,
    extraViewFrustums,
    maxDistanceFromFrustumToPrioritize,
  );
  packScCloudShadowUniform(sc.uboF32, activeCloudShadow);
  packScUniformCommon(
    frame,
    sc.radUboU32,
    sc.radUboF32,
    frameIndex,
    b.maxRadUpdateTiles,
    b.maxRadTiles,
    0,
    0,
    b.atlasTilesPerAxis,
    Math.max(1, Math.round(radiosityUpdateFactor)),
    1,
    solarTransmittance,
    sunLightIndex,
    globalLightingEpoch,
    localChangeScFrame,
    localRadSweepScFrame,
    localDirtySphere,
    b.maxLightsPerTile,
    cachedPreExposure,
    farFieldParams,
    shadowRayBias,
    radiosityConfig,
    extraViewFrustums,
    maxDistanceFromFrustumToPrioritize,
  );
  packScCloudShadowUniform(sc.radUboF32, activeCloudShadow);
}

export function importScDirectHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  name: string,
  sc: ScDirectResources,
  ensureAtlas: () => void,
): Result<ScDirectGraphHandles, KernelError> {
  const out = {} as Record<ScDirectBufferKey, KernelGraphBufferHandle>;
  for (const k of SC_BUF_KEYS) {
    const r = builder.importBuffer(`${name}.sc.${k}`, () => {
      ensureAtlas();
      return sc.bufs[k] as never;
    });
    if (!r.ok) return r;
    out[k] = r.value;
  }
  return ok(out);
}

export interface ScDirectPassContext {
  readonly name: string;
  readonly sc: ScDirectResources;
  readonly h: ScDirectGraphHandles;
  readonly linearSampler: SamplerId;
  readonly repeatSampler: SamplerId;
  readonly atmoIblCube?: KernelGraphTextureHandle | undefined;
  readonly lightFunctionAtlas?: KernelGraphTextureHandle | undefined;
  readonly cloudShadowMap?: KernelGraphTextureHandle | undefined;
  readonly bindLightMods: (
    frame: KernelStandardPipelineFrame,
    b: import('../kernel-interfaces.js').BindingSetBuilder,
    startSlot: number,
  ) => void;
  readonly getDynamicGiUbo: () => { readonly offset: number; readonly length: number };
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly isRadiosityActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getFrameIndex: () => number;
  readonly getSolarTransmittance?: () => readonly [number, number, number];
  readonly getSunLightIndex?: () => number;
  readonly getGlobalLightingEpoch?: () => number;
  readonly getLocalChangeScFrame?: () => number;
  readonly getLocalRadSweepScFrame?: () => number;
  readonly getLocalDirtySphere?: () => readonly [number, number, number, number];
  readonly getCachedPreExposure?: () => number;
  readonly getFarFieldParams?: () => readonly [number, number, number, number];
  readonly getDirectUpdateFactor?: () => number;
  readonly getRadiosityUpdateFactor?: () => number;
  readonly getShadowRayBias?: () => number;
  readonly getRadiosityConfig?: () => ScRadiosityConfig;
  readonly getExtraViewFrustums?: (frame: KernelStandardPipelineFrame) => readonly Float32Array[];
  readonly getCloudShadow?: (
    frame: KernelStandardPipelineFrame,
  ) => KernelStandardCloudShadow | undefined;
  readonly ensureAtlas: () => void;
}

type PassRes = Parameters<
  NonNullable<
    Parameters<
      KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addComputePass']
    >[1]['prepare']
  >
>[1];
type BgBuilder = ReturnType<PassRes['beginBindingSet']>;

interface ScCompSpec {
  readonly tag: string;
  readonly shader: ShaderProgramId;
  readonly when?: (frame: KernelStandardPipelineFrame) => boolean;
  readonly texR?: readonly KernelGraphTextureHandle[];
  readonly bufR?: readonly KernelGraphBufferHandle[];
  readonly bufW?: readonly KernelGraphBufferHandle[];
  readonly bind: (
    frame: KernelStandardPipelineFrame,
    b: BgBuilder,
    res: PassRes,
    ubo: { offset: number; length: number },
  ) => void;
  readonly dispatchX?: number;
  readonly indirectBuf?: 'indirectArgsA' | 'indirectArgsB';
  readonly indirectOffset?: number;
}

function addScDirectPassBatch(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: ScDirectPassContext,
  getUbo: () => { offset: number; length: number },
  onFirstPrepare: (frame: KernelStandardPipelineFrame, res: PassRes) => void,
  specs: readonly ScCompSpec[],
): Result<void, KernelError> {
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i] as ScCompSpec;
    const isFirst = i === 0;
    const activeFn = spec.when ?? ctx.isActive;
    let bg: BindingSetId | 0 = 0;
    const r = builder.addComputePass(`${ctx.name}.${spec.tag}`, {
      when: activeFn,
      ...(spec.texR ? { textureReads: spec.texR } : {}),
      ...(spec.bufR ? { bufferReads: spec.bufR } : {}),
      ...(spec.bufW ? { bufferWrites: spec.bufW } : {}),
      prepare(frame, res) {
        if (isFirst) onFirstPrepare(frame, res);
        const b = res.beginBindingSet();
        spec.bind(frame, b, res, getUbo());
        bg = b.finish();
      },
      encode(pass, frame) {
        if (bg === 0 || !activeFn(frame)) return;
        if (spec.indirectOffset !== undefined && spec.indirectBuf !== undefined) {
          const ind = ctx.sc.bufs[spec.indirectBuf];
          if (ind !== 0) pass.dispatchIndirect(spec.shader, bg, ind, spec.indirectOffset);
        } else if (spec.dispatchX !== undefined && spec.dispatchX > 0) {
          pass.dispatch(spec.shader, bg, 0, 0, spec.dispatchX, 1, 1);
        }
      },
    });
    if (!r.ok) return r;
  }
  return ok(undefined);
}

function buildScheduleSpecs(
  prefix: string,
  s: ScDirectShaders,
  h: ScDirectGraphHandles,
  bf: (k: ScDirectBufferKey) => BufferId,
  whenFn?: (frame: KernelStandardPipelineFrame) => boolean,
): readonly ScCompSpec[] {
  return [
    {
      tag: `${prefix}-clear-update-ctx`,
      shader: s.clearUpdateCtx,
      ...(whenFn ? { when: whenFn } : {}),
      bufW: [h.updateCtx, h.indirectArgsA, h.indirectArgsB],
      bind: (_f, b) => {
        b.bindBuffer(0, bf('updateCtx'), 0);
        b.bindBuffer(1, bf('indirectArgsA'), 0);
        b.bindBuffer(2, bf('indirectArgsB'), 0);
        b.bindSceneScParams(3);
      },
      dispatchX: 1,
    },
    {
      tag: `${prefix}-build-priority-hist`,
      shader: s.buildPriorityHist,
      ...(whenFn ? { when: whenFn } : {}),
      bufR: [h.indirectArgsB],
      bufW: [h.updateCtx],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScParams(1);
        b.bindSceneScCards(2);
        b.bindSceneScCardPages(3);
        b.bindSceneScPageState(4);
        b.bindBuffer(5, bf('updateCtx'), 0);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 0,
    },
    {
      tag: `${prefix}-select-bucket`,
      shader: s.selectBucket,
      ...(whenFn ? { when: whenFn } : {}),
      bufW: [h.updateCtx],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindBuffer(1, bf('updateCtx'), 0);
      },
      dispatchX: 1,
    },
    {
      tag: `${prefix}-build-update-list`,
      shader: s.buildUpdateList,
      ...(whenFn ? { when: whenFn } : {}),
      bufR: [h.indirectArgsB],
      bufW: [h.updateCtx, h.updatePages, h.indirectArgsA],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScParams(1);
        b.bindSceneScCards(2);
        b.bindSceneScCardPages(3);
        b.bindSceneScPageState(4);
        b.bindBuffer(5, bf('updateCtx'), 0);
        b.bindBuffer(6, bf('updatePages'), 0);
        b.bindBuffer(7, bf('indirectArgsA'), 0);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 0,
    },
    {
      tag: `${prefix}-splice-tiles`,
      shader: s.spliceTiles,
      ...(whenFn ? { when: whenFn } : {}),
      bufR: [h.updatePages, h.indirectArgsA],
      bufW: [h.updateCtx, h.cardTiles, h.indirectArgsB],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCardPages(1);
        b.bindBuffer(2, bf('updatePages'), 0);
        b.bindBuffer(3, bf('updateCtx'), 0);
        b.bindBuffer(4, bf('cardTiles'), 0);
        b.bindBuffer(5, bf('indirectArgsB'), 0);
      },
      indirectBuf: 'indirectArgsA',
      indirectOffset: 0,
    },
  ];
}

function buildDirectSpecs(
  ctx: ScDirectPassContext,
  s: ScDirectShaders,
  h: ScDirectGraphHandles,
  bf: (k: ScDirectBufferKey) => BufferId,
  linearSampler: SamplerId,
  repeatSampler: SamplerId,
): readonly ScCompSpec[] {
  const shadowMaskTexR = [
    ...(ctx.lightFunctionAtlas !== undefined ? [ctx.lightFunctionAtlas] : []),
    ...(ctx.cloudShadowMap !== undefined ? [ctx.cloudShadowMap] : []),
  ];
  const cloudShadowTex = (f: KernelStandardPipelineFrame) =>
    resolveScCloudShadow(f, ctx.getCloudShadow)?.texture ?? f.defaultWhiteTexture;
  return [
    {
      tag: 'sc-build-light-tiles',
      shader: s.buildLightTiles,
      bufR: [h.indirectArgsB],
      bufW: [
        h.cardTiles,
        h.updateCtx,
        h.lightTiles,
        h.tileLightCounts,
        h.tileLightRefs,
        h.indirectArgsA,
      ],
      bind: (_f, b, res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCards(1);
        b.bindSceneScCardPages(2);
        b.bindBuffer(3, bf('cardTiles'), 0);
        res.bindSceneLights(b, 4);
        b.bindBuffer(5, bf('updateCtx'), 0);
        b.bindBuffer(6, bf('lightTiles'), 0);
        b.bindBuffer(7, bf('tileLightCounts'), 0);
        b.bindBuffer(8, bf('tileLightRefs'), 0);
        b.bindBuffer(9, bf('indirectArgsA'), 0);
        b.bindSceneScDepthAtlas(10);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 16,
    },
    {
      tag: 'sc-shadow-mask-atten',
      shader: s.shadowMaskAtten,
      ...(shadowMaskTexR.length > 0 ? { texR: shadowMaskTexR } : {}),
      bufR: [h.cardTiles, h.lightTiles, h.indirectArgsA],
      bufW: [h.updateCtx, h.shadowMaskTiles, h.shadowTraces, h.indirectArgsB],
      bind: (f, b, res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCards(1);
        b.bindSceneScCardPages(2);
        b.bindBuffer(3, bf('cardTiles'), 0);
        b.bindBuffer(4, bf('lightTiles'), 0);
        res.bindSceneLights(b, 5);
        b.bindSceneScTileShadowDs(6);
        b.bindSceneScDepthAtlas(7);
        b.bindSceneScNormalAtlas(8);
        b.bindBuffer(9, bf('updateCtx'), 0);
        b.bindBuffer(10, bf('shadowMaskTiles'), 0);
        b.bindBuffer(11, bf('shadowTraces'), 0);
        b.bindBuffer(12, bf('indirectArgsB'), 0);
        b.bindSceneScPageState(13);
        b.bindTexture(14, cloudShadowTex(f));
        ctx.bindLightMods(f, b, 15);
      },
      indirectBuf: 'indirectArgsA',
      indirectOffset: 32,
    },
    {
      tag: 'sc-direct-hwrt',
      shader: s.directHwrt,
      bufR: [h.cardTiles, h.lightTiles, h.shadowTraces, h.updateCtx, h.indirectArgsB],
      bufW: [h.shadowMaskTiles],
      bind: (_f, b, res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        res.bindSceneTlas(b, 1);
        res.bindSceneRtInstances(b, 2);
        res.bindSceneRtTriangles(b, 3);
        res.bindSceneRtTexTable(b, 4);
        b.bindSampler(5, linearSampler);
        b.bindSceneScCards(6);
        b.bindSceneScCardPages(7);
        b.bindBuffer(8, bf('cardTiles'), 0);
        res.bindSceneLights(b, 9);
        b.bindBuffer(10, bf('shadowTraces'), 0);
        b.bindBuffer(11, bf('updateCtx'), 0);
        b.bindSceneScDepthAtlas(12);
        b.bindSceneScNormalAtlas(13);
        b.bindBuffer(14, bf('shadowMaskTiles'), 0);
        b.bindSampler(15, repeatSampler);
        b.bindSceneFarFieldTlas(16);
        b.bindBuffer(17, bf('lightTiles'), 0);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 48,
    },
    {
      tag: 'sc-batch-direct',
      shader: s.batchDirect,
      bufR: [h.cardTiles, h.tileLightCounts, h.tileLightRefs, h.shadowMaskTiles, h.indirectArgsB],
      bufW: [h.updateCtx],
      bind: (_f, b, res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCards(1);
        b.bindSceneScCardPages(2);
        b.bindBuffer(3, bf('cardTiles'), 0);
        res.bindSceneLights(b, 4);
        b.bindBuffer(5, bf('tileLightCounts'), 0);
        b.bindBuffer(6, bf('tileLightRefs'), 0);
        b.bindBuffer(7, bf('shadowMaskTiles'), 0);
        b.bindSceneScDepthAtlas(8);
        b.bindSceneScNormalAtlas(9);
        b.bindSceneScTileShadowDs(10);
        b.bindSceneScDirectStorage(11);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 16,
    },
    {
      tag: 'sc-combine',
      shader: s.combine,
      bufR: [h.cardTiles, h.indirectArgsB],
      bufW: [h.updateCtx],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindBuffer(1, bf('cardTiles'), 0);
        b.bindSceneScDepthAtlas(2);
        b.bindSceneScAlbedoAtlas(3);
        b.bindSceneScEmissiveAtlas(4);
        b.bindSceneScDirectAtlas(5);
        b.bindSceneScIndirectAtlas(6);
        b.bindSceneScFinalStorage(7);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 16,
    },
  ];
}

function buildRadiositySpecs(
  ctx: ScDirectPassContext,
  bf: (k: ScDirectBufferKey) => BufferId,
): readonly ScCompSpec[] {
  const { sc, h, linearSampler, repeatSampler, atmoIblCube, getDynamicGiUbo, isRadiosityActive } =
    ctx;
  const s = sc.shaders;
  const skyRead = atmoIblCube !== undefined ? [atmoIblCube] : [];
  return [
    {
      tag: 'sc-rad-build-tiles',
      shader: s.radBuildTiles,
      when: isRadiosityActive,
      bufR: [h.indirectArgsB],
      bufW: [h.updateCtx, h.cardTiles, h.radProbeMeta, h.radProbes, h.radPrevIrr],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCardPages(1);
        b.bindBuffer(3, bf('updateCtx'), 0);
        b.bindBuffer(4, bf('cardTiles'), 0);
        b.bindSceneScPageState(6);
        b.bindSceneScDepthAtlas(7);
        b.bindSceneScIndirectAtlas(8);
        b.bindBuffer(9, bf('radProbeMeta'), 0);
        b.bindBuffer(10, bf('radProbes'), 0);
        b.bindBuffer(11, bf('radPrevIrr'), 0);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 16,
    },
    {
      tag: 'sc-rad-indirect-args',
      shader: s.radIndirectArgs,
      when: isRadiosityActive,
      bufW: [h.updateCtx, h.radProbes, h.indirectArgsA],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindBuffer(3, bf('updateCtx'), 0);
        b.bindBuffer(5, bf('indirectArgsA'), 0);
        b.bindBuffer(10, bf('radProbes'), 0);
      },
      dispatchX: 1,
    },
    {
      tag: 'sc-rad-trace',
      shader: s.radTrace,
      when: isRadiosityActive,
      texR: skyRead,
      bufR: [h.cardTiles, h.radProbes, h.indirectArgsA],
      bufW: [h.radTraceRad],
      bind: (frame, b, res, u) => {
        const lu = getDynamicGiUbo();
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindUniformSlice(1, lu.offset, lu.length);
        res.bindSceneTlas(b, 2);
        res.bindSceneRtInstances(b, 3);
        res.bindSceneRtTriangles(b, 4);
        b.bindSceneScMeshCards(5);
        b.bindSceneScCards(6);
        b.bindSceneScCardPages(7);
        b.bindSceneScPageTable(8);
        b.bindBuffer(9, bf('cardTiles'), 0);
        b.bindSceneScDepthAtlas(10);
        b.bindSceneScNormalAtlas(11);
        b.bindSceneScFinalAtlas(12);
        b.bindTextureView(13, frame.envCubeTextureId ?? frame.defaultEnvCubeTexture, {
          dimension: 'cube',
          baseArrayLayer: 0,
        });
        b.bindSampler(14, linearSampler);
        b.bindBuffer(15, bf('radProbes'), 0);
        b.bindBuffer(16, bf('radTraceRad'), 0);
        res.bindSceneRtTexTable(b, 19);
        b.bindSampler(20, repeatSampler);
        b.bindSceneFarFieldTlas(21);
        b.bindSceneFarFieldRtInstances(22);
      },
      indirectBuf: 'indirectArgsA',
      indirectOffset: 16,
    },
    {
      tag: 'sc-rad-filter',
      shader: s.radFilter,
      when: isRadiosityActive,
      bufR: [h.cardTiles, h.radProbes, h.radProbeMeta, h.radTraceRad, h.indirectArgsA],
      bufW: [h.radTraceFilt],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCards(1);
        b.bindSceneScCardPages(2);
        b.bindSceneScPageTable(3);
        b.bindSceneScPageState(4);
        b.bindBuffer(5, bf('cardTiles'), 0);
        b.bindBuffer(6, bf('radProbeMeta'), 0);
        b.bindBuffer(7, bf('radTraceRad'), 0);
        b.bindSceneScDepthAtlas(8);
        b.bindSceneScNormalAtlas(9);
        b.bindBuffer(10, bf('radTraceFilt'), 0);
        b.bindBuffer(11, bf('radProbes'), 0);
      },
      indirectBuf: 'indirectArgsA',
      indirectOffset: 16,
    },
    {
      tag: 'sc-rad-to-sh',
      shader: s.radToSh,
      when: isRadiosityActive,
      bufR: [h.cardTiles, h.radProbes, h.radTraceFilt, h.indirectArgsA],
      bufW: [h.radProbeSh],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCards(1);
        b.bindSceneScCardPages(2);
        b.bindBuffer(3, bf('cardTiles'), 0);
        b.bindBuffer(4, bf('radProbes'), 0);
        b.bindBuffer(5, bf('radTraceFilt'), 0);
        b.bindSceneScNormalAtlas(6);
        b.bindBuffer(7, bf('radProbeSh'), 0);
      },
      indirectBuf: 'indirectArgsA',
      indirectOffset: 32,
    },
    {
      tag: 'sc-rad-integrate',
      shader: s.radIntegrate,
      when: isRadiosityActive,
      bufR: [h.cardTiles, h.radProbeMeta, h.radProbeSh, h.radPrevIrr, h.indirectArgsB],
      bufW: [h.updateCtx],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindSceneScCards(1);
        b.bindSceneScCardPages(2);
        b.bindSceneScPageTable(3);
        b.bindSceneScPageState(4);
        b.bindBuffer(5, bf('cardTiles'), 0);
        b.bindBuffer(6, bf('radProbeMeta'), 0);
        b.bindBuffer(7, bf('radProbeSh'), 0);
        b.bindBuffer(8, bf('radPrevIrr'), 0);
        b.bindSceneScDepthAtlas(9);
        b.bindSceneScNormalAtlas(10);
        b.bindSceneScIndirectStorage(11);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 16,
    },
    {
      tag: 'sc-rad-combine',
      shader: s.combine,
      when: isRadiosityActive,
      bufR: [h.cardTiles, h.indirectArgsB, h.updateCtx],
      bufW: [h.updateCtx],
      bind: (_f, b, _res, u) => {
        b.bindUniformSlice(0, u.offset, u.length);
        b.bindBuffer(1, bf('cardTiles'), 0);
        b.bindSceneScDepthAtlas(2);
        b.bindSceneScAlbedoAtlas(3);
        b.bindSceneScEmissiveAtlas(4);
        b.bindSceneScDirectAtlas(5);
        b.bindSceneScIndirectAtlas(6);
        b.bindSceneScFinalStorage(7);
      },
      indirectBuf: 'indirectArgsB',
      indirectOffset: 16,
    },
  ];
}

export function addScDirectLightingGraphPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: ScDirectPassContext,
): Result<void, KernelError> {
  const { sc, h, linearSampler, repeatSampler } = ctx;
  const s = sc.shaders;
  const bf = (k: ScDirectBufferKey) => sc.bufs[k] as BufferId;

  let directUbo = { offset: 0, length: 0 };
  let radUbo = { offset: 0, length: 0 };
  const onFirstDirect = (frame: KernelStandardPipelineFrame, res: PassRes) => {
    ctx.ensureAtlas();
    packScDirectUniforms(
      frame,
      sc,
      ctx.getFrameIndex(),
      ctx.getSolarTransmittance?.() ?? [1, 1, 1],
      ctx.getSunLightIndex?.() ?? -1,
      ctx.getGlobalLightingEpoch?.() ?? 0,
      ctx.getLocalChangeScFrame?.() ?? 0,
      ctx.getLocalRadSweepScFrame?.() ?? 0,
      ctx.getLocalDirtySphere?.() ?? [0, 0, 0, 0],
      ctx.getCachedPreExposure?.() ?? 1.0,
      ctx.getFarFieldParams?.() ?? [0, 10000, 5, 200],
      ctx.getRadiosityUpdateFactor?.() ?? SC_RADIOSITY_UPDATE_FACTOR,
      ctx.getDirectUpdateFactor?.() ?? SC_DIRECT_UPDATE_FACTOR,
      ctx.getShadowRayBias?.() ?? SC_SHADOW_RAY_BIAS_M,
      ctx.getRadiosityConfig?.() ?? DEFAULT_SC_RADIOSITY_CONFIG,
      ctx.getExtraViewFrustums?.(frame) ?? [],
      SC_MAX_DISTANCE_FROM_FRUSTUM_M,
      resolveScCloudShadow(frame, ctx.getCloudShadow),
    );
    directUbo = res.writeUniform(sc.uboBytes);
    sc.lastDirectUboOffset = directUbo.offset;
    sc.lastDirectUboLength = directUbo.length;
    radUbo = res.writeUniform(sc.radUboBytes);
  };

  const directRes = addScDirectPassBatch(builder, ctx, () => directUbo, onFirstDirect, [
    ...buildScheduleSpecs('sc', s, h, bf),
    ...buildDirectSpecs(ctx, s, h, bf, linearSampler, repeatSampler),
  ]);
  if (!directRes.ok) return directRes;

  return addScDirectPassBatch(
    builder,
    ctx,
    () => radUbo,
    () => {},
    [
      ...buildScheduleSpecs('sc-rad', s, h, bf, ctx.isRadiosityActive),
      ...buildRadiositySpecs(ctx, bf),
    ],
  );
}

export interface ScFeedbackCompactionPassContext {
  readonly name: string;
  readonly sc: ScDirectResources;
  readonly h: ScDirectGraphHandles;
  readonly reflRawDep: KernelGraphTextureHandle;
  readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
}

/**
 * `DynamicGiSurfaceCacheFeedback:SubmitFeedbackBuffer` 3-stage GPU compaction
 * (`ClearFeedbackHash -> BuildFeedbackHash -> CompactFeedbackHash`), scheduled after
 * `refl-trace-hwrt` writes raw per-tile feedback samples.
 */
export function addScFeedbackCompactionPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: ScFeedbackCompactionPassContext,
): Result<void, KernelError> {
  const { name, sc, h, reflRawDep, isActive } = ctx;
  const s = sc.shaders;
  const bindClear = (b: BgBuilder): void => {
    b.bindBuffer(5, sc.bufs.feedbackHash as BufferId, 0);
    b.bindSceneScFeedbackCompacted(6);
  };
  const bindBuild = (b: BgBuilder): void => {
    b.bindSceneScFeedbackRaw(4);
    b.bindBuffer(5, sc.bufs.feedbackHash as BufferId, 0);
  };
  const bindCompact = (b: BgBuilder): void => {
    b.bindUniformSlice(0, sc.lastDirectUboOffset, sc.lastDirectUboLength);
    b.bindSceneScCards(1);
    b.bindSceneScCardPages(2);
    b.bindSceneScPageState(3);
    b.bindSceneScFeedbackRaw(4);
    b.bindBuffer(5, sc.bufs.feedbackHash as BufferId, 0);
    b.bindSceneScFeedbackCompacted(6);
    b.bindSceneScPageTable(7);
  };
  const stages: readonly (readonly [
    string,
    ShaderProgramId,
    number,
    boolean,
    boolean,
    (b: BgBuilder) => void,
  ])[] = [
    ['sc-feedback-clear', s.feedbackClear, 32, true, false, bindClear],
    ['sc-feedback-build', s.feedbackBuild, 64, false, false, bindBuild],
    ['sc-feedback-compact', s.feedbackCompact, 32, false, true, bindCompact],
  ];
  for (const [tag, shader, groupsX, readRefl, writeCtx, bindStage] of stages) {
    let bg: BindingSetId | 0 = 0;
    const r = builder.addComputePass(`${name}.${tag}`, {
      when: isActive,
      ...(readRefl ? { textureReads: [reflRawDep] } : {}),
      bufferReads: [h.feedbackHash],
      bufferWrites: writeCtx ? [h.feedbackHash, h.updateCtx] : [h.feedbackHash],
      prepare(_frame, res) {
        if (sc.lastDirectUboLength === 0) {
          bg = 0;
          return;
        }
        const enc = res.beginBindingSet();
        bindStage(enc);
        bg = enc.finish();
      },
      encode(pass) {
        if (bg !== 0) {
          pass.dispatch(shader, bg, 0, 0, groupsX, 1, 1);
        }
      },
    });
    if (!r.ok) return r;
  }
  return ok(undefined);
}
